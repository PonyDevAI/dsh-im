// dsh-im · 飞书 / Lark 扫码 connector
//
// 协议：设备码注册（纯出站 HTTP，不需要公网回调）
//   1. POST {base}/oauth/v1/app/registration  action=init
//   2. POST 同上                              action=begin  archetype=PersonalAgent
//   3. POST 同上                              action=poll   device_code=<设备码>
// 成功回 appId / appSecret；扫码人 open_id 作为 ownerOpenId 交给 Host 加白名单。
//
// 安全约束（与 docs/qr-onboarding.md §2 一致）：
// - 所有请求带超时 + 调用方 AbortSignal；
// - 失败只抛静态原因码 network / expired / unsupported / failed，绝不回平台正文；
// - 设备码只放在 connector 闭包里，不写日志、不进视图。
const FEISHU_ACCOUNTS = 'https://accounts.feishu.cn'
const LARK_ACCOUNTS = 'https://accounts.larksuite.com'
const REGISTRATION_PATH = '/oauth/v1/app/registration'
const REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_EXPIRES_SECONDS = 300
const DEFAULT_INTERVAL_SECONDS = 5
const SLOW_DOWN_INTERVAL_MS = 10_000

export { FEISHU_ACCOUNTS, LARK_ACCOUNTS }

/** 平台 → 账号域。lark 用国际站，其余走飞书。 */
export function accountsBase (platform) {
  return platform === 'lark' ? LARK_ACCOUNTS : FEISHU_ACCOUNTS
}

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

async function callRegistration (fetchImpl, base, action, params, signal) {
  if (typeof fetchImpl !== 'function') throw reason('unsupported', '当前运行环境没有 fetch')
  const form = new URLSearchParams({ action, ...params })
  let response
  try {
    response = await fetchImpl(`${base}${REGISTRATION_PATH}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'error',
      signal: withTimeout(signal),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw reason('network', '飞书注册请求失败')
  }
  if (!response || typeof response.json !== 'function') throw reason('failed', '飞书注册响应不可读')
  if (!response.ok) throw reason('failed', '飞书注册返回错误状态')
  try {
    return asRecord(await response.json())
  } catch {
    throw reason('failed', '飞书注册响应不是 JSON')
  }
}

/** 解析 begin 响应；字段缺失时抛 failed（不回平台正文）。 */
export function parseFeishuBegin (body, now = Date.now()) {
  const record = asRecord(body)
  if (cleanString(record.error)) throw reason('failed', '飞书注册开始被拒绝')
  const deviceCode = cleanString(record.device_code)
  const qrUrl = cleanString(record.verification_uri_complete)
  if (!deviceCode || !qrUrl) throw reason('failed', '飞书注册没有返回完整二维码')
  const expiresIn = Number(record.expire_in ?? record.expires_in)
  const interval = Number(record.interval)
  return {
    deviceCode,
    qrUrl,
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_SECONDS) * 1000,
    pollIntervalMs: (Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_INTERVAL_SECONDS) * 1000,
  }
}

/** 解析 poll 响应；成功时凭据只含 appId/appSecret，ownerOpenId 单独返回。 */
export function parseFeishuPoll (body) {
  const record = asRecord(body)
  const userInfo = asRecord(record.user_info)
  const brand = cleanString(userInfo.tenant_brand)
  // 租户品牌影响后续轮询该走哪个账号域（飞书票号可能扫出 Lark 租户）。
  const meta = brand ? { tenantBrand: brand.toLowerCase() } : {}
  const appId = cleanString(record.client_id)
  const appSecret = cleanString(record.client_secret)
  if (appId && appSecret) {
    const ownerOpenId = cleanString(userInfo.open_id)
    return {
      status: 'success',
      credentials: { appId, appSecret },
      ...(ownerOpenId ? { ownerOpenId } : {}),
      meta,
    }
  }
  const error = cleanString(record.error)
  if (!error) return { status: 'pending', meta }
  if (error === 'authorization_pending') return { status: 'pending', meta }
  if (error === 'slow_down') return { status: 'pending', pollIntervalMs: SLOW_DOWN_INTERVAL_MS, meta }
  if (error === 'expired_token') return { status: 'expired', meta }
  return { status: 'failed', meta }
}

/**
 * @param {{ platform?: string, settings?: object, fetchImpl?: Function, log?: Function }} options
 */
export function createConnector ({ platform = 'feishu', fetchImpl = globalThis.fetch } = {}) {
  let base = accountsBase(platform)
  let deviceCode = ''
  let cancelled = false

  return {
    async start (signal) {
      cancelled = false
      await callRegistration(fetchImpl, base, 'init', {}, signal)
      const begun = parseFeishuBegin(await callRegistration(fetchImpl, base, 'begin', {
        archetype: 'PersonalAgent',
        auth_method: 'client_secret',
        request_user_info: 'open_id',
      }, signal))
      deviceCode = begun.deviceCode
      return {
        qrPayload: begun.qrUrl,
        expiresAt: begun.expiresAt,
        pollIntervalMs: begun.pollIntervalMs,
        meta: { deviceCode: begun.deviceCode },
      }
    },

    async poll (signal) {
      if (cancelled || !deviceCode) return { status: 'failed' }
      const polled = parseFeishuPoll(await callRegistration(fetchImpl, base, 'poll', { device_code: deviceCode }, signal))
      // 用飞书票号注册、但扫码人是 Lark 租户时，后续轮询切到国际站（与参考实现一致）。
      if (polled.meta?.tenantBrand === 'lark' && base !== LARK_ACCOUNTS) base = LARK_ACCOUNTS
      const { meta: _meta, ...rest } = polled
      return rest
    },

    cancel () {
      cancelled = true
      deviceCode = ''
    },
  }
}
