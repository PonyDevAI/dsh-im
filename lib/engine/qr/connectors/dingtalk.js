// dsh-im · 钉钉扫码 connector
//
// 协议：应用注册（纯出站 HTTP）
//   1. POST https://oapi.dingtalk.com/app/registration/init   { source: 'DING_DWS_CLAW' } → nonce
//   2. POST https://oapi.dingtalk.com/app/registration/begin  { nonce } → device_code + verification_uri_complete
//   3. POST https://oapi.dingtalk.com/app/registration/poll   { device_code } → status SUCCESS/EXPIRED/FAIL
// 成功回 clientId / clientSecret。
//
// 安全约束：所有请求带超时 + AbortSignal；失败只抛静态原因码，不回平台正文（fail_reason 也不外传）。
const BASE_URL = 'https://oapi.dingtalk.com'
const SOURCE = 'DING_DWS_CLAW'
const REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_EXPIRES_SECONDS = 7200
const DEFAULT_INTERVAL_SECONDS = 5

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

function withTimeout (signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  if (!signal) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

async function post (fetchImpl, path, payload, signal) {
  if (typeof fetchImpl !== 'function') throw reason('unsupported', '当前运行环境没有 fetch')
  let response
  try {
    response = await fetchImpl(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: withTimeout(signal),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw reason('network', '钉钉注册请求失败')
  }
  if (!response || typeof response.json !== 'function') throw reason('failed', '钉钉注册响应不可读')
  if (!response.ok) throw reason('failed', '钉钉注册返回错误状态')
  try {
    return asRecord(await response.json())
  } catch {
    throw reason('failed', '钉钉注册响应不是 JSON')
  }
}

function errcodeOf (record) {
  const value = Number(record.errcode ?? 0)
  return Number.isFinite(value) ? value : 0
}

/** init 响应 → nonce。 */
export function parseDingtalkInit (body) {
  const record = asRecord(body)
  if (errcodeOf(record) !== 0) throw reason('failed', '钉钉注册初始化被拒绝')
  const nonce = cleanString(record.nonce)
  if (!nonce) throw reason('failed', '钉钉注册初始化没有返回 nonce')
  return nonce
}

/** begin 响应 → 设备码与有效期。 */
export function parseDingtalkBegin (body, now = Date.now()) {
  const record = asRecord(body)
  if (errcodeOf(record) !== 0) throw reason('failed', '钉钉注册开始被拒绝')
  const deviceCode = cleanString(record.device_code)
  const verificationUrl = cleanString(record.verification_uri_complete)
  if (!deviceCode || !verificationUrl) throw reason('failed', '钉钉注册没有返回完整二维码')
  const expiresInSeconds = Number(record.expires_in)
  const interval = Number(record.interval)
  return {
    deviceCode,
    verificationUrl,
    expiresAt: now + (Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : DEFAULT_EXPIRES_SECONDS) * 1000,
    pollIntervalMs: (Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_INTERVAL_SECONDS) * 1000,
  }
}

/** poll 响应 → 统一 QrPoll。 */
export function parseDingtalkPoll (body) {
  const record = asRecord(body)
  if (errcodeOf(record) !== 0) throw reason('failed', '钉钉扫码查询被拒绝')
  const status = cleanString(record.status)?.toUpperCase()
  if (status === 'SUCCESS') {
    const clientId = cleanString(record.client_id)
    const clientSecret = cleanString(record.client_secret)
    if (!clientId || !clientSecret) throw reason('failed', '钉钉扫码结果缺少 Client 凭据')
    return { status: 'success', credentials: { clientId, clientSecret } }
  }
  if (status === 'EXPIRED') return { status: 'expired' }
  if (status === 'FAIL') return { status: 'failed' }
  return { status: 'pending' }
}

/**
 * @param {{ platform?: string, settings?: object, fetchImpl?: Function, log?: Function }} options
 */
export function createConnector ({ fetchImpl = globalThis.fetch } = {}) {
  let deviceCode = ''
  let cancelled = false

  return {
    async start (signal) {
      cancelled = false
      const nonce = parseDingtalkInit(await post(fetchImpl, '/app/registration/init', { source: SOURCE }, signal))
      const begun = parseDingtalkBegin(await post(fetchImpl, '/app/registration/begin', { nonce }, signal))
      deviceCode = begun.deviceCode
      return {
        qrPayload: begun.verificationUrl,
        expiresAt: begun.expiresAt,
        pollIntervalMs: begun.pollIntervalMs,
        meta: { deviceCode: begun.deviceCode },
      }
    },

    async poll (signal) {
      if (cancelled || !deviceCode) return { status: 'failed' }
      return parseDingtalkPoll(await post(fetchImpl, '/app/registration/poll', { device_code: deviceCode }, signal))
    },

    cancel () {
      cancelled = true
      deviceCode = ''
    },
  }
}
