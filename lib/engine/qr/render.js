// dsh-im · 二维码本地渲染
//
// 策略：**已安装 qrcode 时优先生用它**（历史高质量路径，行为不变）；缺失或运行失败时
// 自动回落到内置零依赖编码器（qr-encode.js），保证 `link:` 安装 / 精简安装也能出图。
// - 只用本机渲染，禁止调用任何外部二维码服务：二维码内容 = 设备码 / 一次性登录链接，出网即泄露；
// - 懒加载可选依赖：没装不影响插件其他功能，只在扫码时多走一条内置编码路径；
// - 错误文案是静态的，可直接展示给用户，不会带出二维码内容或平台正文。
import { renderQrPngDataUrl, QR_DEFAULT_WIDTH, QR_QUIET_ZONE } from './qr-encode.js'

/** qrcode 渲染参数（margin 单位是模块，4 = 标准 quiet zone）。 */
export const QR_RENDER_OPTIONS = Object.freeze({ width: QR_DEFAULT_WIDTH, margin: QR_QUIET_ZONE, errorCorrectionLevel: 'M' })

/**
 * 兼容导出：历史上缺可选依赖时会抛这句文案。
 * 现在内置编码器兜底，**不再因缺包失败**；保留常量供调用方/测试做文案比对。
 */
export const MISSING_QR_DEPENDENCY = '请安装可选依赖 qrcode（npm i qrcode）后重试扫码绑定'

/** 渲染结果是 PNG/JPEG 等内联图，还是需要再渲染的字符串。 */
export function isRasterQr (value) {
  return typeof value === 'string' && /^data:image\//i.test(value.trim())
}

/** 优先用可选依赖 qrcode；不可用/失败返回 undefined（由内置编码器接管）。 */
async function tryPreferredRenderer (text, options) {
  try {
    const library = await import('qrcode')
    const toDataURL = library?.toDataURL ?? library?.default?.toDataURL
    if (typeof toDataURL !== 'function') return undefined
    const dataUrl = await toDataURL(text, { ...QR_RENDER_OPTIONS, ...options })
    return isRasterQr(dataUrl) ? dataUrl : undefined
  } catch {
    // 缺包 / 库内部错误都静默回落；不把模块解析错误（含本机路径）抛给调用方。
    return undefined
  }
}

/**
 * 把扫码内容渲染成 PNG data URL。
 * @param {string} payload 二维码内容（设备码链接等），只在内存与本模块之间流转
 * @param {object} [options] 渲染参数（width / margin / quietZone，未知键透传给 qrcode）
 * @returns {Promise<string>} `data:image/png;base64,...`
 */
export async function renderQrDataUrl (payload, options = {}) {
  const text = typeof payload === 'string' ? payload.trim() : ''
  if (!text) throw new Error('二维码内容为空，未生成二维码')

  const preferred = await tryPreferredRenderer(text, options)
  if (preferred) return preferred

  // 内置编码器：零依赖 PNG；width / quietZone 语义与 QR_RENDER_OPTIONS 对齐。
  return renderQrPngDataUrl(text, {
    width: Number(options.width) || QR_RENDER_OPTIONS.width,
    quietZone: Number(options.quietZone ?? options.margin) || QR_QUIET_ZONE,
  })
}

/** 与 {@link renderQrDataUrl} 同形的默认渲染器，便于注入/替换。 */
export const defaultRender = renderQrDataUrl
