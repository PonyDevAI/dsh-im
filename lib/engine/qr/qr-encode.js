// dsh-im · 内置二维码编码器（零依赖）
//
// 为什么自己写：`qrcode` 是 optionalDependency，`link:` 安装 / 精简安装时可能不存在；
// 扫码绑定不能因为缺一个可选包就整块不可用。这里实现 QR Code Model 2 的**最小可用子集**：
// - byte mode（UTF-8），纠错等级固定 M，版本 1–10（自动选最小版本，超长抛清晰错误）；
// - 标准功能图案（定位 / 分隔 / 时序 / 对齐 / 暗模块）、格式信息与版本信息（BCH）；
// - 8 种掩码按标准罚分自动选择，也可用 `maskPattern` 固定（便于与参考实现逐位比对）；
// - PNG 手写编码（灰度 8bit，node:zlib deflateSync + 自算 CRC32），不引任何图片库。
//
// 安全：二维码内容只参与编码，不写日志、不进错误消息、不写入 PNG 文本块。
import { deflateSync } from 'node:zlib'

export const QR_MAX_VERSION = 10
export const QR_QUIET_ZONE = 4
export const QR_DEFAULT_WIDTH = 240

/** 纠错等级 M 的分块参数（版本 1–10）：总码字 / 每块纠错码字 / 块数 / 数据码字。 */
const EC_M = [
  null,
  { total: 26, ecPerBlock: 10, blocks: 1, data: 16 },
  { total: 44, ecPerBlock: 16, blocks: 1, data: 28 },
  { total: 70, ecPerBlock: 26, blocks: 1, data: 44 },
  { total: 100, ecPerBlock: 18, blocks: 2, data: 64 },
  { total: 134, ecPerBlock: 24, blocks: 2, data: 86 },
  { total: 172, ecPerBlock: 16, blocks: 4, data: 108 },
  { total: 196, ecPerBlock: 18, blocks: 4, data: 124 },
  { total: 242, ecPerBlock: 22, blocks: 4, data: 154 },
  { total: 292, ecPerBlock: 22, blocks: 5, data: 182 },
  { total: 346, ecPerBlock: 26, blocks: 5, data: 216 },
]

/** 版本 1–10 的剩余位（放在最后一个数据码字之后，参与掩码）。 */
const REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0]

/** 版本 1–10 的对齐图案中心坐标。 */
const ALIGNMENT_POSITIONS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

/** 纠错等级 M 的 format 信息高位（L=01 / M=00 / Q=11 / H=10）。 */
const EC_M_FORMAT_BITS = 0b00

// ---------------------------------------------------------------- GF(256) 与 RS 纠错

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMul (a, b) {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

const divisorCache = new Map()

/** 生成 degree 次的 RS 生成多项式（省略首项 1，返回降幂系数）。 */
function rsDivisor (degree) {
  const cached = divisorCache.get(degree)
  if (cached) return cached
  const result = new Uint8Array(degree)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMul(result[j], root)
      if (j + 1 < degree) result[j] ^= result[j + 1]
    }
    root = gfMul(root, 0x02)
  }
  divisorCache.set(degree, result)
  return result
}

function rsRemainder (data, divisor) {
  const result = new Uint8Array(divisor.length)
  for (const byte of data) {
    const factor = byte ^ result[0]
    result.copyWithin(0, 1)
    result[result.length - 1] = 0
    if (factor !== 0) {
      for (let i = 0; i < divisor.length; i += 1) result[i] ^= gfMul(divisor[i], factor)
    }
  }
  return result
}

// ---------------------------------------------------------------- 数据编码

function pushBits (out, value, length) {
  for (let i = length - 1; i >= 0; i -= 1) out.push((value >>> i) & 1)
}

/** 选最小版本：byte mode 下 4(模式) + 计数位 + 8n 必须放得进数据码字。 */
function pickVersion (byteLength) {
  for (let version = 1; version <= QR_MAX_VERSION; version += 1) {
    const countBits = version <= 9 ? 8 : 16
    const required = 4 + countBits + byteLength * 8
    if (required <= EC_M[version].data * 8) return version
  }
  return undefined
}

function buildDataCodewords (bytes, version) {
  const capacity = EC_M[version].data
  const bits = []
  pushBits(bits, 0b0100, 4) // byte mode
  pushBits(bits, bytes.length, version <= 9 ? 8 : 16)
  for (const byte of bytes) pushBits(bits, byte, 8)

  const maxBits = capacity * 8
  const terminator = Math.min(4, maxBits - bits.length)
  pushBits(bits, 0, terminator < 0 ? 0 : terminator)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords = new Uint8Array(capacity)
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0
    for (let j = 0; j < 8; j += 1) value = (value << 1) | bits[i + j]
    codewords[i / 8] = value
  }
  let pad = 0xec
  for (let i = bits.length / 8; i < capacity; i += 1) {
    codewords[i] = pad
    pad = pad === 0xec ? 0x11 : 0xec
  }
  return codewords
}

/** 分块 → RS 纠错 → 交织；返回最终码字序列（不含剩余位）。 */
function interleaveCodewords (dataCodewords, version) {
  const { blocks, ecPerBlock, data } = EC_M[version]
  const shortLength = Math.floor(data / blocks)
  const numLong = data % blocks
  const numShort = blocks - numLong

  const dataBlocks = []
  const ecBlocks = []
  const divisor = rsDivisor(ecPerBlock)
  let offset = 0
  for (let i = 0; i < blocks; i += 1) {
    const length = shortLength + (i >= numShort ? 1 : 0)
    const block = dataCodewords.subarray(offset, offset + length)
    offset += length
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, divisor))
  }

  const out = []
  const maxData = shortLength + (numLong > 0 ? 1 : 0)
  for (let i = 0; i < maxData; i += 1) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i])
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of ecBlocks) out.push(block[i])
  }
  return Uint8Array.from(out)
}

// ---------------------------------------------------------------- 矩阵构建

function grid (size, fill = 0) {
  const rows = []
  for (let i = 0; i < size; i += 1) rows.push(new Uint8Array(size).fill(fill))
  return rows
}

function bitOf (value, index) {
  return ((value >>> index) & 1) !== 0 ? 1 : 0
}

function drawFunctionModule (modules, isFunction, size, x, y, dark) {
  if (x < 0 || y < 0 || x >= size || y >= size) return
  modules[y][x] = dark ? 1 : 0
  isFunction[y][x] = 1
}

/** 定位图案（含分隔带）：中心 (x,y)，7×7 + 1 圈白边。 */
function drawFinderPattern (modules, isFunction, size, x, y) {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy))
      drawFunctionModule(modules, isFunction, size, x + dx, y + dy, distance !== 2 && distance !== 4)
    }
  }
}

function drawAlignmentPattern (modules, isFunction, size, x, y) {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy))
      drawFunctionModule(modules, isFunction, size, x + dx, y + dy, distance !== 1)
    }
  }
}

/** 15 位格式信息：BCH(15,5) + 掩码 0x5412。 */
function formatBits (mask) {
  const data = (EC_M_FORMAT_BITS << 3) | mask
  let remainder = data
  for (let i = 0; i < 10; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537)
  return ((data << 10) | remainder) ^ 0x5412
}

/** 18 位版本信息：BCH(18,6)，仅版本 ≥7。 */
function versionBits (version) {
  let remainder = version
  for (let i = 0; i < 12; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25)
  return (version << 12) | remainder
}

function drawFormatBits (modules, isFunction, size, mask) {
  const bits = formatBits(mask)
  for (let i = 0; i <= 5; i += 1) drawFunctionModule(modules, isFunction, size, 8, i, bitOf(bits, i) === 1)
  drawFunctionModule(modules, isFunction, size, 8, 7, bitOf(bits, 6) === 1)
  drawFunctionModule(modules, isFunction, size, 8, 8, bitOf(bits, 7) === 1)
  drawFunctionModule(modules, isFunction, size, 7, 8, bitOf(bits, 8) === 1)
  for (let i = 9; i < 15; i += 1) drawFunctionModule(modules, isFunction, size, 14 - i, 8, bitOf(bits, i) === 1)
  for (let i = 0; i < 8; i += 1) drawFunctionModule(modules, isFunction, size, size - 1 - i, 8, bitOf(bits, i) === 1)
  for (let i = 8; i < 15; i += 1) drawFunctionModule(modules, isFunction, size, 8, size - 15 + i, bitOf(bits, i) === 1)
  // 固定暗模块
  drawFunctionModule(modules, isFunction, size, 8, size - 8, true)
}

function drawVersionBits (modules, isFunction, size, version) {
  if (version < 7) return
  const bits = versionBits(version)
  for (let i = 0; i < 18; i += 1) {
    const dark = bitOf(bits, i) === 1
    const a = size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    drawFunctionModule(modules, isFunction, size, a, b, dark)
    drawFunctionModule(modules, isFunction, size, b, a, dark)
  }
}

/** 功能图案 + 未加掩码的数据；返回基准矩阵，供 8 种掩码复制。 */
function buildBaseMatrix (version, codewords) {
  const size = version * 4 + 17
  const modules = grid(size)
  const isFunction = grid(size)

  // 时序图案
  for (let i = 0; i < size; i += 1) {
    drawFunctionModule(modules, isFunction, size, 6, i, i % 2 === 0)
    drawFunctionModule(modules, isFunction, size, i, 6, i % 2 === 0)
  }
  // 三个定位图案
  drawFinderPattern(modules, isFunction, size, 3, 3)
  drawFinderPattern(modules, isFunction, size, size - 4, 3)
  drawFinderPattern(modules, isFunction, size, 3, size - 4)
  // 对齐图案（跳过与定位图案重叠的三处）
  const positions = ALIGNMENT_POSITIONS[version]
  for (let i = 0; i < positions.length; i += 1) {
    for (let j = 0; j < positions.length; j += 1) {
      const last = positions.length - 1
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue
      drawAlignmentPattern(modules, isFunction, size, positions[i], positions[j])
    }
  }
  // 先占位格式信息（真实值在选定掩码后重画）
  drawFormatBits(modules, isFunction, size, 0)
  drawVersionBits(modules, isFunction, size, version)

  // 数据位按之字形填入（此时不加掩码）
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunction[y][x] && bitIndex < totalBits) {
          modules[y][x] = bitOf(codewords[bitIndex >>> 3], 7 - (bitIndex & 7))
          bitIndex += 1
        }
      }
    }
  }
  return { size, modules, isFunction }
}

function maskInverts (mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0
    case 1: return y % 2 === 0
    case 2: return x % 3 === 0
    case 3: return (x + y) % 3 === 0
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
    default: throw new Error(`非法掩码：${mask}`)
  }
}

/** 标准罚分（规则 1–4），用于自动选掩码；固定掩码时不影响正确性。 */
function penaltyScore (modules, size) {
  let score = 0

  // 规则 1：行/列同色连续 ≥5
  for (let y = 0; y < size; y += 1) {
    let runColor = modules[y][0]
    let runLength = 1
    for (let x = 1; x < size; x += 1) {
      if (modules[y][x] === runColor) {
        runLength += 1
      } else {
        if (runLength >= 5) score += 3 + (runLength - 5)
        runColor = modules[y][x]
        runLength = 1
      }
    }
    if (runLength >= 5) score += 3 + (runLength - 5)
  }
  for (let x = 0; x < size; x += 1) {
    let runColor = modules[0][x]
    let runLength = 1
    for (let y = 1; y < size; y += 1) {
      if (modules[y][x] === runColor) {
        runLength += 1
      } else {
        if (runLength >= 5) score += 3 + (runLength - 5)
        runColor = modules[y][x]
        runLength = 1
      }
    }
    if (runLength >= 5) score += 3 + (runLength - 5)
  }

  // 规则 2：2×2 同色块
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const color = modules[y][x]
      if (color === modules[y][x + 1] && color === modules[y + 1][x] && color === modules[y + 1][x + 1]) score += 3
    }
  }

  // 规则 3：类定位图案 1011101 + 四白
  const patternA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
  const patternB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]
  const matches = (get, start, pattern) => {
    for (let i = 0; i < 11; i += 1) if (get(start + i) !== pattern[i]) return false
    return true
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x + 11 <= size; x += 1) {
      const get = (i) => modules[y][i]
      if (matches(get, x, patternA) || matches(get, x, patternB)) score += 40
    }
  }
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y + 11 <= size; y += 1) {
      const get = (i) => modules[i][x]
      if (matches(get, y, patternA) || matches(get, y, patternB)) score += 40
    }
  }

  // 规则 4：黑白比例偏离 50%
  let dark = 0
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) dark += modules[y][x]
  const total = size * size
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total)
  score += k * 10
  return score
}

function applyMaskAndCopy (base, mask) {
  const { size, modules, isFunction } = base
  const out = grid(size)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let dark = modules[y][x]
      if (!isFunction[y][x] && maskInverts(mask, x, y)) dark ^= 1
      out[y][x] = dark
    }
  }
  return out
}

/**
 * 编码成模块矩阵。
 * @param {string} text 待编码文本（UTF-8）
 * @param {{ version?: number, maskPattern?: number | null }} [options]
 * @returns {{ version: number, maskPattern: number, size: number, modules: Uint8Array[], textBytes: number }}
 */
export function encodeQrMatrix (text, options = {}) {
  const payload = typeof text === 'string' ? text : ''
  if (!payload) throw new Error('二维码内容为空，未生成二维码')
  const bytes = Buffer.from(payload, 'utf8')

  let version = options.version
  if (version === undefined || version === null) {
    version = pickVersion(bytes.length)
    if (version === undefined) {
      throw new Error(`二维码内容过长：${bytes.length} 字节，超过版本 ${QR_MAX_VERSION}（纠错 M）的容量`)
    }
  } else if (!Number.isInteger(version) || version < 1 || version > QR_MAX_VERSION) {
    throw new Error(`不支持的二维码版本：${version}`)
  } else if (4 + (version <= 9 ? 8 : 16) + bytes.length * 8 > EC_M[version].data * 8) {
    throw new Error(`二维码内容过长：${bytes.length} 字节，放不进版本 ${version}（纠错 M）`)
  }

  const dataCodewords = buildDataCodewords(bytes, version)
  const codewords = interleaveCodewords(dataCodewords, version)
  const base = buildBaseMatrix(version, codewords)

  const forced = options.maskPattern
  const masks = forced === undefined || forced === null ? [0, 1, 2, 3, 4, 5, 6, 7] : [Number(forced)]
  let best
  for (const mask of masks) {
    if (!Number.isInteger(mask) || mask < 0 || mask > 7) throw new Error(`非法掩码：${forced}`)
    const modules = applyMaskAndCopy(base, mask)
    drawFormatBits(modules, base.isFunction, base.size, mask)
    const score = masks.length === 1 ? 0 : penaltyScore(modules, base.size)
    if (!best || score < best.score) best = { score, mask, modules }
  }

  return {
    version,
    maskPattern: best.mask,
    size: base.size,
    // modules[y][x]：1 = 黑，0 = 白
    modules: best.modules,
    textBytes: bytes.length,
  }
}

// ---------------------------------------------------------------- PNG 编码

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32 (buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk (type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crcBuffer = Buffer.alloc(4)
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([length, typeBuffer, data, crcBuffer])
}

/** 灰度 8bit PNG（无文本块，仅像素）。 */
function encodeGrayscalePng (width, height, pixels) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // color type: grayscale
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0 // filter: none
    for (let x = 0; x < width; x += 1) raw[y * stride + 1 + x] = pixels[y * width + x]
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** 矩阵 → 灰度像素（0 = 黑，255 = 白），带 quiet zone 与整数倍缩放。 */
export function matrixToPixels (matrix, options = {}) {
  const quiet = Math.max(QR_QUIET_ZONE, Math.floor(Number(options.quietZone) || 0))
  const targetWidth = Number(options.width) || QR_DEFAULT_WIDTH
  const totalModules = matrix.size + quiet * 2
  const scale = Math.max(1, Math.round(targetWidth / totalModules))
  const width = totalModules * scale
  const pixels = new Uint8Array(width * width).fill(255)

  for (let y = 0; y < matrix.size; y += 1) {
    for (let x = 0; x < matrix.size; x += 1) {
      if (!matrix.modules[y][x]) continue
      const left = (x + quiet) * scale
      const top = (y + quiet) * scale
      for (let dy = 0; dy < scale; dy += 1) {
        const rowStart = (top + dy) * width + left
        pixels.fill(0, rowStart, rowStart + scale)
      }
    }
  }
  return { width, height: width, scale, quietZone: quiet, pixels }
}

/**
 * 文本 → PNG data URL（`data:image/png;base64,...`）。
 * @param {string} text
 * @param {{ version?: number, maskPattern?: number | null, width?: number, quietZone?: number }} [options]
 */
export function renderQrPngDataUrl (text, options = {}) {
  const matrix = encodeQrMatrix(text, options)
  const image = matrixToPixels(matrix, options)
  const png = encodeGrayscalePng(image.width, image.height, image.pixels)
  return `data:image/png;base64,${png.toString('base64')}`
}
