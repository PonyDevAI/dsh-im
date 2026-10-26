// dsh-im · 微信 iLink 渠道适配器（M3：官方协议、零依赖、仅私聊）
//
// 协议：腾讯官方 iLink Bot（ilinkai.weixin.qq.com），与官方插件 @tencent-weixin/openclaw-weixin
// 同协议——扫码拿到 botToken 之后，出站 HTTP 长轮询 getupdates 收消息，sendmessage 用
// context_token 回复；媒体走 CDN，AES-128-ECB 加解密。这里不做逆向个人号协议、不做 webhook。
// M4 起支持出站文件：临时文件 → getuploadurl → CDN 加密上传 → sendmessage 媒体 item。
//
// 职责边界：只做「连接 iLink + 收发消息」——长轮询与 syncBuf 游标、入站归一化（含媒体下载/
// 解密/魔数校验）、纯文本发送、typing 状态、只读诊断。准入、会话、队列、投递三态、审批全在
// engine；这里不做业务判断。
//
// 安全约定（不可破坏）：
// - botToken 只存在于内存与宿主凭据库；本文件只把 syncBuf / context_token 落盘到 0600 状态文件。
// - 任何进入日志 / 错误 message / status 的文本都先过 redact()（token → ***）。
// - botToken、CDN AES key、syncBuf、二维码内容一律不进日志 / 错误 / status / probe 结果。
// - CDN 下载只允许 https、禁止重定向、拒绝 IP 直连 / localhost / URL 凭据；不向 CDN 发送任何凭据头。
// - 仅私聊：iLink 只有单聊，入站恒为 { kind:'dm', addressed:true }；群聊语义不存在。
//
// 协议依据（只读参考实现 @michengai/dsh-im-connect，Apache-2.0）：
//   src/channels/weixin.ts（getupdates / sendmessage / getconfig / sendtyping / CDN AES-128-ECB）
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DeliveryRejected,
  MAX_IMAGE_BYTES,
  MAX_INPUT_FILES_BYTES,
  MAX_INPUT_IMAGES,
  assertAdapter,
  normalizeImageMedia,
} from './contract.js'
import { CHANNEL_META } from './registry.js'
import { readJsonFile, writeJsonAtomic } from '../store.js'

/** 官方 iLink Bot 网关（登录态里的 baseurl 可能给区域地址，由 config.baseUrl 覆盖）。 */
export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
/** 媒体 CDN 基址（官方同款）。 */
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
/** iLink 客户端版本标记（协议要求，随官方插件取值）。 */
const CHANNEL_VERSION = '1.0.0'
/** 状态文件名（放在账号目录 cursorDir 下；0600 原子写）。 */
export const STATE_FILE_NAME = 'weixin-state.json'
const STATE_VERSION = 1

// —— 端点 ——
const PATH_GET_UPDATES = '/ilink/bot/getupdates'
const PATH_SEND_MESSAGE = '/ilink/bot/sendmessage'
const PATH_GET_CONFIG = '/ilink/bot/getconfig'
const PATH_SEND_TYPING = '/ilink/bot/sendtyping'
const PATH_GET_UPLOAD_URL = '/ilink/bot/getuploadurl'

// —— 消息 item 类型（入站 / 出站共用）——
const ITEM_TEXT = 1
const ITEM_IMAGE = 2
const ITEM_VOICE = 3
const ITEM_FILE = 4
const ITEM_VIDEO = 5

// 出站消息的消息类型 / 状态（官方语义：2 = 发送，2 = 已发送）。
const MESSAGE_TYPE_SEND = 2
const MESSAGE_STATE_SENT = 2

// 上传媒体类型（getuploadurl 的 media_type）：1=图片 2=视频 3=文件。
const UPLOAD_IMAGE = 1
const UPLOAD_VIDEO = 2
const UPLOAD_FILE = 3

// —— 关键超时 / 退避 ——
// getupdates 是服务端挂起式长轮询：服务端最长挂 65s，本地超时留 5s 余量（70s），避免自己掐断正常轮询。
const POLL_REQUEST_TIMEOUT_MS = 70_000
// 轮询失败后的固定退避（与 im-connect 实测一致）。固定而不是指数：便于日志判读，且平台恢复通常很快。
const RETRY_DELAY_MS = 5_000
/** token 失效连续达到该次数即停止并要求重新扫码（与参考实现一致）。 */
const STALE_TOKEN_LIMIT = 3
// 普通 API 调用超时（sendmessage/getconfig/sendtyping）。iLink 正常 <1s。
const API_TIMEOUT_MS = 20_000
// 诊断是设置页里的交互操作：10s 内必须给结论。
const PROBE_TIMEOUT_MS = 10_000
// 入站媒体下载超时：10MB 图片 / 20MB 文件在移动网络下都远小于 60s。
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000
// 出站文件上限（与宿主文件上传限制/入站文件上限一致）：20MB，超限在本地直接拒绝。
const MAX_OUTBOUND_FILE_BYTES = MAX_INPUT_FILES_BYTES
// 出站 CDN 上传超时：20MB 在慢速网络下要几十秒，给 120s。
const OUTBOUND_UPLOAD_TIMEOUT_MS = 120_000
// typing_ticket 缓存 5 分钟（平台 ticket 有有效期；过期就重新 getconfig）。
const TYPING_TICKET_TTL_MS = 5 * 60_000
// 状态文件里最多保留多少个用户的 context_token（一人一槽，超了丢最久没用的）。
const MAX_CONTEXT_TOKENS = 50

// —— 文案 / 长度 ——
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500
/** 引擎按 maxMessageLength 分片，这里与平台元数据对齐，避免两处数字漂移。 */
const MAX_MESSAGE_LENGTH = CHANNEL_META.weixin.maxMessageLength
const MAX_FILE_NAME_LENGTH = 120

const UNSUPPORTED_MEDIA_HINT = '暂不支持该类型的内容，请改用文字描述或重新发送。'
const MEDIA_FAILURE_HINTS = {
  image: {
    'too-large': `图片超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB，已忽略这张图；消息中的文字仍会照常处理。`,
    'too-many': `一次最多 ${MAX_INPUT_IMAGES} 张图片，多余的已忽略；消息中的文字仍会照常处理。`,
    unsupported: '图片格式不受支持（仅 PNG/JPEG/GIF/WebP），已忽略这张图；消息中的文字仍会照常处理。',
    download: '图片下载失败，已忽略这张图；消息中的文字仍会照常处理。',
    decrypt: '图片解密失败，已忽略这张图；消息中的文字仍会照常处理。',
  },
  file: {
    'too-large': `文件超过 ${Math.round(MAX_INPUT_FILES_BYTES / (1024 * 1024))}MB，已忽略这个文件；消息中的文字仍会照常处理。`,
    download: '文件下载失败，已忽略这个文件；消息中的文字仍会照常处理。',
    decrypt: '文件解密失败，已忽略这个文件；消息中的文字仍会照常处理。',
  },
}

// 出站文件名/MIME 只做静态映射，不信任平台给的字段（也避免把不可信字符串带进日志）。
const MIME_BY_EXT = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.silk': 'audio/silk', '.amr': 'audio/amr',
}

// ---------------------------------------------------------------- 错误类型

/**
 * iLink API 调用失败。字段全部是本地确定值：message 里只有 path / HTTP 状态 / ret / errcode，
 * 不含 URL、token、响应正文（平台 errmsg 可能带用户内容，一律不落日志）。
 * 不导出：宿主只看 send 抛出的 DeliveryRejected / Error。
 */
class WeixinApiError extends Error {
  constructor (path, info = {}) {
    const parts = [`weixin ${path}`]
    if (info.status) parts.push(`http ${info.status}`)
    if (Number.isFinite(info.ret) && info.ret !== 0) parts.push(`ret=${info.ret}`)
    if (Number.isFinite(info.errcode) && info.errcode !== 0) parts.push(`errcode=${info.errcode}`)
    if (info.network) parts.push(info.aborted ? 'aborted' : (info.timeout ? 'timeout' : 'network-error'))
    super(parts.join(' '))
    this.name = 'WeixinApiError'
    this.path = path
    this.status = Number.isFinite(info.status) ? info.status : 0
    this.ret = Number.isFinite(info.ret) ? info.ret : 0
    this.errcode = Number.isFinite(info.errcode) ? info.errcode : 0
    this.retryAfterMs = Number.isFinite(info.retryAfterMs) ? info.retryAfterMs : 0
    this.network = Boolean(info.network)
    this.aborted = Boolean(info.aborted)
    this.timeout = Boolean(info.timeout)
    if (info.cause !== undefined) this.cause = info.cause
  }
}

/** 入站媒体失败：kind = image|file，code 是稳定原因码；message 只用本地固定文案。 */
class MediaInputError extends Error {
  constructor (kind, code, message, cause) {
    super(message)
    this.name = 'MediaInputError'
    this.kind = kind
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

// ---------------------------------------------------------------- 纯函数（导出以便离线测试）

/** PKCS7 填充后的密文长度（AES-128-ECB）。 */
export function aesEcbPaddedSize (plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16
}

/** AES-128-ECB 加密（本适配器暂不做媒体出站；导出给单测构造密文与后续里程碑复用）。 */
export function encryptAesEcb (plaintext, key) {
  if (!Buffer.isBuffer(key) || key.length !== 16) throw new Error('aes-128-ecb 需要 16 字节 key')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()])
}

/** AES-128-ECB 解密（CDN 媒体下载后调用；key 必须是 16 字节）。 */
export function decryptAesEcb (ciphertext, key) {
  if (!Buffer.isBuffer(key) || key.length !== 16) throw new Error('aes-128-ecb 需要 16 字节 key')
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(Buffer.from(ciphertext)), decipher.final()])
}

/**
 * 解析 CDNMedia.aes_key：野外有两种编码——base64(16 原始字节) 或 base64(32 字符 hex)。
 * 解析失败抛错（调用方转成固定的 decrypt 原因码，绝不把 key 写进错误）。
 */
export function parseAesKey (aesKeyBase64) {
  if (typeof aesKeyBase64 !== 'string' || aesKeyBase64 === '') throw new Error('aes_key 缺失')
  const decoded = Buffer.from(aesKeyBase64, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new Error('aes_key 格式不符')
}

/** 从 CDN media 引用拼下载 URL：encrypt_query_param 优先，full_url 兜底。 */
export function buildCdnDownloadUrl (encryptedQueryParam, cdnBaseUrl = DEFAULT_CDN_BASE_URL) {
  return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
}

/** 只保留文件名本身（防路径穿越 / 控制字符 / 超长）。 */
export function sanitizeFileName (value) {
  if (typeof value !== 'string') return ''
  const base = value.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return cleaned.length > MAX_FILE_NAME_LENGTH ? cleaned.slice(0, MAX_FILE_NAME_LENGTH) : cleaned
}

function pickStr (object, ...keys) {
  for (const key of keys) {
    const value = object?.[key]
    if (value === undefined || value === null || value === '') continue
    return String(value)
  }
  return undefined
}

function normalizeId (value) {
  if (typeof value === 'string') return value || undefined
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value))
  if (value && typeof value === 'object') {
    const inner = pickStr(value, 'id', 'value', 'str')
    if (inner !== undefined) return normalizeId(inner)
  }
  return undefined
}

function extensionOf (name) {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name ?? ''))
  return match ? `.${match[1].toLowerCase()}` : ''
}

function mediaTypeOf (name) {
  return MIME_BY_EXT[extensionOf(name)] ?? 'application/octet-stream'
}

/** 可被 AbortSignal 打断的 sleep：stop() 时立刻醒来，不留悬挂定时器。 */
function delay (ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/** 读响应体并边读边卡上限：不信任 content-length（缺失/撒谎都不放行）。 */
async function readLimitedBytes (response, limit, kind) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    throw new MediaInputError(kind, 'too-large', '内容超过大小限制')
  }
  const reader = response?.body && typeof response.body.getReader === 'function' ? response.body.getReader() : undefined
  if (!reader) {
    if (typeof response?.arrayBuffer !== 'function') throw new MediaInputError(kind, 'download', '下载失败')
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > limit) throw new MediaInputError(kind, 'too-large', '内容超过大小限制')
    return buffer
  }
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || [])
      total += chunk.length
      if (total > limit) throw new MediaInputError(kind, 'too-large', '内容超过大小限制')
      chunks.push(chunk)
    }
  } finally {
    try { await reader.cancel?.() } catch { /* 已结束：忽略 */ }
    try { reader.releaseLock?.() } catch { /* 忽略 */ }
  }
  const out = new Uint8Array(total)
  let position = 0
  for (const chunk of chunks) {
    out.set(chunk, position)
    position += chunk.length
  }
  return out
}

/** sendFile 的 data 归一化成 Buffer：Buffer / Uint8Array / ArrayBuffer / TypedArray 都接受。 */
function toFileBytes (value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return undefined
}

/**
 * 出站文件落地：独立临时目录（mkdtemp 默认 0700）+ 0600 文件，send 返回后 finally 必删。
 * iLink 的 CDN 上传按路径读字节，所以先落盘再上传——不在内存里拼请求体。
 */
async function withOutgoingFile (name, data, send) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-wx-out-'))
  try {
    const path = join(dir, name)
    await writeFile(path, data, { mode: 0o600 })
    return await send(path)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// ---------------------------------------------------------------- 渠道工厂

/**
 * 创建微信 iLink 渠道适配器。
 * @param {{ accountId?: string, label?: string,
 *   config?: { botToken?: string, allowedUserId?: string, baseUrl?: string, syncBuf?: string,
 *              pollBackoffMs?: number, pollTimeoutMs?: number },
 *   cursorDir?: string, log?: (line: string) => void, fetchImpl?: typeof fetch }} options
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createWeixinChannel (options = {}) {
  const { accountId, label, config, cursorDir, log, fetchImpl } = options || {}
  const botToken = typeof config?.botToken === 'string' ? config.botToken.trim() : ''
  if (!botToken) throw new Error('微信渠道缺少 config.botToken（扫码登录后写入凭据库的登录态），无法创建适配器')
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('当前运行环境没有 fetch，微信渠道不可用')
  const notify = typeof log === 'function' ? log : () => {}
  const stateFile = typeof cursorDir === 'string' && cursorDir ? join(cursorDir, STATE_FILE_NAME) : ''
  // 测试 / 调优用：固定退避在单测里会是 5s×N，注入毫秒值即可离线验证重试路径。
  const retryDelayMs = Number.isFinite(config?.pollBackoffMs) && config.pollBackoffMs >= 0
    ? Number(config.pollBackoffMs)
    : RETRY_DELAY_MS
  const pollTimeoutMs = Number.isFinite(config?.pollTimeoutMs) && config.pollTimeoutMs > 0
    ? Number(config.pollTimeoutMs)
    : POLL_REQUEST_TIMEOUT_MS
  const allowedUserId = typeof config?.allowedUserId === 'string' ? config.allowedUserId.trim() : ''
  const configuredBaseUrl = typeof config?.baseUrl === 'string' ? config.baseUrl.trim() : ''

  // —— 状态 ——
  let state = 'idle' // idle | starting | running | stopped | error
  let lifecycle = null // { stopped: boolean, controller: AbortController, signal: AbortSignal }
  let pollTask = null
  let startTask = null
  let handler
  let lastError = ''
  /** 致命错误（登录态连续失效）：保留下来让下一次 start() 直接抛出，要求重新扫码。 */
  let fatalError = null
  let token = botToken
  /** 轮询游标（不透明字符串，绝不进日志）。 */
  let syncBuf = ''
  let persistedSyncBuf = ''
  let stateWriteWarned = false
  /** context_token 是否比落盘版本新（游标没变时也要把新 token 落盘，重启后才能继续回复）。 */
  let contextDirty = false
  /** userId → context_token（回复凭据，随状态文件落盘 0600；绝不进日志）。 */
  const contextTokens = new Map()
  /** userId → { ticket, expiresAt }：typing ticket 缓存 ≤5 分钟。 */
  const typingTickets = new Map()

  // —— 脱敏 / 日志 ——

  /** 抹掉 token 与 Authorization 头；syncBuf/context_token 从不进入这些字符串，这里只兜底。 */
  function redact (value) {
    let out = typeof value === 'string' ? value : String(value ?? '')
    if (token) out = out.split(token).join('***')
    return out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
  }

  function truncate (value, limit) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim()
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
  }

  /** 统一错误摘要：脱敏 + 单行 + 截断，可直接进日志 / status。 */
  function describe (error) {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return truncate(redact(message || error?.name || '未知错误'), MAX_ERROR_LENGTH)
  }

  function safeLog (line) {
    try {
      notify(truncate(redact(String(line ?? '')), MAX_LOG_LENGTH))
    } catch {
      // 宿主 logger 抛错不能影响轮询
    }
  }

  /** 挂 cause 前先脱敏；原文不含敏感串时保留原对象，方便宿主调试。 */
  function sanitizeCause (error) {
    if (!(error instanceof Error)) return undefined
    const message = redact(error.message || error.name || '')
    if (message === error.message) return error
    const copy = new Error(message)
    copy.name = error.name
    if (typeof error.code === 'string') copy.code = error.code
    return copy
  }

  // —— 状态文件（syncBuf + context_token）——

  function loadState () {
    if (!stateFile) return
    try {
      const { value, corrupt } = readJsonFile(stateFile, null)
      if (corrupt) safeLog(`[weixin] ${STATE_FILE_NAME} 解析失败，已备份损坏文件并从空游标开始`)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const savedBuf = typeof value.syncBuf === 'string' ? value.syncBuf : ''
      const seedBuf = typeof config?.syncBuf === 'string' ? config.syncBuf : ''
      // 落盘游标比 config 里的旧值新：文件优先，config.syncBuf 只作为首次启动的种子。
      syncBuf = savedBuf || seedBuf
      persistedSyncBuf = savedBuf
      if (value.contextTokens && typeof value.contextTokens === 'object' && !Array.isArray(value.contextTokens)) {
        for (const [userId, contextToken] of Object.entries(value.contextTokens)) {
          if (typeof userId === 'string' && userId && typeof contextToken === 'string' && contextToken) {
            contextTokens.set(userId, contextToken)
          }
        }
      }
    } catch (error) {
      safeLog(`[weixin] 读取 ${STATE_FILE_NAME} 失败，将从空游标开始：${describe(error)}`)
    }
  }

  /** 原子写状态（0600）。写失败只提示一次，不影响收消息；syncBuf 值本身不落日志。 */
  function persistState (force = false) {
    if (!stateFile) return
    if (!force && !contextDirty && syncBuf === persistedSyncBuf) return
    try {
      // 只保留最近 MAX_CONTEXT_TOKENS 个用户，避免状态文件无限长。
      const entries = [...contextTokens.entries()].slice(-MAX_CONTEXT_TOKENS)
      writeJsonAtomic(stateFile, {
        version: STATE_VERSION,
        syncBuf,
        contextTokens: Object.fromEntries(entries),
      })
      persistedSyncBuf = syncBuf
      contextDirty = false
    } catch (error) {
      if (!stateWriteWarned) {
        stateWriteWarned = true
        safeLog(`[weixin] 写入 ${STATE_FILE_NAME} 失败（后续不再提示）：${describe(error)}`)
      }
    }
  }

  loadState()

  // —— 配置校验 ——

  /** baseUrl 只允许 https + weixin.qq.com（含子域）；返回错误码而不是抛异常，便于 probe 复用。 */
  function baseUrlProblem () {
    let target
    try {
      target = new URL(configuredBaseUrl || DEFAULT_BASE_URL)
    } catch {
      return 'invalid-base-url'
    }
    if (target.protocol !== 'https:') return 'insecure-base-url'
    if (target.username || target.password) return 'invalid-base-url'
    const host = target.hostname.replace(/\.$/, '')
    if (host !== 'weixin.qq.com' && !host.endsWith('.weixin.qq.com')) return 'unexpected-base-url'
    if (isIP(host)) return 'unexpected-base-url'
    return ''
  }

  function baseUrl () {
    return (configuredBaseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  }

  function headers () {
    return {
      'content-type': 'application/json',
      'iLink-App-ClientVersion': '1',
      // 官方客户端用「随机 uint32 的 base64」当设备指纹；每个适配器实例一个，不含任何用户信息。
      'X-WECHAT-UIN': Buffer.from(String(Math.floor(Math.random() * 0xffffffff)), 'utf8').toString('base64'),
      Authorization: `Bearer ${token}`,
      AuthorizationType: 'ilink_bot_token',
    }
  }

  // —— HTTP ——

  function retryAfterMsOf (response) {
    const raw = Number(response?.headers?.get?.('retry-after'))
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 1000) : 0
  }

  /**
   * 调一次 iLink 接口。成功返回解析后的 JSON；失败抛 WeixinApiError（message 已脱敏）。
   * 注意：URL 与请求头里带 token，所以错误只描述 path / 状态码 / ret / errcode。
   */
  async function postJson (path, body, callOptions = {}) {
    const timeoutSignal = AbortSignal.timeout(callOptions.timeoutMs ?? API_TIMEOUT_MS)
    const signal = callOptions.signal ? AbortSignal.any([callOptions.signal, timeoutSignal]) : timeoutSignal
    let response
    try {
      response = await doFetch(`${baseUrl()}${path}`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body ?? {}),
        signal,
      })
    } catch (error) {
      throw new WeixinApiError(path, {
        network: true,
        aborted: callOptions.signal?.aborted === true,
        timeout: timeoutSignal.aborted,
        cause: sanitizeCause(error),
      })
    }
    let data
    try {
      data = await response.json()
    } catch {
      data = undefined
    }
    const status = Number(response?.status) || 0
    if (status < 200 || status >= 300) {
      throw new WeixinApiError(path, {
        status,
        ret: Number(data?.ret),
        errcode: Number(data?.errcode),
        retryAfterMs: retryAfterMsOf(response),
      })
    }
    const ret = Number(data?.ret ?? 0)
    const errcode = Number(data?.errcode ?? 0)
    if ((Number.isFinite(ret) && ret !== 0) || (Number.isFinite(errcode) && errcode !== 0)) {
      throw new WeixinApiError(path, { status, ret, errcode })
    }
    return data && typeof data === 'object' ? data : {}
  }

  /** 登录态失效：iLink 用 ret/errcode = -14；HTTP 401 同义。 */
  function isStaleTokenError (error) {
    if (!(error instanceof WeixinApiError)) return false
    if (error.status === 401) return true
    return error.ret === -14 || error.errcode === -14
  }

  // —— 入站 ——

  function mediaFailureHint (error) {
    const kind = error instanceof MediaInputError && MEDIA_FAILURE_HINTS[error.kind] ? error.kind : 'image'
    const table = MEDIA_FAILURE_HINTS[kind]
    const code = error instanceof MediaInputError && table[error.code] ? error.code : 'download'
    return table[code]
  }

  /** 媒体引用里的 AES key：image_item.aeskey（hex）优先，media.aes_key（base64）兜底。 */
  function aesKeyOf (mediaRef, hexKey, kind) {
    if (typeof hexKey === 'string' && /^[0-9a-fA-F]{32}$/.test(hexKey)) return Buffer.from(hexKey, 'hex')
    const base64 = pickStr(mediaRef, 'aes_key')
    if (!base64) {
      // encrypt_type=1 表示内容已加密：没有 key 就没法还原，必须报失败而不是把密文当图片。
      if (Number(mediaRef?.encrypt_type) === 1) throw new MediaInputError(kind, 'decrypt', '缺少解密信息')
      return undefined
    }
    try {
      return parseAesKey(base64)
    } catch {
      throw new MediaInputError(kind, 'decrypt', '解密信息无效')
    }
  }

  /** 取 CDN 下载 URL 并做安全校验（https、非 IP/localhost、无 URL 凭据）。 */
  function cdnUrlOf (mediaRef, kind) {
    if (!mediaRef || typeof mediaRef !== 'object') throw new MediaInputError(kind, 'download', '缺少下载地址')
    const queryParam = pickStr(mediaRef, 'encrypt_query_param')
    const candidate = queryParam ? buildCdnDownloadUrl(queryParam) : pickStr(mediaRef, 'full_url')
    if (!candidate) throw new MediaInputError(kind, 'download', '缺少下载地址')
    let target
    try {
      target = new URL(candidate)
    } catch {
      throw new MediaInputError(kind, 'unsafe', '下载地址无效')
    }
    const host = target.hostname.replace(/\.$/, '')
    if (target.protocol !== 'https:' || target.username || target.password ||
      isIP(host) || host.includes(':') || host === 'localhost' || host.endsWith('.localhost')) {
      throw new MediaInputError(kind, 'unsafe', '下载地址不安全')
    }
    return candidate
  }

  /**
   * 下载 CDN 媒体并（按需）AES-128-ECB 解密。
   * 硬约束：禁止重定向（密文 URL 不跟随到第三方）、不发送任何凭据头、边读边卡上限。
   */
  async function downloadCdnBytes (mediaRef, aesKey, limit, kind) {
    const url = cdnUrlOf(mediaRef, kind)
    let response
    try {
      response = await doFetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS),
      })
    } catch (error) {
      throw new MediaInputError(kind, 'download', '媒体下载失败', sanitizeCause(error))
    }
    if (Number(response?.status) >= 300 && Number(response?.status) < 400) {
      throw new MediaInputError(kind, 'unsafe', '下载被重定向')
    }
    if (!response || response.ok !== true) throw new MediaInputError(kind, 'download', '媒体下载失败')
    // 密文比明文最多多一个 16 字节分组（PKCS7），所以先按 padded 上限读，解密后再按明文上限复核。
    const readLimit = aesKey ? aesEcbPaddedSize(limit) : limit
    let encrypted
    try {
      encrypted = await readLimitedBytes(response, readLimit, kind)
    } catch (error) {
      if (error instanceof MediaInputError) throw error
      throw new MediaInputError(kind, 'download', '媒体下载失败', sanitizeCause(error))
    }
    if (encrypted.length === 0) throw new MediaInputError(kind, 'download', '媒体内容为空')
    if (!aesKey) return encrypted
    let plain
    try {
      plain = decryptAesEcb(encrypted, aesKey)
    } catch {
      throw new MediaInputError(kind, 'decrypt', '媒体解密失败')
    }
    if (plain.length > limit) throw new MediaInputError(kind, 'too-large', '内容超过大小限制')
    return new Uint8Array(plain)
  }

  /** 入站图片：解密后按字节魔数校验（normalizeImageMedia），不信任文件名 / Content-Type。 */
  async function downloadImageItem (item) {
    const imageItem = item?.image_item && typeof item.image_item === 'object' ? item.image_item : {}
    const mediaRef = imageItem.media
    const aesKey = aesKeyOf(mediaRef, pickStr(imageItem, 'aeskey'), 'image')
    const data = await downloadCdnBytes(mediaRef, aesKey, MAX_IMAGE_BYTES, 'image')
    try {
      return normalizeImageMedia({ kind: 'image', data })
    } catch {
      throw new MediaInputError('image', 'unsupported', '图片格式不受支持')
    }
  }

  /** 入站文件（含语音/视频）：解密后按 kind:'file' 交给 engine 上传。 */
  async function downloadFileItem (item, itemType) {
    const itemKey = itemType === ITEM_FILE ? 'file_item' : (itemType === ITEM_VOICE ? 'voice_item' : 'video_item')
    const fileItem = item?.[itemKey] && typeof item[itemKey] === 'object' ? item[itemKey] : {}
    const mediaRef = fileItem.media
    const aesKey = aesKeyOf(mediaRef, undefined, 'file')
    const declaredName = sanitizeFileName(pickStr(fileItem, 'file_name'))
    const fallbackName = itemType === ITEM_VOICE ? 'voice.silk' : (itemType === ITEM_VIDEO ? 'video.mp4' : 'file.bin')
    const name = declaredName || fallbackName
    const data = await downloadCdnBytes(mediaRef, aesKey, MAX_INPUT_FILES_BYTES, 'file')
    return { kind: 'file', data, name, mediaType: mediaTypeOf(name) }
  }

  /**
   * 解析一条原始入站消息。返回 null 表示不是可投递的私聊消息。
   * item 类型：1 文本 / 2 图片 / 3 语音 / 4 文件 / 5 视频（语音优先用服务端转写文本）。
   */
  function parseInbound (raw) {
    if (!raw || typeof raw !== 'object') return null
    let message = raw
    if (raw.message && typeof raw.message === 'object') message = { ...raw, ...raw.message }
    // message_type 1 = 用户消息；其它（事件 / 回执）不投递。
    if (message.message_type !== undefined && Number(message.message_type) !== 1) return null
    const fromUserId = pickStr(message, 'from_user_id', 'from_user')
    if (!fromUserId) return null
    const parts = []
    const jobs = []
    if (typeof message.text === 'string' && message.text) parts.push(message.text)
    const items = Array.isArray(message.item_list) ? message.item_list : []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const type = Number(item.type ?? 0)
      if (type === ITEM_TEXT) {
        const text = pickStr(item.text_item, 'text')
        if (text) parts.push(text)
        continue
      }
      if (type === ITEM_VOICE) {
        const asr = pickStr(item.voice_item, 'text')
        if (asr) {
          // 官方服务端已转写：直接用文本，避免把不可播放的 silk 当文件塞给模型。
          parts.push(`[语音] ${asr}`)
          continue
        }
        jobs.push({ kind: 'file', itemType: type, item })
        continue
      }
      if (type === ITEM_IMAGE) {
        jobs.push({ kind: 'image', itemType: type, item })
        continue
      }
      if (type === ITEM_FILE || type === ITEM_VIDEO) {
        jobs.push({ kind: 'file', itemType: type, item })
        continue
      }
      // 未知类型：不下载，记一条固定文案（不回平台字段）
      safeLog(`[weixin] 未知 item 类型（已忽略）：${type}`)
    }
    const text = parts.join('').trim()
    const messageId = String(
      normalizeId(message.message_id) ?? normalizeId(message.msg_id) ??
      `${fromUserId}:${pickStr(message, 'create_time_ms', 'create_time') ?? ''}`,
    )
    return {
      fromUserId,
      contextToken: pickStr(message, 'context_token'),
      text,
      jobs,
      messageId,
      username: pickStr(message, 'from_user_nickname', 'from_user_name'),
    }
  }

  /** 媒体获取失败的用户提示（固定文案，best-effort；失败只记日志）。 */
  async function sendHint (userId, notice) {
    try {
      await sendText(userId, notice)
    } catch (error) {
      safeLog(`[weixin] 媒体提示未发送（忽略）：${describe(error)}`)
    }
  }

  /** 处理一条原始消息：白名单 → 媒体下载 → 归一化成 ImMessage → handler（单条隔离）。 */
  async function handleInbound (raw, lc) {
    const parsed = parseInbound(raw)
    if (!parsed) return
    if (!lc || lc.stopped) return
    // 不在适配器里静默丢非白名单用户：准入交给 engine（它会把未批准用户记 pending 并回提示），
    // 渠道级硬白名单通过 authorizes() 三态表达（见适配器对象）。
    if (parsed.contextToken) {
      contextTokens.set(parsed.fromUserId, parsed.contextToken)
      contextDirty = true
    }

    // 并发下载该条消息的多份媒体；单份失败只影响自己（不静默丢文字）。
    const settled = await Promise.allSettled(parsed.jobs.map(async (job) => (
      job.kind === 'image' ? await downloadImageItem(job.item) : await downloadFileItem(job.item, job.itemType)
    )))
    if (!lc || lc.stopped) return
    const media = []
    const hints = []
    let imageCount = 0
    for (let index = 0; index < settled.length; index += 1) {
      const job = parsed.jobs[index]
      const result = settled[index]
      if (result.status === 'rejected') {
        const error = result.reason
        const code = error instanceof MediaInputError ? error.code : 'download'
        safeLog(`[weixin] ${job.kind === 'image' ? '图片' : '文件'}获取失败（已回提示、保留文字）：${code}`)
        hints.push(mediaFailureHint(error))
        continue
      }
      const item = result.value
      if (item.kind === 'image') {
        imageCount += 1
        if (imageCount > MAX_INPUT_IMAGES) {
          if (!hints.includes(MEDIA_FAILURE_HINTS.image['too-many'])) hints.push(MEDIA_FAILURE_HINTS.image['too-many'])
          continue
        }
      }
      media.push(item)
    }

    // 没有任何可投递内容：只回提示（否则用户会以为消息丢了）。
    if (!parsed.text && media.length === 0) {
      const notice = hints[0] || (parsed.jobs.length > 0 ? UNSUPPORTED_MEDIA_HINT : '')
      if (notice && typeof handler === 'function') await sendHint(parsed.fromUserId, notice)
      return
    }
    if (typeof handler !== 'function') return
    if (hints.length > 0) await sendHint(parsed.fromUserId, hints[0])
    try {
      await handler({
        chatId: parsed.fromUserId,
        userId: parsed.fromUserId,
        ...(parsed.username ? { username: parsed.username } : {}),
        text: parsed.text,
        // iLink 只有单聊，不存在群聊 @ 语义。
        kind: 'dm',
        addressed: true,
        messageId: parsed.messageId,
        ...(media.length > 0 ? { media } : {}),
      })
    } catch (error) {
      // 单条隔离：handler 抛错不能退出轮询，否则一条坏消息就把机器人打死
      safeLog(`[weixin] 处理消息失败（已忽略该条）：${describe(error)}`)
    }
  }

  // —— 长轮询 ——

  async function pollLoop (lc) {
    let staleCount = 0
    while (!lc.stopped) {
      let data
      try {
        data = await postJson(PATH_GET_UPDATES, {
          get_updates_buf: syncBuf,
          base_info: { channel_version: CHANNEL_VERSION },
        }, { timeoutMs: pollTimeoutMs, signal: lc.signal })
        if (lastError) {
          lastError = ''
          safeLog('[weixin] 长轮询已恢复')
        }
        staleCount = 0
      } catch (error) {
        if (lc.stopped) return
        if (isStaleTokenError(error)) {
          staleCount += 1
          // 只记次数，不记 syncBuf / userId / 平台 errmsg。
          safeLog(`[weixin] 登录态失效（${staleCount}/${STALE_TOKEN_LIMIT}）`)
          lastError = '登录态已失效'
          if (staleCount >= STALE_TOKEN_LIMIT) {
            // 连续失效：停止轮询并把致命错误留给下一次 start() 抛出（要求重新扫码）。
            fatalError = new Error('微信登录态已失效（连续 3 次），请重新扫码登录后重新连接该账号')
            throw fatalError
          }
          await delay(retryDelayMs, lc.signal)
          continue
        }
        staleCount = 0
        lastError = describe(error)
        safeLog(`[weixin] 长轮询失败，${Math.round(retryDelayMs / 100) / 10}s 后重试：${lastError}`)
        await delay(retryDelayMs, lc.signal)
        continue
      }
      if (lc.stopped) return
      // 先推进游标再逐条处理：getupdates 是批次语义，崩溃最多重复一批已处理消息（at-least-once）。
      const nextCursor = pickStr(data, 'get_updates_buf', 'cursor', 'sync_buf')
      if (nextCursor && nextCursor !== syncBuf) syncBuf = nextCursor
      const list = Array.isArray(data.msgs)
        ? data.msgs
        : (Array.isArray(data.messages) ? data.messages : (Array.isArray(data.updates) ? data.updates : []))
      for (const raw of list) {
        if (lc.stopped) break
        await handleInbound(raw, lc)
      }
      persistState()
    }
  }

  // —— 生命周期 ——

  /**
   * 启动前握手：只读 getconfig，确认登录态还行得通。
   * 没有 allowedUserId 时无法调用（该接口按用户维度），跳过握手，交给轮询探测。
   */
  async function preflight () {
    if (!allowedUserId) return
    try {
      await postJson(PATH_GET_CONFIG, {
        ilink_user_id: allowedUserId,
        context_token: contextTokens.get(allowedUserId) ?? '',
        base_info: { channel_version: CHANNEL_VERSION },
      }, { timeoutMs: PROBE_TIMEOUT_MS })
    } catch (error) {
      if (isStaleTokenError(error)) throw error
      // 网络抖动 / 平台繁忙不该阻止启动：日志记一条，轮询会继续重试。
      safeLog(`[weixin] 启动握手未完成（将继续轮询）：${describe(error)}`)
    }
  }

  async function doStart () {
    state = 'starting'
    lastError = ''
    fatalError = null
    const urlProblem = baseUrlProblem()
    if (urlProblem) {
      state = 'error'
      lastError = urlProblem
      throw new Error(`微信 iLink 网关地址不可用（${urlProblem}），请检查 config.baseUrl`)
    }
    try {
      await preflight()
    } catch (error) {
      state = 'error'
      lastError = '登录态已失效'
      fatalError = new Error('微信登录态已失效，请重新扫码登录后再连接该账号')
      throw fatalError
    }
    const controller = new AbortController()
    const lc = { stopped: false, controller, signal: controller.signal }
    lifecycle = lc
    state = 'running'
    safeLog('[weixin] 已连接 iLink，开始长轮询')
    pollTask = pollLoop(lc).catch((error) => {
      if (lc.stopped) return
      state = 'error'
      lastError = describe(error)
      safeLog(`[weixin] 轮询循环异常退出：${lastError}`)
    })
  }

  async function start () {
    if (state === 'running' || state === 'starting') {
      if (startTask) await startTask
      return
    }
    // 上次运行因登录态失效而终止：同一实例不自动复活，明确要求重新扫码（manager 重建适配器后才拿到新 token）。
    if (fatalError) throw fatalError
    if (!token) throw new Error('微信渠道缺少登录态（botToken），请重新扫码登录')
    if (startTask) return startTask
    const task = doStart()
    startTask = task
    try {
      await task
    } finally {
      if (startTask === task) startTask = null
    }
  }

  async function stop () {
    const current = lifecycle
    if (current) {
      current.stopped = true
      try { current.controller.abort() } catch { /* 已 abort：忽略 */ }
    }
    const pendingStart = startTask
    if (pendingStart) await pendingStart.catch(() => {})
    // start 可能在 stop 之后才把生命周期建好（preflight 期间调用了 stop）：再收一次
    const late = lifecycle
    if (late && !late.stopped) {
      late.stopped = true
      try { late.controller.abort() } catch { /* 忽略 */ }
    }
    const pendingPoll = pollTask
    if (pendingPoll) await pendingPoll.catch(() => {})
    pollTask = null
    lifecycle = null
    if (state !== 'idle') state = 'stopped'
    // 只在有变化时落盘：probe / 未启动就 stop 的场景不该凭空创建一个空状态文件。
    persistState()
  }

  // —— 出站 ——

  /**
   * DeliveryRejected（明确拒收，允许引擎自动重试）与普通 Error（送达未知，绝不重发）的分界。
   * 口径：HTTP 4xx（400/401/403/429…）与 iLink 明确 ret(-2 入队失败 / -14 登录失效) = 拒收；
   * 网络中断 / 超时 / 5xx / 其它 ret = 送达未知。
   */
  function mapSendError (error, label = 'sendmessage') {
    const detail = describe(error)
    if (!(error instanceof WeixinApiError)) {
      return error instanceof Error
        ? new Error(truncate(`weixin ${label} 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), { cause: sanitizeCause(error) })
        : new Error(detail || `weixin ${label} 失败（送达未知）`)
    }
    const cause = sanitizeCause(error)
    if (error.network) {
      return new Error(truncate(`weixin ${label} 请求未完成（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.status === 429) {
      const wait = error.retryAfterMs > 0 ? `，retry-after=${Math.ceil(error.retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`weixin ${label} 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs: error.retryAfterMs, ...(cause ? { cause } : {}) })
    }
    if (error.status >= 400 && error.status < 500) {
      return new DeliveryRejected(truncate(`weixin ${label} 被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.ret === -2) {
      // 官方插件同款：-2 是 iLink 间歇性入队失败，消息未入队，重发不会重复。
      return new DeliveryRejected(truncate(`weixin ${label} 入队失败：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.ret === -14 || error.errcode === -14) {
      return new DeliveryRejected(truncate(`weixin ${label} 登录态已失效：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    return new Error(truncate(`weixin ${label} 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  /** 统一解析 chatId：iLink 的会话键就是对方 userId，空值在本地就抛（调用方 bug）。 */
  function resolveChatId (chatId) {
    const value = typeof chatId === 'string' ? chatId.trim() : String(chatId ?? '')
    if (!value) throw new Error('weixin chatId 不能为空')
    return value
  }

  function clientId () {
    return `dsh-im:${Date.now()}:${randomBytes(6).toString('hex')}`
  }

  /** 发一条纯文本（引擎已按 maxMessageLength 分片；这里不再成功切分）。 */
  async function sendText (userId, text, signal) {
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload) throw new Error('weixin sendmessage 未发送：正文为空')
    await postJson(PATH_SEND_MESSAGE, {
      msg: {
        from_user_id: '',
        to_user_id: userId,
        client_id: clientId(),
        message_type: MESSAGE_TYPE_SEND,
        message_state: MESSAGE_STATE_SENT,
        // 回复必须带该用户最近一条消息给的 context_token；没有就传空串（平台会明确拒收）。
        context_token: contextTokens.get(userId) ?? '',
        item_list: [{ type: ITEM_TEXT, text_item: { text: payload } }],
      },
      base_info: { channel_version: CHANNEL_VERSION },
    }, { timeoutMs: API_TIMEOUT_MS, signal })
  }

  async function send (chatId, text) {
    const userId = resolveChatId(chatId)
    try {
      await sendText(userId, text)
    } catch (error) {
      throw mapSendError(error)
    }
  }

  /** 发一条非文本 item（媒体出站）：与文本共用 sendmessage / context_token / 错误分类。 */
  async function sendMediaItem (userId, item, signal) {
    try {
      await postJson(PATH_SEND_MESSAGE, {
        msg: {
          from_user_id: '',
          to_user_id: userId,
          client_id: clientId(),
          message_type: MESSAGE_TYPE_SEND,
          message_state: MESSAGE_STATE_SENT,
          context_token: contextTokens.get(userId) ?? '',
          item_list: [item],
        },
        base_info: { channel_version: CHANNEL_VERSION },
      }, { timeoutMs: API_TIMEOUT_MS, signal })
    } catch (error) {
      throw mapSendError(error, 'sendFile 发送')
    }
  }

  /**
   * 上传出站文件到 iLink CDN（官方流程：getuploadurl → AES-128-ECB 加密 → POST 密文）。
   * 硬约束：只允许 https、禁止 URL 凭据 / IP 直连 / localhost 的上传地址；filekey、aeskey、
   * 上传地址一律不进日志与错误；失败分类与文本发送同口径（4xx → DeliveryRejected，5xx/网络 → 未知）。
   * @returns {{ downloadParam: string, aeskeyHex: string, rawsize: number, filesizeCiphertext: number }}
   */
  async function uploadToCdn (path, userId, mediaType, signal) {
    let plaintext
    try {
      plaintext = await readFile(path)
    } catch (error) {
      throw new Error('微信 sendFile 读取临时文件失败', { cause: sanitizeCause(error) })
    }
    const rawsize = plaintext.length
    const rawfilemd5 = createHash('md5').update(plaintext).digest('hex')
    const filesize = aesEcbPaddedSize(rawsize)
    const filekey = randomBytes(16).toString('hex')
    const aeskey = randomBytes(16)
    let uploaded
    try {
      uploaded = await postJson(PATH_GET_UPLOAD_URL, {
        filekey,
        media_type: mediaType,
        to_user_id: userId,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey: aeskey.toString('hex'),
      }, { timeoutMs: API_TIMEOUT_MS, signal })
    } catch (error) {
      throw mapSendError(error, 'sendFile 上传')
    }
    const uploadFullUrl = pickStr(uploaded, 'upload_full_url')?.trim()
    const uploadParam = pickStr(uploaded, 'upload_param')
    if (!uploadFullUrl && !uploadParam) throw new Error('微信 sendFile 上传失败：getuploadurl 未返回上传地址')
    const cdnUrl = uploadFullUrl || `${DEFAULT_CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
    let target
    try {
      target = new URL(cdnUrl)
    } catch {
      throw new Error('微信 sendFile 上传失败：上传地址无效')
    }
    const host = target.hostname.replace(/\.$/, '')
    if (target.protocol !== 'https:' || target.username || target.password ||
      isIP(host) || host.includes(':') || host === 'localhost' || host.endsWith('.localhost')) {
      throw new Error('微信 sendFile 上传失败：上传地址不安全')
    }
    const timeoutSignal = AbortSignal.timeout(OUTBOUND_UPLOAD_TIMEOUT_MS)
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let response
    try {
      response = await doFetch(cdnUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: encryptAesEcb(plaintext, aeskey),
        signal: requestSignal,
      })
    } catch (error) {
      // 调用方主动取消：按取消原样抛出（不是"送达未知"，引擎不会重试）
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('微信 sendFile 已取消')
      throw new Error('微信 sendFile 上传失败（送达未知）：网络中断', { cause: sanitizeCause(error) })
    }
    const status = Number(response?.status) || 0
    if (status !== 200) {
      if (status === 429) {
        const retryAfterMs = retryAfterMsOf(response)
        const wait = retryAfterMs > 0 ? `，retry-after=${Math.ceil(retryAfterMs / 1000)}s` : ''
        throw new DeliveryRejected(`微信 sendFile 上传被限流${wait}`, { retryAfterMs })
      }
      if (status === 400 || status === 401 || status === 403) {
        throw new DeliveryRejected(`微信 sendFile 上传被拒收：http ${status}`)
      }
      throw new Error(`微信 sendFile 上传失败（送达未知）：http ${status || 'unknown'}`)
    }
    const downloadParam = typeof response.headers?.get === 'function' ? response.headers.get('x-encrypted-param') : undefined
    if (typeof downloadParam !== 'string' || !downloadParam) throw new Error('微信 sendFile 上传失败：CDN 响应缺少 download 参数')
    return { downloadParam, aeskeyHex: aeskey.toString('hex'), rawsize, filesizeCiphertext: filesize }
  }

  /**
   * 出站文件（M4）：临时文件 → getuploadurl → CDN AES-128-ECB 上传 → sendmessage 媒体 item。
   * 按扩展名路由：图片 → image_item / 视频 → video_item / 其它 → file_item。
   * ≤20MB；超限与空内容是本地普通 Error（不发任何请求）。文件名只留 basename 并截断。
   */
  async function sendFile (chatId, file, signal) {
    const userId = resolveChatId(chatId)
    const bytes = toFileBytes(file?.data)
    if (!bytes || bytes.length === 0) throw new Error('微信 sendFile 未发送：文件内容为空或 data 不是字节数组')
    if (bytes.length > MAX_OUTBOUND_FILE_BYTES) {
      throw new Error(`微信 sendFile 未发送：文件超过 ${Math.round(MAX_OUTBOUND_FILE_BYTES / (1024 * 1024))}MB 上限`)
    }
    const name = sanitizeFileName(file?.name) || 'file'
    const mime = mediaTypeOf(name)
    const uploadType = mime.startsWith('image/') ? UPLOAD_IMAGE : (mime.startsWith('video/') ? UPLOAD_VIDEO : UPLOAD_FILE)
    await withOutgoingFile(name, bytes, async (path) => {
      const uploaded = await uploadToCdn(path, userId, uploadType, signal)
      signal?.throwIfAborted()
      const media = {
        encrypt_query_param: uploaded.downloadParam,
        // 出站 aes_key 约定 base64(hex 字符串)（与官方插件一致）；入站解析两种编码都支持。
        aes_key: Buffer.from(uploaded.aeskeyHex).toString('base64'),
        encrypt_type: 1,
      }
      const item = uploadType === UPLOAD_IMAGE
        ? { type: ITEM_IMAGE, image_item: { media, mid_size: uploaded.filesizeCiphertext } }
        : (uploadType === UPLOAD_VIDEO
            ? { type: ITEM_VIDEO, video_item: { media, video_size: uploaded.filesizeCiphertext } }
            : { type: ITEM_FILE, file_item: { media, file_name: name, len: String(uploaded.rawsize) } })
      await sendMediaItem(userId, item, signal)
    })
  }

  /** typing：getconfig 拿 ticket（按用户缓存 ≤5 分钟）→ sendtyping。失败只记日志。 */
  async function sendAction (chatId, action = 'typing') {
    if (action !== 'typing') {
      // 不先截断：截断会把 token 切成「前半段仍可读」的残片，先让 safeLog 的 redact() 抹掉再截断。
      safeLog(`[weixin] sendAction 不支持的动作（已忽略）：${String(action ?? '')}`)
      return
    }
    let userId
    try {
      userId = resolveChatId(chatId)
    } catch (error) {
      safeLog(`[weixin] sendAction 无法解析 chatId（已忽略）：${describe(error)}`)
      return
    }
    try {
      let cached = typingTickets.get(userId)
      if (!cached || Date.now() >= cached.expiresAt) {
        const loginConfig = await postJson(PATH_GET_CONFIG, {
          ilink_user_id: userId,
          context_token: contextTokens.get(userId) ?? '',
          base_info: { channel_version: CHANNEL_VERSION },
        }, { timeoutMs: API_TIMEOUT_MS })
        const ticket = pickStr(loginConfig, 'typing_ticket')
        if (!ticket) return
        cached = { ticket, expiresAt: Date.now() + TYPING_TICKET_TTL_MS }
        typingTickets.set(userId, cached)
      }
      await postJson(PATH_SEND_TYPING, {
        ilink_user_id: userId,
        typing_ticket: cached.ticket,
        status: 1,
        base_info: { channel_version: CHANNEL_VERSION },
      }, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      safeLog(`[weixin] typing 状态发送失败（忽略）：${describe(error)}`)
    }
  }

  // —— 诊断 ——

  function classifyProbeError (error) {
    if (!(error instanceof WeixinApiError)) return { status: 'unverified', reason: 'unknown-error' }
    if (error.aborted) return { status: 'unverified', reason: 'aborted' }
    if (error.timeout) return { status: 'unverified', reason: 'timeout' }
    if (error.network) return { status: 'unverified', reason: 'network-error' }
    if (error.status === 401 || error.ret === -14 || error.errcode === -14) return { status: 'failed', reason: 'token-invalid' }
    if (error.status === 403) return { status: 'failed', reason: 'forbidden' }
    return { status: 'failed', reason: 'rejected' }
  }

  /**
   * 只读诊断：凭据是否齐、网关地址是否安全、登录态是否还能换到 typing_ticket。
   * 不建轮询、不发消息；reason 只用稳定原因码，不回平台正文与 userId。
   */
  async function probe (signal) {
    const checks = []
    const credentialStart = Date.now()
    checks.push(token
      ? { id: 'credentials', status: 'passed', durationMs: Date.now() - credentialStart }
      : { id: 'credentials', status: 'failed', durationMs: Date.now() - credentialStart, reason: 'missing-token' })

    const configStart = Date.now()
    const urlProblem = baseUrlProblem()
    checks.push(urlProblem
      ? { id: 'config', status: 'failed', durationMs: Date.now() - configStart, reason: urlProblem }
      : { id: 'config', status: 'passed', durationMs: Date.now() - configStart })

    if (!token || urlProblem) {
      checks.push({ id: 'login', status: 'unverified', reason: 'missing-credentials' })
      return checks
    }
    if (!allowedUserId) {
      // getconfig 是用户维度接口；没有白名单 userId 时无法只读验证登录态。
      checks.push({ id: 'login', status: 'unverified', reason: 'missing-user' })
      return checks
    }
    if (signal?.aborted) {
      checks.push({ id: 'login', status: 'unverified', reason: 'aborted' })
      return checks
    }
    const loginStart = Date.now()
    try {
      const data = await postJson(PATH_GET_CONFIG, {
        ilink_user_id: allowedUserId,
        context_token: contextTokens.get(allowedUserId) ?? '',
        base_info: { channel_version: CHANNEL_VERSION },
      }, { timeoutMs: PROBE_TIMEOUT_MS, signal })
      const ticket = pickStr(data, 'typing_ticket')
      checks.push(ticket
        ? { id: 'login', status: 'passed', durationMs: Date.now() - loginStart }
        : { id: 'login', status: 'failed', durationMs: Date.now() - loginStart, reason: 'invalid-response' })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'login', status: verdict.status, durationMs: Date.now() - loginStart, reason: verdict.reason })
    }
    return checks
  }

  // —— 适配器对象 ——

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'weixin',
    platform: 'weixin',
    label: typeof label === 'string' && label ? label : CHANNEL_META.weixin.label,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    // iLink 对机器人回复条数有限：抑制「我先看看」这类中间叙述，只在最终结果/提示时发消息。
    // 引擎当前尚未消费该字段（M2 契约未定义），保留为明确的平台能力声明供后续里程碑读取。
    skipInterimText: true,
    start,
    stop,
    status () {
      if (state === 'running') {
        if (lastError) return `轮询异常：${lastError}`
        return '已连接（长轮询收消息中）'
      }
      if (state === 'starting') return '正在连接'
      if (state === 'error') return `错误：${lastError || '连接失败'}`
      if (state === 'stopped') return '已停止'
      return '未启动'
    },
    setMessageHandler (next) {
      handler = typeof next === 'function' ? next : undefined
    },
    send,
    sendFile,
    sendAction,
    // 契约没有 stopAction / addStatusReaction / sendChoices：
    // iLink 不做按钮与状态表情；缺能力由 engine 自动降级（例如需要选择时退文字序号）。
    typingIntervalMs: 5000,
    canDeliverDeferred () {
      return state === 'running'
    },
    /**
     * 渠道本地白名单三态（engine 的 decidePrivateAccess 优先读这里）：
     * - 配置了 allowedUserId（= 扫码者本人）→ 只有他能驱动 agent（true/false）；
     * - 没配 → undefined，交回 engine 的 accounts 白名单 + privateAccess 规则。
     * iLink 的用户 id 就是私聊会话键，所以白名单天然按「用户 id」索引。
     */
    authorizes (userId) {
      if (!allowedUserId) return undefined
      return allowedUserId === String(userId ?? '')
    },
    probe,
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
