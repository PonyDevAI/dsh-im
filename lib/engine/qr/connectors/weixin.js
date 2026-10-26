// dsh-im · 微信 iLink 扫码 connector
//
// 协议：iLink 扫码登录（纯出站 HTTP）
//   1. POST https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3 → qrcode + qrcode_img_content
//   2. POST https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=<id>
//         status: waiting / scaned / confirmed / expired
// 成功回 botToken / bound / allowedUserId / baseUrl；扫码人 ilink_user_id 同时作为 ownerOpenId。
//
// 安全约束：设备码与 UIN 头只在闭包内；失败只抛静态原因码，不回平台正文。
const BASE_URL = 'https://ilinkai.weixin.qq.com'
const QR_TTL_MS = 5 * 60_000
const POLL_INTERVAL_MS = 2_000
const REQUEST_TIMEOUT_MS = 10_000
// get_qrcode_status 是长轮询（参考实现用 40s），超时只是「还没有结果」；
// 其余请求（取二维码）仍用 10s 上限。
const STATUS_TIMEOUT_MS = 40_000

function reason (code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function cleanString (value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function asRecord (value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function pickString (record, ...keys) {
  for (const key of keys) {
    const value = cleanString(record[key])
    if (value) return value
  }
  return undefined
}

function withTimeout (signal, timeoutMs = REQUEST_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

/** iLink 设备指纹头：随机 UIN 的 base64，仅用于协议一致性，不含任何身份信息。 */
function uinHeader () {
  const random = Math.floor(Math.random() * 0xffffffff)
  return Buffer.from(String(random), 'utf8').toString('base64')
}

function headers () {
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'iLink-App-ClientVersion': '1',
    'X-WECHAT-UIN': uinHeader(),
  }
}

async function postJson (fetchImpl, path, requestHeaders, signal, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function') throw reason('unsupported', '当前运行环境没有 fetch')
  let response
  try {
    response = await fetchImpl(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: requestHeaders,
      body: '{}',
      redirect: 'error',
      signal: withTimeout(signal, timeoutMs),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw reason('network', '微信扫码请求失败')
  }
  if (!response || typeof response.json !== 'function') throw reason('failed', '微信扫码响应不可读')
  if (!response.ok) throw reason('failed', '微信扫码返回错误状态')
  let data
  try {
    data = asRecord(await response.json())
  } catch {
    throw reason('failed', '微信扫码响应不是 JSON')
  }
  const ret = Number(data.ret ?? 0)
  const errcode = Number(data.errcode ?? 0)
  // 状态接口用 ret=1 表示「还没确认」，不是错误（与参考实现一致）。
  const polling = path.includes('get_qrcode_status')
  if (polling && ret === 1 && errcode === 0) return data
  if (!Number.isFinite(ret) || !Number.isFinite(errcode) || ret !== 0 || errcode !== 0) {
    throw reason('failed', '微信扫码请求被拒绝')
  }
  return data
}

/** get_bot_qrcode 响应 → 设备码 + 待渲染内容。 */
export function parseWeixinQr (body) {
  const record = asRecord(body)
  const qrcodeId = pickString(record, 'qrcode', 'qrcode_id')
  const payload = pickString(record, 'qrcode_img_content', 'qrcode_url', 'url')
  if (!qrcodeId || !payload) throw reason('failed', '微信二维码字段缺失')
  return { qrcodeId, payload }
}

/** get_qrcode_status 响应 → 统一 QrPoll。 */
export function parseWeixinStatus (body) {
  const record = asRecord(body)
  const status = String(record.status ?? '')
  if (status === 'confirmed') {
    const botToken = pickString(record, 'bot_token')
    if (!botToken) throw reason('failed', '微信确认登录但缺少 token')
    const allowedUserId = pickString(record, 'ilink_user_id')
    const baseUrl = pickString(record, 'baseurl', 'base_url')
    const credentials = { botToken, bound: '1' }
    if (allowedUserId) credentials.allowedUserId = allowedUserId
    if (baseUrl) credentials.baseUrl = baseUrl
    return {
      status: 'success',
      credentials,
      ...(allowedUserId ? { ownerOpenId: allowedUserId } : {}),
    }
  }
  if (status === 'expired') return { status: 'expired' }
  if (status === 'scaned' || status === 'scanned') return { status: 'scanned' }
  return { status: 'pending' }
}

/**
 * @param {{ platform?: string, settings?: object, fetchImpl?: Function, log?: Function }} options
 */
export function createConnector ({ fetchImpl = globalThis.fetch } = {}) {
  let qrcodeId = ''
  let cancelled = false

  return {
    async start (signal) {
      cancelled = false
      const begun = parseWeixinQr(await postJson(fetchImpl, '/ilink/bot/get_bot_qrcode?bot_type=3', headers(), signal))
      qrcodeId = begun.qrcodeId
      return {
        // qrcode_img_content 可能是内联 data URL，也可能是一段需要本地渲染的内容；由 Host 判定。
        qrPayload: begun.payload,
        expiresAt: Date.now() + QR_TTL_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
        meta: { qrcodeId: begun.qrcodeId },
      }
    },

    async poll (signal) {
      if (cancelled || !qrcodeId) return { status: 'failed' }
      return parseWeixinStatus(await postJson(
        fetchImpl,
        `/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcodeId)}`,
        headers(),
        signal,
        STATUS_TIMEOUT_MS,
      ))
    },

    cancel () {
      cancelled = true
      qrcodeId = ''
    },
  }
}
