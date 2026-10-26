// dsh-im · 二维码本地渲染
//
// 只用可选依赖 qrcode 在本机把扫码内容画成 PNG data URL：
// - 禁止调用任何外部二维码服务：二维码内容 = 设备码 / 一次性登录链接，出网即泄露；
// - 懒加载：没装可选依赖不影响插件其他功能，只在真正扫码时抛清晰错误；
// - 错误文案是静态的，可直接展示给用户，不会带出二维码内容或平台正文。
export const QR_RENDER_OPTIONS = Object.freeze({ width: 240, margin: 1, errorCorrectionLevel: 'M' })

/** 缺可选依赖时的固定文案（UI 可直接展示；不含任何扫码内容）。 */
export const MISSING_QR_DEPENDENCY = '请安装可选依赖 qrcode（npm i qrcode）后重试扫码绑定'

/** 渲染结果是 PNG/JPEG 等内联图，还是需要再渲染的字符串。 */
export function isRasterQr (value) {
  return typeof value === 'string' && /^data:image\//i.test(value.trim())
}

/**
 * 把扫码内容渲染成 data URL。
 * @param {string} payload 二维码内容（设备码链接等），只在内存与本模块之间流转
 * @param {object} [options] 覆盖 {@link QR_RENDER_OPTIONS}
 * @returns {Promise<string>} `data:image/png;base64,...`
 */
export async function renderQrDataUrl (payload, options = {}) {
  const text = typeof payload === 'string' ? payload.trim() : ''
  if (!text) throw new Error('二维码内容为空，未生成二维码')

  let library
  try {
    library = await import('qrcode')
  } catch {
    // 不把模块解析错误的原始信息（含本机路径）抛给调用方。
    throw new Error(MISSING_QR_DEPENDENCY)
  }
  const toDataURL = library?.toDataURL ?? library?.default?.toDataURL
  if (typeof toDataURL !== 'function') throw new Error(MISSING_QR_DEPENDENCY)

  const dataUrl = await toDataURL(text, { ...QR_RENDER_OPTIONS, ...options })
  if (typeof dataUrl !== 'string' || !isRasterQr(dataUrl)) throw new Error('二维码渲染结果无效')
  return dataUrl
}

/** 与 {@link renderQrDataUrl} 同形的默认渲染器，便于注入/替换。 */
export const defaultRender = renderQrDataUrl
