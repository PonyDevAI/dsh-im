// dsh-im · 钉钉渠道适配器（M3 + M4 出站文件）
//
// 职责边界：只做「连接钉钉 Stream + 收发消息」——DWClient 长连接、入站归一化、图片 / 文件
// 下载、sessionWebhook 回复、主动发送兜底、互动卡片按钮、状态表情、出站文件、只读诊断。
// 准入、会话、队列、投递、审批全在 engine；这里不做业务判断。
//
// 安全约定：clientSecret / accessToken / sessionWebhook 都只存在于内存。
// - 所有进入日志、错误 message、status 的文本都先过 redact()；
// - sessionWebhook 是带签名的临时 URL，绝不写进 ImMessage.context、日志或错误；
// - access token 缓存带过期时间（expireIn - 120s），停止时清空。
//
// 协议依据（只读参考实现 @michengai/dsh-im-connect/src/channels/dingtalk.ts / dingtalk-card.ts）：
// - 长连接：sdk.DWClient({ clientId, clientSecret, autoReconnect: true }) →
//   registerCallbackListener(TOPIC_ROBOT / TOPIC_CARD, cb) → connect()
// - 回调 ACK：client.socketCallBackResponse(headers.messageId, {})
// - 回复：入站事件里的 sessionWebhook（JSON: { msgtype, text|markdown }）
// - 主动发送兜底：POST /v1.0/robot/oToMessages/batchSend（私聊）/
//   /v1.0/robot/groupMessages/send（群聊），header x-acs-dingtalk-access-token
// - 资源下载：POST /v1.0/robot/messageFiles/download { robotCode, downloadCode } → downloadUrl
// - 卡片：POST /v1.0/card/instances + /v1.0/card/instances/deliver，回调走 TOPIC_CARD
// - 出站文件：临时文件（0600）→ POST https://oapi.dingtalk.com/media/upload?type=file（multipart）
//   → media_id → 主动发送 msgKey=sampleFile（sessionWebhook 只支持 text/markdown，没有文件能力）
import { randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

const API = 'https://api.dingtalk.com'

// 普通 API 调用超时。钉钉正常 <1s；超时属于「送达未知」，绝不自动重发。
const API_TIMEOUT_MS = 30_000
// 资源下载超时（20MB 文件在移动网络下可能较慢）。
const DOWNLOAD_TIMEOUT_MS = 60_000
// 文件上传超时（20MB 文件 + 移动网络）。
const UPLOAD_TIMEOUT_MS = 120_000
// 旧版 openapi 域名（media/upload 仍走这里）。
const LEGACY_API = 'https://oapi.dingtalk.com'
// 诊断是设置页的交互操作，10s 内必须给结论。
const PROBE_TIMEOUT_MS = 10_000
// 错误摘要 / 日志截断：避免把平台长正文写进状态和日志。
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500
// 互动卡片模板（官方 Python SDK 的「请求型按钮」模板，字段契约见 im-connect 实测）。
const CHOICE_TEMPLATE_ID = '382e4302-551d-4880-bf29-a30acfab2e71.schema'
// 卡片按钮上限：模板按钮过多会挤成一列，engine 侧也最多 10 个。
const MAX_CHOICE_BUTTONS = 6
const MAX_BUTTON_LABEL = 30
// 卡片消息正文上限（钉钉卡片静态内容约 3000 字），超出截断而不是整条失败。
const MAX_CARD_TEXT = 3000
// 卡片回调有效期：卡片发出后 15 分钟内可点。
const CHOICE_TTL_MS = 15 * 60_000
// 钉钉自定义机器人限流：130101（send too fast）/ 410100，及 OpenAPI 侧 429。
const THROTTLE_CODES = new Set([130101, 410100])
const HINT_IMAGE_FAILED = '图片读取失败或格式不支持，请重新发送图片或改用文字。'
const HINT_TOO_MANY_IMAGES = `单条消息最多接收 ${MAX_INPUT_IMAGES} 张图片，多余的图片已忽略。`
const HINT_FILE_FAILED = '文件读取失败，请重新发送文件或改用文字描述。'
const HINT_FILE_TOO_LARGE = `文件超过 ${MAX_INPUT_FILES_BYTES / 1024 / 1024} MB 上限，未接收；请压缩后重发或改用文字描述。`

/** 平台元数据（registry 是唯一事实源；缺字段时给安全兜底）。 */
function channelMeta () {
  const meta = CHANNEL_META?.dingtalk
  return {
    label: typeof meta?.label === 'string' && meta.label ? meta.label : '钉钉',
    maxMessageLength: Number.isFinite(meta?.maxMessageLength) && meta.maxMessageLength > 0 ? meta.maxMessageLength : 4000,
  }
}

/** 只保留文件名本身（防路径穿越 / 控制字符），空或 '.'/'..' 视为无文件名。 */
function sanitizeFileName (value) {
  if (typeof value !== 'string') return ''
  const base = value.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120)
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return cleaned
}

/** 入站事件 data 是 JSON 字符串；解析失败返回 undefined（回调直接按坏包忽略）。 */
function parseJson (raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Markdown 标题：钉钉要求 title，取正文首行并截断，空正文给占位。 */
function markdownTitle (text) {
  const first = String(text ?? '').split('\n')[0].trim()
  return (first || 'DSH').slice(0, 20)
}

/** 纯文本降级：正文 + 编号选项（engine 的序号答复可直接用）。 */
function numberedChoices (text, choices) {
  const lines = [String(text ?? ''), '']
  choices.forEach((choice, index) => lines.push(`${index + 1}. ${String(choice.label).slice(0, MAX_BUTTON_LABEL)}`))
  lines.push('', '回复序号选择。')
  return lines.join('\n')
}

/** 下载地址安全校验：只接受公网 HTTPS、无 userinfo / 端口 / IP 字面量。 */
function safeDownloadUrl (raw) {
  let url
  try {
    url = new URL(String(raw ?? ''))
  } catch {
    throw new Error('下载地址无效')
  }
  if (url.protocol !== 'https:') throw new Error('下载地址不是 HTTPS')
  if (url.username || url.password) throw new Error('下载地址包含凭据')
  if (url.port && url.port !== '443') throw new Error('下载地址端口不允许')
  const host = url.hostname.toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.')) {
    throw new Error('下载地址主机不允许')
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) throw new Error('下载地址不能是 IP')
  return url
}

/** 拼接 Uint8Array 分片。 */
function concatBytes (chunks, size) {
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** 给异步步骤套一个可取消外壳：signal abort 后立刻放弃等待（不取消底层 HTTP）。 */
function withAbort (promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new Error('钉钉 sendFile 已取消'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(new Error('钉钉 sendFile 已取消'))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => { cleanup(); resolve(value) },
      (error) => { cleanup(); reject(error) },
    )
  })
}

/**
 * 创建钉钉渠道适配器。
 * @param {{ accountId?: string, label?: string, config?: { clientId?: string, clientSecret?: string },
 *   cursorDir?: string, log?: (line: string) => void, sdk?: object, fetchImpl?: typeof fetch }} options
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createDingtalkChannel (options = {}) {
  const { accountId, label, config, cursorDir: _cursorDir, log, sdk: injectedSdk, fetchImpl, tmpDir: tmpBaseDir } = options || {}
  const clientId = typeof config?.clientId === 'string' ? config.clientId.trim() : ''
  const clientSecret = typeof config?.clientSecret === 'string' ? config.clientSecret.trim() : ''
  if (!clientId) throw new Error('钉钉渠道缺少 config.clientId（Client ID），无法创建适配器')
  if (!clientSecret) throw new Error('钉钉渠道缺少 config.clientSecret（Client Secret），无法创建适配器')
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('当前运行环境没有 fetch，钉钉渠道不可用')
  const meta = channelMeta()
  const notify = typeof log === 'function' ? log : () => {}

  // —— 状态 ——
  let state = 'idle' // idle | starting | running | stopped | error
  let lifecycle = null // { stopped: boolean, controller: AbortController, signal: AbortSignal }
  let startTask = null
  let handler
  let sdkModule = injectedSdk && typeof injectedSdk === 'object' ? injectedSdk : null
  let sdkPromise = null
  let client = null
  let lastError = ''
  let accessToken = ''
  let accessTokenExpiresAt = 0
  const webhooks = new Map() // chatId -> { url, expiresAt, updatedAt }
  const targets = new Map() // chatId -> { type:'user', userId } | { type:'group', conversationId }
  const kinds = new Map() // chatId -> 'dm' | 'group'
  const choiceCards = new Map() // outTrackId -> { chatId, userId, kind, conversationId, tokens:Set, expires }
  const queues = new Map() // chatId -> Promise（同会话串行）

  // —— 脱敏 / 日志 ——

  /** 抹掉 clientSecret、内存里的 accessToken 以及 URL 里的 token 类参数。 */
  function redact (text) {
    let out = typeof text === 'string' ? text : String(text ?? '')
    if (clientSecret) out = out.split(clientSecret).join('***')
    if (accessToken) out = out.split(accessToken).join('***')
    // 防御性兜底：access_token=xxx / ticket=xxx / signature=xxx 之类
    out = out.replace(/([?&](?:access_token|accessToken|ticket|signature|Signature|token)=)[^&\s"'#]+/gi, '$1***')
    return out
  }

  function truncate (text, limit) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim()
    return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
  }

  function describe (error) {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return truncate(redact(message || error?.name || '未知错误'), MAX_ERROR_LENGTH)
  }

  function safeLog (line) {
    try {
      notify(truncate(redact(String(line ?? '')), MAX_LOG_LENGTH))
    } catch {
      // 宿主 logger 抛错不能影响事件循环
    }
  }

  /** 挂到 Error.cause 之前先脱敏；原文不含凭据时保留原对象，方便宿主调试。 */
  function sanitizeCause (error) {
    if (!(error instanceof Error)) return undefined
    const message = redact(error.message || error.name || '')
    if (message === error.message) return error
    const copy = new Error(message)
    copy.name = error.name
    if (typeof error.code === 'string') copy.code = error.code
    return copy
  }

  /** 记住最近 N 条（Map 保序 + 上限淘汰），避免长跑内存膨胀。 */
  function remember (map, key, value, limit = 1000) {
    map.delete(key)
    map.set(key, value)
    if (map.size > limit) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }

  /** 取仍在有效期内的 sessionWebhook（平台给的过期时间可能缺失/不准，保守留 30s 余量）。 */
  function liveWebhook (chatId) {
    const entry = webhooks.get(chatId)
    if (!entry) return undefined
    if (entry.expiresAt && Date.now() > entry.expiresAt - 30_000) return undefined
    return entry
  }

  // —— SDK 懒加载 ——

  async function loadSdk () {
    if (sdkModule) return sdkModule
    if (!sdkPromise) {
      sdkPromise = import('dingtalk-stream')
        .then((loaded) => loaded)
        .catch((error) => {
          sdkPromise = null
          throw new Error('请安装可选依赖 dingtalk-stream（缺少该依赖时钉钉渠道不可用：npm i dingtalk-stream）', { cause: sanitizeCause(error) })
        })
    }
    const loaded = await sdkPromise
    if (!loaded || typeof loaded.DWClient !== 'function') {
      throw new Error('可选依赖 dingtalk-stream 版本不完整：缺少 DWClient')
    }
    sdkModule = loaded
    return loaded
  }

  // —— HTTP 基础设施 ——

  /**
   * 平台 API / Webhook 调用失败。所有字段本地确定，message 在构造时已脱敏。
   * 不导出：宿主只看 send 抛出的 DeliveryRejected / Error。
   */
  class DingtalkApiError extends Error {
    constructor (label, info = {}) {
      const statusPart = info.status ? ` ${info.status}` : ''
      const codePart = info.code !== undefined ? ` code=${info.code}` : ''
      super(`${label}失败${statusPart}${codePart}`.trim())
      this.name = 'DingtalkApiError'
      this.label = label
      this.status = Number.isFinite(info.status) ? info.status : 0
      this.code = Number.isFinite(info.code) ? info.code : undefined
      this.retryAfterMs = Number.isFinite(info.retryAfterMs) ? info.retryAfterMs : 0
      this.network = Boolean(info.network)
      this.aborted = Boolean(info.aborted)
      this.timeout = Boolean(info.timeout)
      if (info.cause !== undefined) this.cause = info.cause
    }
  }

  /** 统一发一次 JSON HTTP 请求；网络层异常统一转 DingtalkApiError（message 已脱敏）。 */
  async function requestJson (label, url, { method = 'POST', headers = {}, body, timeoutMs = API_TIMEOUT_MS, signal } = {}) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combo = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let response
    try {
      response = await doFetch(url, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: combo,
        // 钉钉下载/回调地址若发生重定向，不能把 access token 带过去
        redirect: 'error',
      })
    } catch (error) {
      const aborted = signal?.aborted === true
      const timedOut = timeoutSignal.aborted
      throw new DingtalkApiError(label, {
        network: true,
        aborted,
        timeout: timedOut,
        cause: sanitizeCause(error),
      })
    }
    let data
    try {
      data = await response.json()
    } catch {
      data = undefined
    }
    return { response, data }
  }

  /** multipart/form-data 上传（不能手写 content-type：fetch 需要自己带 boundary）。 */
  async function requestForm (label, url, { form, timeoutMs = UPLOAD_TIMEOUT_MS, signal } = {}) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combo = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let response
    try {
      response = await doFetch(url, { method: 'POST', body: form, signal: combo, redirect: 'error' })
    } catch (error) {
      const aborted = signal?.aborted === true
      throw new DingtalkApiError(label, {
        network: true,
        aborted,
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
    return { response, data }
  }

  /** 从 HTTP 响应 + JSON body 判定成功/失败（钉钉 webhook 用 errcode，OpenAPI 用 HTTP 状态）。 */
  function inspectResponse (response, data) {
    const status = Number(response?.status) || 0
    const rawErrcode = data?.errcode
    const errcode = rawErrcode === undefined ? undefined : Number(rawErrcode)
    const businessFailed = rawErrcode !== undefined && String(rawErrcode) !== '0'
    const retryAfterHeader = typeof response?.headers?.get === 'function'
      ? response.headers.get('retry-after')
      : response?.headers?.['retry-after']
    const retryAfterSeconds = Number(retryAfterHeader)
    const rawCode = data?.code
    const code = errcode !== undefined ? (Number.isFinite(errcode) ? errcode : undefined) : (Number.isFinite(Number(rawCode)) ? Number(rawCode) : undefined)
    const failed = status >= 400 || businessFailed
    return {
      ok: !failed,
      status,
      code,
      message: typeof data?.errmsg === 'string' ? data.errmsg : (typeof data?.message === 'string' ? data.message : ''),
      retryAfterMs: Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? Math.round(retryAfterSeconds * 1000) : 0,
    }
  }

  function isThrottle (verdict) {
    return verdict.status === 429 || (verdict.code !== undefined && THROTTLE_CODES.has(verdict.code))
  }

  function apiError (label, verdict) {
    return new DingtalkApiError(label, {
      status: verdict.status,
      code: verdict.code,
      retryAfterMs: verdict.retryAfterMs,
    })
  }

  function assertApiOk (label, response, data) {
    const verdict = inspectResponse(response, data)
    if (!verdict.ok) throw apiError(label, verdict)
    return data
  }

  // —— Access token（带过期时间的缓存） ——

  async function getAccessToken (signal) {
    if (accessToken && Date.now() < accessTokenExpiresAt) return accessToken
    let result
    try {
      result = await requestJson('oauth2/accessToken', `${API}/v1.0/oauth2/accessToken`, {
        method: 'POST',
        body: { appKey: clientId, appSecret: clientSecret },
        timeoutMs: API_TIMEOUT_MS,
        signal,
      })
    } catch (error) {
      throw error
    }
    const data = assertApiOk('oauth2/accessToken', result.response, result.data)
    const token = typeof data?.accessToken === 'string' ? data.accessToken : ''
    if (!token) throw new DingtalkApiError('oauth2/accessToken', { status: result.response?.status, code: undefined })
    const expireIn = Number(data?.expireIn)
    const ttlSeconds = Number.isFinite(expireIn) && expireIn > 0 ? expireIn : 7200
    accessToken = token
    accessTokenExpiresAt = Date.now() + Math.max(60, ttlSeconds - 120) * 1000
    return accessToken
  }

  // —— 出站：webhook 回复 / 主动发送 ——

  /** POST 一次 sessionWebhook（msgtype: text | markdown）。 */
  async function postWebhook (entry, payload) {
    const result = await requestJson('sessionWebhook', entry.url, {
      method: 'POST',
      body: payload,
      timeoutMs: API_TIMEOUT_MS,
    })
    assertApiOk('sessionWebhook', result.response, result.data)
  }

  /** 主动发送（无 webhook 兜底）：私聊 oToMessages/batchSend，群聊 groupMessages/send。 */
  async function sendActive (chatId, text, msgKey) {
    const target = targets.get(chatId)
    if (!target) throw new Error('钉钉发送失败：没有可用的会话目标，请先在钉钉里给机器人发一条消息')
    const token = await getAccessToken(lifecycle?.signal)
    const isGroup = target.type === 'group'
    const path = isGroup ? '/v1.0/robot/groupMessages/send' : '/v1.0/robot/oToMessages/batchSend'
    const msgParam = msgKey === 'sampleMarkdown'
      ? { title: markdownTitle(text), text }
      : { content: text }
    const body = {
      robotCode: clientId,
      msgKey,
      msgParam: JSON.stringify(msgParam),
      ...(isGroup ? { openConversationId: target.conversationId } : { userIds: [target.userId] }),
    }
    const result = await requestJson('主动发送', `${API}${path}`, {
      method: 'POST',
      headers: { 'x-acs-dingtalk-access-token': token },
      body,
      timeoutMs: API_TIMEOUT_MS,
      signal: lifecycle?.signal,
    })
    assertApiOk('主动发送', result.response, result.data)
  }

  /** DeliveryRejected（明确拒收，可重试）与普通 Error（送达未知，绝不重发）的分界。 */
  function mapSendError (error) {
    if (error instanceof DeliveryRejected) return error
    if (error instanceof DingtalkApiError) {
      const detail = describe(error)
      const cause = sanitizeCause(error)
      if (error.network) {
        return new Error(truncate(`钉钉发送请求未完成（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
      }
      if (error.status === 429 || (error.code !== undefined && THROTTLE_CODES.has(error.code))) {
        const wait = error.retryAfterMs > 0 ? `，retry_after=${Math.ceil(error.retryAfterMs / 1000)}s` : ''
        return new DeliveryRejected(truncate(`钉钉发送被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs: error.retryAfterMs, ...(cause ? { cause } : {}) })
      }
      if (error.status >= 400 && error.status < 500) {
        return new DeliveryRejected(truncate(`钉钉发送被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
      }
      if (error.status >= 500) {
        // 5xx：平台可能已受理，属于「送达未知」
        return new Error(truncate(`钉钉发送失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
      }
      if (error.code !== undefined) {
        // webhook 的 errcode 拒绝：请求被受理层明确拒绝，可以安全重试
        return new DeliveryRejected(truncate(`钉钉发送被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
      }
      return new Error(truncate(`钉钉发送失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    return new Error(truncate(`钉钉发送失败（送达未知）：${describe(error) || '未知错误'}`, MAX_ERROR_LENGTH), sanitizeCause(error))
  }

  /** 平台明确拒收时为 true（用于 markdown → 纯文本、卡片 → 编号的降级判断）。 */
  function isExplicitRejection (error) {
    if (!(error instanceof DingtalkApiError)) return false
    if (error.network) return false
    if (error.status >= 500) return false
    if (error.status === 429 || (error.code !== undefined && THROTTLE_CODES.has(error.code))) return false
    return (error.status >= 400 && error.status < 500) || (error.status < 400 && error.code !== undefined)
  }

  async function send (chatId, text) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('钉钉 send 未发送：chatId 为空')
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload) throw new Error('钉钉 send 未发送：正文为空')
    if (state !== 'running' || !client) throw new Error('钉钉渠道尚未连接，无法发送消息')

    const entry = liveWebhook(target)
    if (entry) {
      // 优先 markdown（钉钉渲染列表/加粗）；被明确拒收时降级纯文本，不丢正文。
      try {
        await postWebhook(entry, { msgtype: 'markdown', markdown: { title: markdownTitle(payload), text: payload } })
        return
      } catch (error) {
        if (!isExplicitRejection(error)) throw mapSendError(error)
        safeLog('[dingtalk] markdown 被拒收，降级纯文本')
        try {
          await postWebhook(entry, { msgtype: 'text', text: { content: payload } })
          return
        } catch (fallbackError) {
          throw mapSendError(fallbackError)
        }
      }
    }

    // 没有可用 webhook：走主动发送 API；markdown 失败同样降级纯文本
    try {
      await sendActive(target, payload, 'sampleMarkdown')
    } catch (error) {
      if (!isExplicitRejection(error)) throw mapSendError(error)
      safeLog('[dingtalk] 主动 markdown 被拒收，降级纯文本')
      try {
        await sendActive(target, payload, 'sampleText')
      } catch (fallbackError) {
        throw mapSendError(fallbackError)
      }
    }
  }

  // —— 互动卡片（按钮） ——

  function cardDeliverBody (outTrackId, target) {
    if (target.type === 'group') {
      return {
        outTrackId,
        userIdType: 1,
        openSpaceId: `dtv1.card//IM_GROUP.${target.conversationId}`,
        imGroupOpenDeliverModel: { robotCode: clientId },
      }
    }
    return {
      outTrackId,
      userIdType: 1,
      openSpaceId: `dtv1.card//IM_ROBOT.${target.userId}`,
      imRobotOpenDeliverModel: {
        spaceType: 'IM_ROBOT',
        robotCode: clientId,
        extension: { dynamicSummary: 'true' },
      },
    }
  }

  async function cardRequest (path, body, token, method = 'POST') {
    const result = await requestJson(`卡片 ${path}`, `${API}${path}`, {
      method,
      headers: { 'x-acs-dingtalk-access-token': token },
      body,
      timeoutMs: API_TIMEOUT_MS,
      signal: lifecycle?.signal,
    })
    assertApiOk(`卡片 ${path}`, result.response, result.data)
  }

  async function sendChoices (chatId, text, buttons) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('钉钉 sendChoices 未发送：chatId 为空')
    const body = typeof text === 'string' ? text : String(text ?? '')
    const choices = Array.isArray(buttons)
      ? buttons.filter((button) => button && typeof button.label === 'string' && typeof button.token === 'string' && button.token).slice(0, MAX_CHOICE_BUTTONS)
      : []
    if (choices.length === 0) return send(target, body)
    if (state !== 'running' || !client) throw new Error('钉钉渠道尚未连接，无法发送消息')
    const deliverTarget = targets.get(target)
    if (!deliverTarget) {
      // 没有投放目标（用户还没给机器人发过消息）：只能降级文字
      await send(target, numberedChoices(body, choices))
      return
    }
    const outTrackId = `dsh_${randomUUID()}`
    const tokens = new Set(choices.map((choice) => choice.token))
    const kind = kinds.get(target) || (deliverTarget.type === 'group' ? 'group' : 'dm')
    try {
      const token = await getAccessToken(lifecycle?.signal)
      choiceCards.set(outTrackId, {
        chatId: target,
        userId: deliverTarget.type === 'user' ? deliverTarget.userId : '',
        kind,
        conversationId: deliverTarget.type === 'group' ? deliverTarget.conversationId : '',
        tokens,
        expires: Date.now() + CHOICE_TTL_MS,
      })
      const cardData = {
        cardParamMap: {
          flowStatus: '3',
          staticMsgContent: body.slice(0, MAX_CARD_TEXT),
          config: JSON.stringify({ autoLayout: true, enableForward: false }),
          sys_full_json_obj: JSON.stringify({
            order: ['staticMsgContent', 'msgButtons'],
            msgButtons: choices.map((choice) => ({
              text: String(choice.label).slice(0, MAX_BUTTON_LABEL),
              id: choice.token,
              color: 'blue',
              request: true,
            })),
          }),
        },
      }
      await cardRequest('/v1.0/card/instances', {
        outTrackId,
        cardTemplateId: CHOICE_TEMPLATE_ID,
        cardData,
        callbackType: 'STREAM',
        imGroupOpenSpaceModel: { supportForward: false },
        imRobotOpenSpaceModel: { supportForward: false },
      }, token)
      await cardRequest('/v1.0/card/instances/deliver', cardDeliverBody(outTrackId, deliverTarget), token)
    } catch (error) {
      choiceCards.delete(outTrackId)
      const normalized = mapSendError(error)
      // 限流 / 网络：不降级（可能已投放，重复发会造成双份）
      if (!(normalized instanceof DeliveryRejected) || !isExplicitRejection(error)) throw normalized
      safeLog(`[dingtalk] 按钮卡片被拒收，已降级为纯文本：${describe(error)}`)
      await send(target, numberedChoices(body, choices))
    }
  }

  // —— 出站：文件 ——

  /**
   * 上传临时文件换 media_id（旧版 openapi 的 multipart 接口）：
   * `POST https://oapi.dingtalk.com/media/upload?access_token=<token>&type=file`，字段名 media。
   * 不能用 sessionWebhook（它只支持 text/markdown/link/actionCard/feedCard），所以文件走这里。
   */
  async function uploadMediaFile (path, fileName, signal) {
    const token = await getAccessToken(lifecycle?.signal)
    // 直接以文件流构造 Blob，避免把 20MB 文件再读进内存
    const blob = await openAsBlob(path)
    const form = new FormData()
    form.append('media', blob, fileName)
    const url = `${LEGACY_API}/media/upload?access_token=${encodeURIComponent(token)}&type=file`
    const result = await requestForm('media/upload', url, { form, signal })
    const data = assertApiOk('media/upload', result.response, result.data)
    const mediaId = typeof data?.media_id === 'string' ? data.media_id : ''
    if (!mediaId) throw new DingtalkApiError('media/upload', { status: result.response?.status, code: undefined })
    return mediaId
  }

  /** 用主动发送 API 发文件消息（私聊 oToMessages/batchSend，群聊 groupMessages/send）。 */
  async function sendActiveFile (target, mediaId, fileName) {
    const token = await getAccessToken(lifecycle?.signal)
    const isGroup = target.type === 'group'
    const path = isGroup ? '/v1.0/robot/groupMessages/send' : '/v1.0/robot/oToMessages/batchSend'
    const fileType = fileName.includes('.') ? fileName.split('.').at(-1) : ''
    const body = {
      robotCode: clientId,
      msgKey: 'sampleFile',
      msgParam: JSON.stringify({ mediaId, fileName, fileType }),
      ...(isGroup ? { openConversationId: target.conversationId } : { userIds: [target.userId] }),
    }
    const result = await requestJson('发送文件', `${API}${path}`, {
      method: 'POST',
      headers: { 'x-acs-dingtalk-access-token': token },
      body,
      timeoutMs: API_TIMEOUT_MS,
      signal: lifecycle?.signal,
    })
    assertApiOk('发送文件', result.response, result.data)
  }

  /**
   * 出站文件（M4）：data → 临时文件（0600）→ 上传换 media_id → 发 msg_type=file 消息。
   * ≤20MB（超出本地直接拒绝，普通 Error）；临时目录无论成功失败都清理。
   * 错误分类与 send 一致：400/403/429/业务码 → DeliveryRejected；网络/5xx → 普通 Error。
   */
  async function sendFile (chatId, file, signal) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('钉钉 sendFile 未发送：chatId 为空')
    const data = file?.data
    if (!(data instanceof Uint8Array) || data.length === 0) throw new Error('钉钉 sendFile 未发送：文件内容为空')
    if (data.length > MAX_INPUT_FILES_BYTES) {
      throw new Error(`钉钉 sendFile 未发送：文件超过 ${MAX_INPUT_FILES_BYTES / 1024 / 1024} MB 上限`)
    }
    if (state !== 'running' || !client) throw new Error('钉钉渠道尚未连接，无法发送消息')
    if (signal?.aborted) throw new Error('钉钉 sendFile 已取消')
    const deliverTarget = targets.get(target)
    if (!deliverTarget) {
      // 没有会话目标就无法主动发送；sessionWebhook 没有文件能力，只能给出明确错误
      throw new Error('钉钉发送文件失败：没有可用的会话目标，请先在钉钉里给机器人发一条消息')
    }
    const name = sanitizeFileName(file?.name) || 'file.bin'
    let dir = ''
    try {
      dir = await mkdtemp(join(typeof tmpBaseDir === 'string' && tmpBaseDir ? tmpBaseDir : tmpdir(), 'dsh-dingtalk-upload-'))
      // 落盘文件名固定，用户文件名只用于上传/展示，避免奇怪字符进文件系统
      const path = join(dir, 'upload.bin')
      await writeFile(path, data, { mode: 0o600 })
      const mediaId = await withAbort(uploadMediaFile(path, name, signal), signal)
      await withAbort(sendActiveFile(deliverTarget, mediaId, name), signal)
    } catch (error) {
      if (signal?.aborted) throw new Error('钉钉 sendFile 已取消')
      if (error instanceof DeliveryRejected) throw error
      throw mapSendError(error)
    } finally {
      if (dir) {
        try {
          await rm(dir, { recursive: true, force: true })
        } catch (error) {
          safeLog(`[dingtalk] 临时文件清理失败（忽略）：${describe(error)}`)
        }
      }
    }
  }

  // —— 入站：资源下载 ——

  /** 通过 robot/messageFiles/download 换临时下载地址，再取字节（≤maxBytes）。 */
  async function downloadMessageFile (downloadCode, { maxBytes, timeoutMs }) {
    const token = await getAccessToken(lifecycle?.signal)
    const result = await requestJson('messageFiles/download', `${API}/v1.0/robot/messageFiles/download`, {
      method: 'POST',
      headers: { 'x-acs-dingtalk-access-token': token },
      body: { robotCode: clientId, downloadCode },
      timeoutMs: API_TIMEOUT_MS,
      signal: lifecycle?.signal,
    })
    const data = assertApiOk('messageFiles/download', result.response, result.data)
    const rawUrl = typeof data?.downloadUrl === 'string' ? data.downloadUrl : ''
    if (!rawUrl) throw new Error('钉钉没有返回图片下载地址')
    const url = safeDownloadUrl(rawUrl)
    safeLog(`[dingtalk] 资源下载 host=${url.hostname}`) // 只记 host：签名 URL 不进日志
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combo = lifecycle?.signal ? AbortSignal.any([lifecycle.signal, timeoutSignal]) : timeoutSignal
    let response
    try {
      response = await doFetch(url.href, { method: 'GET', signal: combo, redirect: 'error' })
    } catch {
      throw new Error('资源下载网络失败')
    }
    if (!response.ok) throw new Error(`资源下载 HTTP ${response.status}`)
    const contentLength = Number(typeof response.headers?.get === 'function' ? response.headers.get('content-length') : response.headers?.['content-length'])
    if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new Error('资源超过大小限制')
    let bytes
    try {
      bytes = new Uint8Array(await response.arrayBuffer())
    } catch {
      throw new Error('资源下载中断')
    }
    if (bytes.length === 0) throw new Error('资源为空')
    if (bytes.length > maxBytes) throw new Error('资源超过大小限制')
    return bytes
  }

  // —— 入站：消息归一化 ——

  /**
   * 处理一条机器人消息回调。返回 ACK 内容由调用方发送；这里只做归一化 + 分发。
   * payload 形状见 RobotMessage（text/richText/picture/file + conversation/sessionWebhook）。
   */
  async function handleRobotEvent (res, lc) {
    if (!lc || lc.stopped) return
    const payload = parseJson(res?.data)
    if (!payload) {
      safeLog('[dingtalk] 机器人回调不是合法 JSON，已忽略')
      return
    }
    const msgtype = typeof payload.msgtype === 'string' ? payload.msgtype : ''
    if (!['text', 'richText', 'picture', 'file'].includes(msgtype)) {
      safeLog(`[dingtalk] 暂不支持的消息类型 ${msgtype || '(空)'}，已忽略`)
      return
    }
    const group = String(payload.conversationType) === '2'
    const kind = group ? 'group' : 'dm'
    const userId = typeof payload.senderStaffId === 'string' && payload.senderStaffId
      ? payload.senderStaffId
      : (typeof payload.senderId === 'string' ? payload.senderId : '')
    const chatId = group
      ? (typeof payload.conversationId === 'string' && payload.conversationId ? payload.conversationId : '')
      : userId
    if (!chatId) return
    const messageId = typeof payload.msgId === 'string' && payload.msgId
      ? payload.msgId
      : (typeof payload.msgid === 'string' && payload.msgid
        ? payload.msgid
        : (typeof payload.msgIdEnc === 'string' ? payload.msgIdEnc : ''))
    const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : ''

    // 回复目标 / webhook：仅在本条消息进入会话队列时更新（与 im-connect 一致），
    // webhook 是带签名的临时 URL，只进内存 Map，不进 ImMessage.context。
    const sessionWebhook = typeof payload.sessionWebhook === 'string' && payload.sessionWebhook.trim() ? payload.sessionWebhook.trim() : ''
    const webhookExpires = Number(payload.sessionWebhookExpiredTime)
    const text = msgtype === 'text' || msgtype === 'richText'
      ? (msgtype === 'text'
          ? (typeof payload.text?.content === 'string' ? payload.text.content.trim() : '')
          : (Array.isArray(payload.content?.richText) ? payload.content.richText.filter((item) => typeof item?.text === 'string' && item.text).map((item) => item.text).join('\n').trim() : ''))
      : ''

    const imageCodes = []
    if (msgtype === 'picture') {
      if (typeof payload.content?.downloadCode === 'string' && payload.content.downloadCode) imageCodes.push(payload.content.downloadCode)
    } else if (msgtype === 'richText' && Array.isArray(payload.content?.richText)) {
      for (const item of payload.content.richText) {
        if (item && (item.type === 'picture' || typeof item.downloadCode === 'string') && typeof item.downloadCode === 'string' && item.downloadCode) imageCodes.push(item.downloadCode)
      }
    }
    const fileMeta = msgtype === 'file' && payload.content && typeof payload.content === 'object' ? payload.content : undefined
    if (!text && imageCodes.length === 0 && !fileMeta) return

    await enqueue(chatId, async () => {
      if (lc.stopped) return
      if (sessionWebhook) remember(webhooks, chatId, { url: sessionWebhook, expiresAt: Number.isFinite(webhookExpires) ? webhookExpires : 0, updatedAt: Date.now() })
      remember(targets, chatId, group
        ? { type: 'group', conversationId: conversationId || chatId }
        : { type: 'user', userId })
      remember(kinds, chatId, kind)

      const media = []
      const hints = []
      // 图片：≤4 张、单张 ≤10MB、魔数校验
      const limited = imageCodes.slice(0, MAX_INPUT_IMAGES)
      if (imageCodes.length > MAX_INPUT_IMAGES) hints.push(HINT_TOO_MANY_IMAGES)
      let imageFailed = false
      for (const code of limited) {
        if (lc.stopped) return
        try {
          const bytes = await downloadMessageFile(code, { maxBytes: MAX_IMAGE_BYTES, timeoutMs: DOWNLOAD_TIMEOUT_MS })
          media.push(normalizeImageMedia({ kind: 'image', data: bytes }))
        } catch (error) {
          imageFailed = true
          safeLog(`[dingtalk] 图片读取失败（已跳过）：${describe(error)}`)
        }
      }
      if (imageFailed) hints.push(HINT_IMAGE_FAILED)
      // 文件：总额 20MB 上限（先看平台给的 fileSize，避免白下载）
      if (fileMeta && typeof fileMeta.downloadCode === 'string' && fileMeta.downloadCode) {
        const size = Number(fileMeta.fileSize)
        try {
          if (Number.isFinite(size) && size > MAX_INPUT_FILES_BYTES) throw new Error('资源超过大小限制')
          const bytes = await downloadMessageFile(fileMeta.downloadCode, { maxBytes: MAX_INPUT_FILES_BYTES, timeoutMs: DOWNLOAD_TIMEOUT_MS })
          const name = sanitizeFileName(fileMeta.fileName) || 'file.bin'
          media.push({ kind: 'file', data: bytes, name })
        } catch (error) {
          safeLog(`[dingtalk] 文件读取失败（已跳过）：${describe(error)}`)
          hints.push(/大小限制/.test(describe(error)) ? HINT_FILE_TOO_LARGE : HINT_FILE_FAILED)
        }
      }
      if (lc.stopped) return
      if (hints.length > 0) await sendHint(chatId, hints.join('\n'))
      const normalizedText = typeof text === 'string' ? text : ''
      if (!normalizedText && media.length === 0) return
      if (typeof handler !== 'function') return
      try {
        await handler({
          chatId,
          ...(userId ? { userId } : {}),
          text: normalizedText,
          kind,
          // 平台只在群聊 @ 机器人（或私聊）时推送机器人消息，因此收到即 addressed
          addressed: true,
          ...(messageId ? { messageId } : {}),
          ...(media.length > 0 ? { media } : {}),
          context: { conversationId, messageType: msgtype },
        })
      } catch (error) {
        safeLog(`[dingtalk] 处理消息失败（已忽略该条）：${describe(error)}`)
      }
    })
  }

  async function sendHint (chatId, text) {
    try {
      await send(chatId, text)
    } catch (error) {
      safeLog(`[dingtalk] 媒体提示发送失败：${describe(error)}`)
    }
  }

  // —— 入站：卡片按钮回调 ——

  /** 卡片回调信封：type/userIdType/outTrackId/userId + content.cardPrivateData。 */
  function parseCardEnvelope (raw) {
    const data = parseJson(raw)
    if (!data) return undefined
    if (data.type !== undefined && data.type !== 'actionCallback') return undefined
    if (data.userIdType !== undefined && data.userIdType !== 1 && data.userIdType !== '1') return undefined
    if (typeof data.outTrackId !== 'string' || !data.outTrackId) return undefined
    if (typeof data.userId !== 'string' || !data.userId) return undefined
    let content = data.content
    if (typeof content === 'string') {
      try {
        content = JSON.parse(content)
      } catch {
        return undefined
      }
    }
    return { outTrackId: data.outTrackId, userId: data.userId, privateData: content?.cardPrivateData }
  }

  /** 从 cardPrivateData 里解出唯一的按钮令牌；多个候选时要求恰好匹配一个已知 token。 */
  function resolveCardToken (privateData, allowed) {
    if (!privateData || typeof privateData !== 'object') return undefined
    const ids = Array.isArray(privateData.actionIds) ? privateData.actionIds : []
    const params = privateData.params && typeof privateData.params === 'object' && !Array.isArray(privateData.params) ? privateData.params : undefined
    const candidates = [params?.id, ...ids, ...(params ? Object.values(params) : [])]
    const matches = [...new Set(candidates.filter((value) => typeof value === 'string' && value && allowed.has(value)))]
    return matches.length === 1 ? matches[0] : undefined
  }

  function handleCardEvent (res, lc) {
    if (!lc || lc.stopped) return
    const envelope = parseCardEnvelope(res?.data)
    if (!envelope) {
      safeLog('[dingtalk] 卡片回调格式无效，已忽略')
      return
    }
    const entry = choiceCards.get(envelope.outTrackId)
    if (!entry) {
      safeLog('[dingtalk] 卡片回调未知卡片，已忽略')
      return
    }
    if (entry.expires <= Date.now()) {
      choiceCards.delete(envelope.outTrackId)
      safeLog('[dingtalk] 卡片回调已过期，已忽略')
      return
    }
    const token = resolveCardToken(envelope.privateData, entry.tokens)
    if (!token) {
      safeLog('[dingtalk] 卡片回调令牌无效，已忽略')
      return
    }
    choiceCards.delete(envelope.outTrackId)
    if (typeof handler !== 'function') return
    void enqueue(entry.chatId, async () => {
      if (lc.stopped) return
      try {
        await handler({
          chatId: entry.chatId,
          userId: envelope.userId,
          text: '',
          kind: entry.kind,
          addressed: true,
          actionToken: token,
          ...(typeof res?.headers?.messageId === 'string' && res.headers.messageId ? { messageId: `card:${res.headers.messageId}` } : {}),
          ...(entry.conversationId ? { context: { conversationId: entry.conversationId } } : {}),
        })
      } catch (error) {
        safeLog(`[dingtalk] 按钮回调处理失败：${describe(error)}`)
      }
    })
  }

  /** 同会话串行队列：媒体下载 / 慢 handler 不能打乱消息顺序。 */
  function enqueue (chatId, task) {
    const previous = queues.get(chatId) || Promise.resolve()
    const next = previous.then(() => task()).catch((error) => {
      safeLog(`[dingtalk] 消息处理失败（已忽略该条）：${describe(error)}`)
    })
    queues.set(chatId, next)
    next.finally(() => {
      if (queues.get(chatId) === next) queues.delete(chatId)
    })
    return next
  }

  // —— 状态反馈 ——

  /** 原消息表情回执；失败只记日志，不影响正文。 */
  async function addStatusReaction (message, reactionState) {
    const openMsgId = typeof message?.messageId === 'string' ? message.messageId : ''
    const conversationId = typeof message?.context?.conversationId === 'string' ? message.context.conversationId : ''
    if (!client || !openMsgId || !conversationId) return
    const label = reactionState === 'success'
      ? '完成'
      : reactionState === 'error'
        ? '失败'
        : (reactionState === 'processing' ? '处理中' : '收到')
    try {
      const token = await getAccessToken(lifecycle?.signal)
      const result = await requestJson('emotion/reply', `${API}/v1.0/robot/emotion/reply`, {
        method: 'POST',
        headers: { 'x-acs-dingtalk-access-token': token },
        body: {
          robotCode: clientId,
          openMsgId,
          openConversationId: conversationId,
          emotionType: 2,
          emotionName: label,
          textEmotion: { emotionId: '2659900', emotionName: label, text: label, backgroundId: 'im_bg_1' },
        },
        timeoutMs: PROBE_TIMEOUT_MS,
        signal: lifecycle?.signal,
      })
      assertApiOk('emotion/reply', result.response, result.data)
    } catch (error) {
      safeLog(`[dingtalk] 状态表情失败（忽略）：${describe(error)}`)
    }
  }

  // —— 生命周期 ——

  async function doStart () {
    state = 'starting'
    lastError = ''
    const controller = new AbortController()
    const lc = { stopped: false, controller, signal: controller.signal }
    lifecycle = lc
    let ws = null
    try {
      const sdk = await loadSdk()
      // 先只读校验凭据（早期失败信息更清晰），也顺便预热 token 缓存
      await getAccessToken(lc.signal)
      if (lc.stopped) {
        state = 'stopped'
        return
      }
      ws = new sdk.DWClient({ clientId, clientSecret, autoReconnect: true })
      client = ws
      ws.registerCallbackListener(sdk.TOPIC_ROBOT, (res) => {
        // 立刻 ACK，避免服务端 60s 后重推；处理慢不影响 ACK
        try { ws.socketCallBackResponse?.(res?.headers?.messageId, { status: 'SUCCESS' }) } catch { /* 已断开：忽略 */ }
        void handleRobotEvent(res, lc).catch((error) => {
          safeLog(`[dingtalk] 机器人回调处理异常：${describe(error)}`)
        })
      })
      ws.registerCallbackListener(sdk.TOPIC_CARD, (res) => {
        try { ws.socketCallBackResponse?.(res?.headers?.messageId, {}) } catch { /* 已断开：忽略 */ }
        try {
          handleCardEvent(res, lc)
        } catch (error) {
          safeLog(`[dingtalk] 卡片回调处理异常：${describe(error)}`)
        }
      })
      await ws.connect()
      if (lc.stopped) {
        try { ws.disconnect() } catch { /* 忽略 */ }
        if (client === ws) client = null
        ws = null
        state = 'stopped'
        return
      }
      // SDK 的 connect() 在 autoReconnect 下会吞掉首次连接失败并后台重试；
      // 这里给出确定的启动结论，避免「status 显示已连接、实际收不到消息」。
      if (!ws.connected && !ws.registered) {
        try { ws.disconnect() } catch { /* 忽略 */ }
        if (client === ws) client = null
        ws = null
        lifecycle = null
        throw new Error('钉钉 Stream 连接失败')
      }
      state = 'running'
      safeLog('[dingtalk] Stream 已连接')
    } catch (error) {
      if (ws) {
        try { ws.disconnect() } catch { /* 忽略 */ }
      }
      if (client === ws) client = null
      if (lifecycle === lc) lifecycle = null
      if (lc.stopped) {
        state = 'stopped'
        return
      }
      state = 'error'
      lastError = describe(error)
      throw new Error(lastError)
    }
  }

  async function start () {
    if (state === 'running') return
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
      try { current.controller.abort() } catch { /* 忽略 */ }
    }
    const pendingStart = startTask
    if (pendingStart) await pendingStart.catch(() => {})
    const late = lifecycle
    if (late) late.stopped = true
    const ws = client
    client = null
    if (ws) {
      try { ws.disconnect() } catch { /* 已断开：忽略 */ }
    }
    lifecycle = null
    accessToken = ''
    accessTokenExpiresAt = 0
    webhooks.clear()
    targets.clear()
    kinds.clear()
    choiceCards.clear()
    if (state !== 'idle') state = 'stopped'
  }

  // —— 诊断 ——

  /** 只读诊断：access token（凭据 / 机器人身份）+ 本地 Stream 状态；不建连接、不发消息。 */
  async function probe (signal) {
    const checks = []
    const pushStream = () => {
      if (state === 'running' && client && (client.connected || client.registered)) checks.push({ id: 'stream', status: 'passed' })
      else if (state === 'error') checks.push({ id: 'stream', status: 'failed', reason: 'connect-failed' })
      else checks.push({ id: 'stream', status: 'unverified', reason: state === 'running' ? 'reconnecting' : (state === 'stopped' ? 'stopped' : 'not-started') })
    }
    if (signal?.aborted) {
      checks.push({ id: 'credentials', status: 'unverified', reason: 'aborted' })
      checks.push({ id: 'bot', status: 'unverified', reason: 'aborted' })
      pushStream()
      return checks
    }
    let sdk
    try {
      sdk = await loadSdk()
    } catch {
      checks.push({ id: 'credentials', status: 'failed', reason: 'sdk-missing' })
      checks.push({ id: 'bot', status: 'unverified', reason: 'sdk-missing' })
      pushStream()
      return checks
    }
    void sdk // probe 不建连接，仅确认 SDK 可用；token 走 HTTP
    const credentialStart = Date.now()
    try {
      await getAccessToken(signal)
      checks.push({ id: 'credentials', status: 'passed', durationMs: Date.now() - credentialStart })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'credentials', status: verdict.status, durationMs: Date.now() - credentialStart, reason: verdict.reason })
      checks.push({ id: 'bot', status: 'unverified', reason: 'credentials-unavailable' })
      pushStream()
      return checks
    }
    // 钉钉没有「机器人信息」只读接口；robotCode = clientId，换取到 token 就说明应用身份有效。
    checks.push({ id: 'bot', status: clientId ? 'passed' : 'failed', ...(clientId ? {} : { reason: 'invalid-client-id' }) })
    pushStream()
    return checks
  }

  function classifyProbeError (error) {
    if (error instanceof DingtalkApiError) {
      if (error.aborted) return { status: 'unverified', reason: 'aborted' }
      if (error.timeout) return { status: 'unverified', reason: 'timeout' }
      if (error.network) return { status: 'unverified', reason: 'network-error' }
      if (error.status === 429) return { status: 'unverified', reason: 'rate-limited' }
      if (error.status === 401) return { status: 'failed', reason: 'unauthorized' }
      if (error.status === 403) return { status: 'failed', reason: 'forbidden' }
      return { status: 'failed', reason: 'rejected' }
    }
    return { status: 'unverified', reason: 'unknown-error' }
  }

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'dingtalk',
    platform: 'dingtalk',
    label: typeof label === 'string' && label ? label : meta.label,
    maxMessageLength: meta.maxMessageLength,
    start,
    stop,
    status () {
      if (state === 'running') {
        if (client && !client.connected && !client.registered) return lastError ? `Stream 断开：${lastError}` : 'Stream 重连中'
        return lastError ? `Stream 已连接（最近错误：${lastError}）` : 'Stream 已连接'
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
    sendChoices,
    sendFile,
    addStatusReaction,
    canDeliverDeferred () {
      return state === 'running' && Boolean(client)
    },
    probe,
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
