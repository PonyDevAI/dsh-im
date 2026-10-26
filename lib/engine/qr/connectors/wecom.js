// dsh-im · 企业微信扫码 connector
//
// 协议：智能机器人快捷绑定（纯出站 HTTP）
//   1. GET https://work.weixin.qq.com/ai/qc/generate?source=…&plat=…  → data.scode + data.auth_url
//   2. GET https://work.weixin.qq.com/ai/qc/query_result?scode=…       → data.status
// 成功回 botId / secret。二维码有效期固定 5 分钟，轮询 3 秒。
//
// 安全约束：auth_url 只接受 https://work.weixin.qq.com 且无自定义端口；
// 失败只抛静态原因码，不回平台正文。
const GENERATE_URL = 'https://work.weixin.qq.com/ai/qc/generate'
const POLL_URL = 'https://work.weixin.qq.com/ai/qc/query_result'
const SOURCE = 'dsh-im'
const QR_TTL_MS = 5 * 60_000
const POLL_INTERVAL_MS = 3_000
const REQUEST_TIMEOUT_MS = 10_000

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

function defaultPlat () {
  if (process.platform === 'win32') return 2
  if (process.platform === 'linux') return 3
  return 1
}

function safeVerificationUrl (value) {
  const raw = cleanString(value)
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    const secure = url.protocol === 'https:' && url.hostname === 'work.weixin.qq.com' && (!url.port || url.port === '443')
    return secure ? url.href : undefined
  } catch {
    return undefined
  }
}

async function getJson (fetchImpl, url, signal) {
  if (typeof fetchImpl !== 'function') throw reason('unsupported', '当前运行环境没有 fetch')
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: withTimeout(signal),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw reason('network', '企业微信二维码请求失败')
  }
  if (!response || typeof response.json !== 'function') throw reason('failed', '企业微信响应不可读')
  if (!response.ok) throw reason('failed', '企业微信返回错误状态')
  try {
    return asRecord(await response.json())
  } catch {
    throw reason('failed', '企业微信响应不是 JSON')
  }
}

/** generate 响应 → scode + 校验过的 auth_url。 */
export function parseWecomGenerate (body, now = Date.now()) {
  const data = asRecord(asRecord(body).data)
  const scode = cleanString(data.scode)
  const verificationUrl = safeVerificationUrl(data.auth_url)
  if (!scode || !verificationUrl) throw reason('failed', '企业微信二维码服务返回数据不完整')
  return { scode, verificationUrl, expiresAt: now + QR_TTL_MS }
}

/** query_result 响应 → 统一 QrPoll。 */
export function parseWecomPoll (body) {
  const data = asRecord(asRecord(body).data)
  const status = cleanString(data.status)?.toLowerCase()
  if (status === 'success') {
    const bot = asRecord(data.bot_info)
    const botId = cleanString(bot.botid) ?? cleanString(bot.botId)
    const secret = cleanString(bot.secret)
    if (!botId || !secret) throw reason('failed', '企业微信扫码结果缺少 Bot 凭据')
    return { status: 'success', credentials: { botId, secret } }
  }
  if (status === 'expired' || status === 'timeout') return { status: 'expired' }
  if (status === 'fail' || status === 'failed' || status === 'error') return { status: 'failed' }
  return { status: 'pending' }
}

/**
 * @param {{ platform?: string, settings?: object, fetchImpl?: Function, log?: Function }} options
 */
export function createConnector ({ settings = {}, fetchImpl = globalThis.fetch } = {}) {
  let scode = ''
  let cancelled = false
  const source = cleanString(settings.source) ?? SOURCE

  return {
    async start (signal) {
      cancelled = false
      const url = new URL(GENERATE_URL)
      url.searchParams.set('source', source)
      url.searchParams.set('plat', String(defaultPlat()))
      const begun = parseWecomGenerate(await getJson(fetchImpl, url, signal))
      scode = begun.scode
      return {
        qrPayload: begun.verificationUrl,
        expiresAt: begun.expiresAt,
        pollIntervalMs: POLL_INTERVAL_MS,
        meta: { scode: begun.scode },
      }
    },

    async poll (signal) {
      if (cancelled || !scode) return { status: 'failed' }
      const url = new URL(POLL_URL)
      url.searchParams.set('scode', scode)
      return parseWecomPoll(await getJson(fetchImpl, url, signal))
    },

    cancel () {
      cancelled = true
      scode = ''
    },
  }
}
