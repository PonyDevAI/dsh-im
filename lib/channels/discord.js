// dsh-im · Discord 渠道适配器（M4）
//
// 职责边界：只做「连接 Discord + 收发消息」——Gateway v10 网关（心跳 / resume / 重连）、
// 入站归一化（私聊 / 频道 @ / 已参与的 thread）、附件有界下载、出站消息 / 按钮 / 文件 /
// typing / 状态表情、只读诊断。准入、会话、队列、投递、审批全在 engine。
//
// 零第三方依赖：Node 内置 fetch + WebSocket（Node >=22.5 提供全局 WebSocket）。
//
// 安全约定：config.token 只存在于内存。任何进入日志、错误 message、status 字符串、probe
// 结果的文本都先过 redact()：Bot token 原值 → ***，`Bot <token>` → `Bot ***`，wss 地址 → wss://***。
//
// 协议依据（只读参考实现 @michengai/dsh-im-connect/src/channels/discord.ts）：
// - 网关：GET https://discord.com/api/v10/gateway/bot → { url: 'wss://gateway.discord.gg' }
// - op10 Hello(heartbeat_interval) → op2 Identify（token/intents/properties）或 op6 Resume；
//   客户端每 interval 发 op1（d = 最近 s），收到 op11 视为 ACK；ACK 超时 close(4000)。
// - READY 带回 session_id / resume_gateway_url；断线后用 op6 续连，失败再重新 Identify。
// - 消息：POST /channels/{id}/messages；按钮 components（custom_id=token）；
//   INTERACTION_CREATE（type 3 MESSAGE_COMPONENT）先回调 type 6 ACK，再交给引擎。
import {
  DeliveryRejected,
  MAX_INPUT_FILES_BYTES,
  assertAdapter,
  normalizeImageMedia,
} from './contract.js'
import { CHANNEL_META } from './registry.js'
import { readJsonFile, writeJsonAtomic } from '../store.js'
import { join } from 'node:path'

const API_BASE = 'https://discord.com/api/v10/'
// Discord 要求请求带可识别的 User-Agent；不要包含凭据或本机信息。
const USER_AGENT = 'DiscordBot (https://github.com/PonyDevAI/dsh-im, 0.4.0)'
// intents：GUILDS(1<<0) | GUILD_MESSAGES(1<<9) | DIRECT_MESSAGES(1<<12) | MESSAGE_CONTENT(1<<15)。
// MESSAGE_CONTENT 是特权 intent，必须在 Developer Portal 开启，否则收不到正文。
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)
// 发送上限（Discord 单条 2000 字符）；registry 是唯一事实源。
const MAX_MESSAGE_LENGTH = CHANNEL_META?.discord?.maxMessageLength ?? 2000
const PLATFORM_LABEL = CHANNEL_META?.discord?.label ?? 'Discord'

// 10 = GUILD_PUBLIC_THREAD，11 = GUILD_PRIVATE_THREAD，12 = GUILD_NEWS_THREAD
const THREAD_TYPES = new Set([10, 11, 12])
// 入站附件只允许 Discord 官方 CDN（避免把 Bot Token/请求带向任意主机）。
const ASSET_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net'])
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const IMAGE_EXTENSIONS = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'], ['.gif', 'image/gif']])

// —— 关键魔法值与依据 ——
// 重连退避：1s / 3s / 5s / 10s / 30s（Discord 官方建议的指数式退避，封顶 30s 避免长期离线）。
const RECONNECT_DELAYS = [1_000, 3_000, 5_000, 10_000, 30_000]
// 网关握手（Hello → READY/RESUMED）超时：DNS/代理卡死时让 start() 在有限时间内给结论。
const GATEWAY_CONNECT_TIMEOUT_MS = 20_000
// 普通 API 调用超时（发送/查询）。超时属于「送达未知」，绝不自动重发。
const API_TIMEOUT_MS = 15_000
// 文件上传超时：Discord CDN 上传 20MB 给足 120s。
const UPLOAD_TIMEOUT_MS = 120_000
// 附件下载超时：图片 10MB / 文件 20MB 在移动网络下的上限。
const MEDIA_TIMEOUT_MS = 30_000
// 诊断是设置页交互，10s 内必须给结论。
const PROBE_TIMEOUT_MS = 10_000
// 单条消息最多 8 个附件、最多 4 个有效媒体（图片 ≤10MB、文件 ≤20MB）。
const MAX_ATTACHMENTS = 8
const MAX_MEDIA = 4
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_FILE_BYTES = MAX_INPUT_FILES_BYTES
// 错误摘要 / 日志截断：避免把平台长正文（可能含链接/token）写进状态和日志。
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500
// 引用前缀最多保留 300 码点，避免引用长文把正文挤爆。
const MAX_QUOTE_CHARS = 300
// 按钮：一行最多 5 个、总计最多 25 个；custom_id（引擎 token）≤100 字符；label ≤80 字符。
const MAX_BUTTONS = 25
const BUTTONS_PER_ROW = 5
const MAX_BUTTON_LABEL = 80
const MAX_CUSTOM_ID = 100
// 429 重试一次：等待时间取 retry_after，夹在 [50ms, 10s]，避免测试/异常值把请求挂住。
const RETRY_429_MIN_MS = 50
const RETRY_429_MAX_MS = 10_000
// 游标落盘节流：网关每帧都可能带 s，不能每帧写文件。
const CURSOR_SAVE_THROTTLE_MS = 2_000
// 去重与缓存上限，避免长期运行无限增长。
const MAX_SEEN = 2_000
const MAX_CHANNELS = 1_000
const MAX_PARTICIPATED = 500

/**
 * Discord API 调用失败。所有字段都是本地确定的，message 在构造时已脱敏。
 * 不导出：宿主只看 send 抛出的 DeliveryRejected / Error。
 */
class DiscordApiError extends Error {
  constructor (action, info = {}) {
    const statusPart = info.status ? ` HTTP ${info.status}` : ''
    const codePart = info.providerCode !== undefined ? ` code=${info.providerCode}` : ''
    const detailPart = info.description ? ` ${info.description}` : ''
    super(`${action}${statusPart}${codePart}${detailPart}`.trim())
    this.name = 'DiscordApiError'
    this.action = action
    this.status = Number.isFinite(info.status) ? info.status : 0
    this.providerCode = Number.isFinite(info.providerCode) ? info.providerCode : undefined
    this.description = info.description || ''
    this.retryAfterMs = Number.isFinite(info.retryAfterMs) ? info.retryAfterMs : 0
    this.network = Boolean(info.network)
    this.timeout = Boolean(info.timeout)
    this.aborted = Boolean(info.aborted)
    if (info.cause !== undefined) this.cause = info.cause
  }
}

/** 可被 AbortSignal 打断的 sleep（429 退避用），stop() 时立刻醒来。 */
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

function clip (text, limit) {
  const points = Array.from(String(text ?? ''))
  return points.length <= limit ? points.join('') : points.slice(0, limit).join('')
}

function normalizeNewlines (text) {
  return String(text ?? '').replace(/\r\n?/g, '\n')
}

/** 只保留文件名本身（防路径穿越 / 控制字符），空或 '.'/'..' 视为无文件名。 */
function sanitizeFileName (value) {
  if (typeof value !== 'string') return ''
  const base = value.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120)
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return cleaned
}

/** 只接受可信形态的 MIME 声明（平台声明值仍由宿主按魔数复核）。 */
function sanitizeMediaType (value) {
  if (typeof value !== 'string') return ''
  const type = value.split(';', 1)[0].trim().toLowerCase()
  return /^[a-z][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(type) ? type : ''
}

/** Gateway 地址校验：只允许 wss + discord.gg，并强制 v10 / json 编码。 */
function normalizeGatewayUrl (value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    throw new Error('Discord Gateway 地址无效')
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'wss:' || url.username || url.password
    || !(host === 'gateway.discord.gg' || host.endsWith('.discord.gg'))) {
    throw new Error('Discord Gateway 地址无效')
  }
  url.searchParams.set('v', '10')
  url.searchParams.set('encoding', 'json')
  return url.href
}

/** 入站附件地址校验：只允许 https 的 Discord 官方 CDN，禁止凭据/异常端口。 */
function trustedAssetUrl (value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    return ''
  }
  if (url.protocol !== 'https:' || url.username || url.password) return ''
  if (url.port && url.port !== '443') return ''
  if (!ASSET_HOSTS.has(url.hostname.toLowerCase())) return ''
  return url.href
}

/** 附件类型：先看声明 MIME，再看扩展名；其余都按文件处理。 */
function attachmentKind (attachment) {
  const mediaType = sanitizeMediaType(attachment?.content_type)
  if (IMAGE_TYPES.has(mediaType)) return 'image'
  const filename = typeof attachment?.filename === 'string' ? attachment.filename.toLowerCase() : ''
  for (const extension of IMAGE_EXTENSIONS.keys()) {
    if (filename.endsWith(extension)) return 'image'
  }
  return 'file'
}

/** 去掉正文里的 <@botId> / <@!botId> mention（大小写无关，ID 是数字）。 */
function stripMention (text, botId) {
  if (!text || !botId) return String(text ?? '')
  return normalizeNewlines(text).replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim()
}

/** 展示名优先级：服务器昵称 → 全局昵称 → 用户名。 */
function displayName (source) {
  const values = [source?.member?.nick, source?.author?.global_name, source?.author?.username]
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

/** 从失败响应体读 Discord 业务 code（整数）。 */
function readProviderCode (data) {
  return data && Number.isInteger(data.code) ? data.code : undefined
}

/** 从 retry_after（秒）或 retry-after 头（秒）读限流等待时间。 */
function readRetryAfterMs (data, response) {
  const fromBody = Number(data?.retry_after)
  if (Number.isFinite(fromBody) && fromBody > 0) return Math.round(fromBody * 1000)
  const header = response?.headers?.get?.('retry-after')
  const fromHeader = Number(header)
  if (Number.isFinite(fromHeader) && fromHeader > 0) return Math.round(fromHeader * 1000)
  return 0
}

/** 把各种二进制输入统一成 Uint8Array。 */
function toBytes (source) {
  if (source instanceof Uint8Array) return source
  if (source instanceof ArrayBuffer) return new Uint8Array(source)
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
  return undefined
}

/** 边读边卡上限地读取 HTTP 响应体（附件下载用；无 stream 时回退 arrayBuffer）。 */
async function readLimitedBytes (response, limit, label) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new Error(`${label}超过大小限制`)
  const reader = response?.body && typeof response.body.getReader === 'function' ? response.body.getReader() : undefined
  if (!reader) {
    if (typeof response?.arrayBuffer !== 'function') throw new Error(`${label}下载失败`)
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > limit) throw new Error(`${label}超过大小限制`)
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
      if (total > limit) throw new Error(`${label}超过大小限制`)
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

/**
 * 创建 Discord 渠道适配器。
 *
 * @param {object} options
 * @param {string} [options.accountId] 账号实例 id（<platform>_<hash>）
 * @param {string} [options.label] 展示名
 * @param {{ token?: string }} [options.config] 宿主已从凭据库解出的明文 Bot Token
 * @param {string} [options.cursorDir] resume 游标目录（写 discord-gateway.json，0600）
 * @param {(line: string) => void} [options.log]
 * @param {typeof fetch} [options.fetchImpl] 测试注入
 * @param {typeof WebSocket} [options.WebSocketImpl] 测试注入（默认 Node 内置 WebSocket）
 * @param {() => number} [options.now] 时钟注入（仅测试用于游标节流断言）
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createDiscordChannel (options = {}) {
  const { accountId, label, config, cursorDir, log, fetchImpl, WebSocketImpl, now: nowImpl } = options || {}
  const token = typeof config?.token === 'string' ? config.token.trim() : ''
  if (!token) throw new Error('Discord 渠道缺少 config.token（Bot Token），无法创建适配器')
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('当前运行环境没有 fetch，Discord 渠道不可用')
  const WebSocketCtor = typeof WebSocketImpl === 'function' ? WebSocketImpl : globalThis.WebSocket
  if (typeof WebSocketCtor !== 'function') throw new Error('当前运行环境没有 WebSocket，Discord 渠道不可用')
  const notify = typeof log === 'function' ? log : () => {}
  const now = typeof nowImpl === 'function' ? nowImpl : Date.now
  const cursorFile = typeof cursorDir === 'string' && cursorDir ? join(cursorDir, 'discord-gateway.json') : ''

  // —— 运行时状态 ——
  let state = 'idle' // idle | starting | connecting | handshaking | running | reconnecting | disconnected | stopped | error
  let lifecycle = null // { stopped: boolean, controller: AbortController, signal: AbortSignal }
  let ws
  let generation = 0
  let sessionId = ''
  let resumeUrl = ''
  let sequence = null
  let heartbeatTimer
  let heartbeatAcked = true
  let reconnectTimer
  let reconnectAttempt = 0
  let readyOnce = false
  let botId = ''
  let gatewayBase = ''
  let lastError = ''
  let handler
  let startTask = null
  let inboundQueue = Promise.resolve()
  let cursorWriteWarned = false
  let lastCursorSaveAt = 0
  let lastCursorSignature = ''
  /** @type {Set<string>} 已处理消息/交互 id（resume 会重放一小段） */
  const seen = new Set()
  /** @type {Map<string, { id?: string, type?: number, owner_id?: string, parent_id?: string }>} */
  const channels = new Map()
  /** @type {Set<string>} 机器人发过消息/被 @ 过的 thread 频道（"已参与"判定） */
  const participated = new Set()

  // —— 脱敏 / 日志 ——

  /** 抹掉 Bot token、`Bot <token>` 凭据串与所有 wss/ws 地址。 */
  function redact (text) {
    let out = typeof text === 'string' ? text : String(text ?? '')
    if (token) {
      out = out.split(`Bot ${token}`).join('Bot ***')
      out = out.split(token).join('***')
    }
    out = out.replace(/wss?:\/\/[^\s"'<>)\]]+/gi, 'wss://***')
    out = out.replace(/(authorization\s*[:=]\s*)\\?"?Bot\s+[A-Za-z0-9._-]{10,}/gi, '$1***')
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
      // 宿主 logger 抛错不能影响连接
    }
  }

  /** 挂到 Error.cause 之前先脱敏。 */
  function sanitizeCause (error) {
    if (!(error instanceof Error)) return undefined
    const message = redact(error.message || error.name || '')
    if (message === error.message) return error
    const copy = new Error(message)
    copy.name = error.name
    if (typeof error.code === 'string') copy.code = error.code
    return copy
  }

  // —— resume 游标（discord-gateway.json，0600 原子写）——

  if (cursorFile) {
    try {
      const { value, corrupt } = readJsonFile(cursorFile, null)
      if (corrupt) safeLog('[discord] discord-gateway.json 解析失败，已备份损坏文件并从头连接')
      if (value && typeof value === 'object') {
        if (typeof value.sessionId === 'string') sessionId = value.sessionId
        if (typeof value.resumeUrl === 'string') resumeUrl = value.resumeUrl
        if (Number.isSafeInteger(value.sequence) && value.sequence >= 0) sequence = value.sequence
      }
    } catch (error) {
      safeLog(`[discord] 读取 resume 游标失败，将从头连接：${describe(error)}`)
    }
  }

  function cursorSignature () {
    return `${sessionId}\u0000${resumeUrl}\u0000${sequence === null ? '' : sequence}`
  }

  /** 落盘 resume 游标（force=false 时节流，避免每帧写文件）。 */
  function persistCursor (force = false) {
    if (!cursorFile) return
    const signature = cursorSignature()
    if (signature === lastCursorSignature) return
    if (!force && now() - lastCursorSaveAt < CURSOR_SAVE_THROTTLE_MS) return
    try {
      writeJsonAtomic(cursorFile, { version: 1, sessionId, resumeUrl, sequence })
      lastCursorSignature = signature
      lastCursorSaveAt = now()
    } catch (error) {
      if (!cursorWriteWarned) {
        cursorWriteWarned = true
        safeLog(`[discord] 写入 resume 游标失败（后续不再提示）：${describe(error)}`)
      }
    }
  }

  function clearCursor () {
    sessionId = ''
    resumeUrl = ''
    sequence = null
    persistCursor(true)
  }

  function rememberSeen (key) {
    if (!key) return false
    if (seen.has(key)) return true
    seen.add(key)
    while (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value)
    return false
  }

  function rememberChannel (channel) {
    const id = channel?.id === undefined || channel?.id === null ? '' : String(channel.id)
    if (!id) return
    channels.set(id, { ...channel, id })
    while (channels.size > MAX_CHANNELS) channels.delete(channels.keys().next().value)
  }

  function rememberParticipated (channelId) {
    const id = String(channelId ?? '')
    if (!id) return
    participated.add(id)
    while (participated.size > MAX_PARTICIPATED) participated.delete(participated.values().next().value)
  }

  // —— 响应解析 / HTTP ——

  async function readResponseData (response) {
    let text = ''
    if (response && typeof response.text === 'function') {
      try { text = await response.text() } catch { text = '' }
    }
    if (text) {
      try { return { data: JSON.parse(text), text } } catch { return { data: undefined, text } }
    }
    if (response && typeof response.json === 'function') {
      try { return { data: await response.json(), text: '' } } catch { return { data: undefined, text: '' } }
    }
    return { data: undefined, text: '' }
  }

  /**
   * 调一次 Discord REST API（自动带 Bot 认证头）。
   * 429 默认按 retry_after 重试一次；仍 429 时抛 DeliveryRejected（带回 retryAfterMs）。
   * 错误 message 只含 action/状态码/平台 code，绝不包含 URL 或 token。
   */
  async function apiRequest (path, requestOptions = {}) {
    const {
      method = 'GET',
      body,
      signal,
      timeoutMs = API_TIMEOUT_MS,
      retry429 = true,
      ignoreLifecycle = false,
    } = requestOptions
    const call = async () => {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const combined = [timeoutSignal, signal, ignoreLifecycle ? undefined : lifecycle?.signal]
        .filter((item) => item instanceof AbortSignal)
      const requestSignal = combined.length > 1 ? AbortSignal.any(combined) : combined[0]
      let response
      try {
        response = await doFetch(new URL(path, API_BASE), {
          method,
          headers: {
            authorization: `Bot ${token}`,
            'user-agent': USER_AGENT,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          signal: requestSignal,
        })
      } catch (error) {
        throw new DiscordApiError(path, {
          network: true,
          timeout: timeoutSignal.aborted,
          aborted: signal?.aborted === true,
          description: '网络请求失败',
          cause: sanitizeCause(error),
        })
      }
      const { data, text } = await readResponseData(response)
      return { response, data, text }
    }
    let result = await call()
    if (result.response?.status === 429 && retry429) {
      const waitMs = Math.min(RETRY_429_MAX_MS, Math.max(RETRY_429_MIN_MS, readRetryAfterMs(result.data, result.response) || 1_000))
      safeLog(`[discord] 触发限流，${(waitMs / 1000).toFixed(2)}s 后重试一次`)
      await delay(waitMs, ignoreLifecycle ? signal : (lifecycle?.signal ?? signal))
      result = await call()
    }
    const { response, data } = result
    const status = Number(response?.status) || 0
    const retryAfterMs = readRetryAfterMs(data, response)
    if (status === 429) {
      throw new DiscordApiError(path, {
        status,
        providerCode: readProviderCode(data),
        description: '请求被限流',
        retryAfterMs,
      })
    }
    if (response?.ok !== true) {
      const rawMessage = typeof data?.message === 'string' ? data.message : ''
      throw new DiscordApiError(path, {
        status,
        providerCode: readProviderCode(data),
        description: truncate(redact(rawMessage), MAX_ERROR_LENGTH),
        retryAfterMs,
      })
    }
    return data ?? null
  }

  // —— 出站错误分类 ——

  /** DeliveryRejected（明确拒收，可重试）与普通 Error（送达未知，绝不重发）的分界。 */
  function classifySendError (error, action) {
    if (!(error instanceof DiscordApiError)) {
      const message = describe(error) || '未知错误'
      const cause = sanitizeCause(error)
      return error instanceof Error
        ? new Error(truncate(`discord ${action} 失败（送达未知）：${message}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
        : new Error(truncate(`discord ${action} 失败（送达未知）：${message}`, MAX_ERROR_LENGTH))
    }
    const detail = describe(error)
    const cause = sanitizeCause(error)
    if (error.network) {
      return new Error(truncate(`discord ${action} 请求未完成（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.status === 429) {
      const retryAfterMs = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0
      const wait = retryAfterMs > 0 ? `，retry_after=${Math.ceil(retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`discord ${action} 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs, ...(cause ? { cause } : {}) })
    }
    if (error.status >= 400 && error.status < 500) {
      // 4xx = 平台明确拒绝、请求未被受理：允许引擎自动重试 / 补发
      return new DeliveryRejected(truncate(`discord ${action} 被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    return new Error(truncate(`discord ${action} 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  function snowflake (value, kind) {
    const id = String(value ?? '')
    if (!/^\d{1,20}$/.test(id)) throw new Error(`discord ${kind} id 无效`)
    return id
  }

  function messagePath (channelId) {
    return `channels/${snowflake(channelId, 'channel')}/messages`
  }

  // —— 入站 ——

  /** 引用消息 → 文本前缀；没有可读内容时给占位。 */
  function quotePrefix (referenced) {
    if (!referenced || typeof referenced !== 'object') return ''
    const name = displayName(referenced) || '未知用户'
    let content = stripMention(referenced.content ?? '', botId)
    if (!content) {
      const attachments = Array.isArray(referenced.attachments) ? referenced.attachments : []
      content = attachments.length > 0 ? '[附件]' : '（无文字）'
    }
    return `[引用 ${name}: ${clip(content, MAX_QUOTE_CHARS)}]`
  }

  /** 入站正文：content 去 mention + 引用前缀；只有附件时尝试用附件 description 当 caption。 */
  function buildText (message) {
    let text = stripMention(message?.content ?? '', botId)
    const quoted = quotePrefix(message?.referenced_message)
    if (quoted) text = text ? `${quoted}\n\n${text}` : quoted
    if (!text) {
      const captions = (Array.isArray(message?.attachments) ? message.attachments : [])
        .map((item) => (typeof item?.description === 'string' ? item.description.trim() : ''))
        .filter(Boolean)
      if (captions.length > 0) text = captions.join('\n')
    }
    return text
  }

  /**
   * 判断频道是否「机器人自己创建 / 已参与」的 thread（thread 内免 @）。
   * 先看 Gateway 缓存的频道信息；缓存缺失时只读查一次 REST，失败按未 addressed 处理并缓存失败占位。
   */
  async function isParticipatingThread (channelId) {
    const cached = channels.get(channelId)
    const evaluate = (channel) => {
      if (!channel) return false
      const type = Number(channel.type)
      if (!THREAD_TYPES.has(type)) return false
      // thread 内免 @：机器人创建的 thread，或机器人已在该 thread（含其父频道）里发过言
      return String(channel.owner_id ?? '') === botId
        || participated.has(channelId)
        || participated.has(String(channel.parent_id ?? ''))
    }
    if (cached) return evaluate(cached)
    if (!botId) return false
    try {
      const channel = await apiRequest(`channels/${snowflake(channelId, 'channel')}`, {
        method: 'GET',
        timeoutMs: 10_000,
        retry429: false,
      })
      rememberChannel(channel)
      return evaluate(channel)
    } catch (error) {
      // 缓存一个失败占位，避免同频道每条消息都打一次 API
      channels.set(channelId, { id: channelId, type: undefined })
      safeLog(`[discord] 频道信息读取失败（按未 addressed 处理）：${describe(error)}`)
      return false
    }
  }

  async function downloadAttachment (url, limit) {
    const timeoutSignal = AbortSignal.timeout(MEDIA_TIMEOUT_MS)
    const combined = [timeoutSignal, lifecycle?.signal].filter((item) => item instanceof AbortSignal)
    const signal = combined.length > 1 ? AbortSignal.any(combined) : combined[0]
    let response
    try {
      response = await doFetch(url, { method: 'GET', redirect: 'error', signal })
    } catch {
      throw new Error('附件下载失败')
    }
    if (!response || response.ok !== true) throw new Error('附件下载失败')
    return readLimitedBytes(response, limit, '附件')
  }

  /**
   * 入站附件：最多 8 个，最多 4 个有效媒体；图片 ≤10MB、文件 ≤20MB。
   * 单个附件失败只记日志并跳过，保留文字正文；全部失败且无文字时由调用方回提示。
   */
  async function loadMedia (message) {
    const attachments = (Array.isArray(message?.attachments) ? message.attachments : [])
      .filter((item) => item && typeof item === 'object')
      .slice(0, MAX_ATTACHMENTS)
    if (attachments.length === 0) return []
    const media = []
    let fileBytes = 0
    for (const attachment of attachments) {
      if (media.length >= MAX_MEDIA) break
      if (!lifecycle || lifecycle.stopped) break
      const url = trustedAssetUrl(attachment.url)
      if (!url) {
        safeLog('[discord] 附件地址不符合安全要求（已跳过）')
        continue
      }
      const kind = attachmentKind(attachment)
      const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES
      const declared = Number(attachment.size)
      if (Number.isFinite(declared) && declared > limit) {
        safeLog(`[discord] ${kind === 'image' ? '图片' : '文件'}超过大小限制（已跳过）`)
        continue
      }
      try {
        const remaining = kind === 'image' ? limit : Math.min(limit, MAX_FILE_BYTES - fileBytes)
        if (remaining <= 0) {
          safeLog('[discord] 附件累计超过 20 MiB 上限（已跳过）')
          continue
        }
        const data = await downloadAttachment(url, remaining)
        if (data.length === 0) continue
        const name = sanitizeFileName(attachment.filename) || (kind === 'image' ? 'image' : 'file')
        if (kind === 'image') {
          try {
            media.push(normalizeImageMedia({ kind: 'image', data, name }))
          } catch {
            safeLog('[discord] 图片格式不受支持（已跳过）')
          }
          continue
        }
        fileBytes += data.length
        if (fileBytes > MAX_FILE_BYTES) {
          safeLog('[discord] 附件累计超过 20 MiB 上限（已跳过）')
          break
        }
        const mediaType = sanitizeMediaType(attachment.content_type)
        media.push({ kind: 'file', data, name, ...(mediaType ? { mediaType } : {}) })
      } catch (error) {
        safeLog(`[discord] 附件下载失败（已忽略该附件）：${describe(error)}`)
      }
    }
    return media
  }

  async function deliver (message) {
    if (typeof handler !== 'function') return
    try {
      await handler(message)
    } catch (error) {
      // 单条隔离：handler 抛错不能打断网关消息循环
      safeLog(`[discord] 处理消息失败（已忽略该条）：${describe(error)}`)
    }
  }

  /** MESSAGE_CREATE → ImMessage。机器人自己/其它 bot / 系统消息忽略。 */
  async function handleMessage (message) {
    if (!message || typeof message !== 'object') return
    const messageId = message.id === undefined || message.id === null ? '' : String(message.id)
    if (!messageId) return
    const author = message.author && typeof message.author === 'object' ? message.author : {}
    if (author.bot === true) {
      // 自己的消息不算入站，但说明机器人“参与”了这个频道（thread 免 @ 判定用）
      if (botId && String(author.id ?? '') === botId && message.channel_id) rememberParticipated(message.channel_id)
      return
    }
    if (Number(message.type) === 21) return // THREAD_STARTER_MESSAGE：不是用户输入
    const channelId = message.channel_id === undefined || message.channel_id === null ? '' : String(message.channel_id)
    if (!channelId || author.id === undefined || author.id === null) return
    if (rememberSeen(`message:${messageId}`)) return

    const direct = !message.guild_id
    const mentioned = Array.isArray(message.mentions)
      && message.mentions.some((item) => String(item?.id ?? '') === botId)
    let addressed = direct || mentioned
    if (!addressed) addressed = await isParticipatingThread(channelId)

    const text = buildText(message)
    const userId = String(author.id)
    const username = displayName(message)
    const kind = direct ? 'dm' : 'group'
    if (!addressed) {
      // 未 @ 的频道消息交给 engine 按 addressed=false 忽略（契约语义），不下载附件
      await deliver({
        chatId: channelId,
        userId,
        ...(username ? { username } : {}),
        text,
        kind,
        addressed: false,
        messageId,
      })
      return
    }
    const media = await loadMedia(message)
    if (!text && media.length === 0) {
      const attachments = Array.isArray(message.attachments) ? message.attachments : []
      if (attachments.length > 0) {
        await send(channelId, '图片或文件接收失败，请检查格式和大小后重新发送完整消息。').catch((error) => {
          safeLog(`[discord] 附件失败提示未发送（忽略）：${describe(error)}`)
        })
      }
      return
    }
    if (!lifecycle || lifecycle.stopped) return
    await deliver({
      chatId: channelId,
      userId,
      ...(username ? { username } : {}),
      text,
      kind,
      addressed: true,
      messageId,
      ...(media.length > 0 ? { media } : {}),
      context: { messageType: direct ? 'c2c' : 'guild' },
    })
  }

  /**
   * INTERACTION_CREATE（按钮）：先回 type 6 deferred update ACK（不需要 Bot 认证），
   * 再把点击归一化成 actionToken 的 ImMessage。ACK 失败只记日志，不影响业务处理。
   */
  async function handleInteraction (interaction) {
    if (!interaction || typeof interaction !== 'object') return
    if (Number(interaction.type) !== 3) return // 只处理 MESSAGE_COMPONENT
    const interactionId = interaction.id === undefined || interaction.id === null ? '' : String(interaction.id)
    const interactionToken = typeof interaction.token === 'string' ? interaction.token : ''
    if (!interactionId || !interactionToken) return
    if (rememberSeen(`interaction:${interactionId}`)) return
    const customId = typeof interaction.data?.custom_id === 'string' ? interaction.data.custom_id : ''
    const channelId = interaction.channel_id === undefined || interaction.channel_id === null ? '' : String(interaction.channel_id)
    const user = interaction.member?.user && typeof interaction.member.user === 'object' ? interaction.member.user : interaction.user
    if (!customId || !channelId || !user?.id) return

    try {
      const callbackUrl = new URL(`interactions/${snowflake(interactionId, 'interaction')}/${encodeURIComponent(interactionToken)}/callback`, API_BASE)
      const response = await doFetch(callbackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
        // type 6 = DEFERRED_UPDATE_MESSAGE：先确认收到，正文由引擎随后发送
        body: JSON.stringify({ type: 6 }),
        redirect: 'error',
        signal: AbortSignal.timeout(2_500),
      })
      if (response && response.status !== 204 && response.ok !== true) {
        safeLog(`[discord] 交互回执失败（HTTP ${Number(response.status) || '未知'}）`)
      }
    } catch (error) {
      safeLog(`[discord] 交互回执失败（忽略）：${describe(error)}`)
    }

    const username = typeof user.global_name === 'string' && user.global_name
      ? user.global_name
      : (typeof user.username === 'string' ? user.username : undefined)
    await deliver({
      chatId: channelId,
      userId: String(user.id),
      ...(username ? { username } : {}),
      text: '',
      kind: interaction.guild_id ? 'group' : 'dm',
      addressed: true,
      messageId: `interaction:${interactionId}`,
      actionToken: customId,
    })
  }

  // —— 出站 ——

  function assertChannelId (channelId, action) {
    try {
      return snowflake(channelId, 'channel')
    } catch (error) {
      throw new Error(truncate(`discord ${action}：${describe(error)}`, MAX_ERROR_LENGTH))
    }
  }

  async function createMessage (channelId, payload, options = {}) {
    const channel = assertChannelId(channelId, options.action ?? 'send')
    return await apiRequest(messagePath(channel), {
      method: 'POST',
      body: { allowed_mentions: { parse: [] }, ...payload },
      timeoutMs: API_TIMEOUT_MS,
      signal: options.signal,
    })
  }

  async function send (chatId, text) {
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    const content = clip(payload, MAX_MESSAGE_LENGTH)
    if (!content.trim()) throw new Error('discord send 未发送：正文为空')
    try {
      await createMessage(chatId, { content })
      rememberParticipated(chatId)
    } catch (error) {
      throw classifySendError(error, 'send')
    }
  }

  /**
   * 按钮消息：components 每行最多 5 个、总计最多 25 个，custom_id 原样回传引擎 token。
   * 错误分类与 send 一致。
   */
  async function sendChoices (chatId, text, buttons) {
    if (!Array.isArray(buttons) || buttons.length === 0) {
      throw new Error('discord sendChoices 至少需要一个按钮')
    }
    if (buttons.length > MAX_BUTTONS) {
      throw new Error(`discord sendChoices 最多 ${MAX_BUTTONS} 个按钮`)
    }
    const cells = buttons.map((button, index) => {
      const label = typeof button?.label === 'string' ? button.label.trim() : ''
      const customId = typeof button?.token === 'string' ? button.token : ''
      if (!label) throw new Error(`discord sendChoices 第 ${index + 1} 个按钮缺少 label`)
      if (!customId) throw new Error(`discord sendChoices 第 ${index + 1} 个按钮缺少 token`)
      if (customId.length > MAX_CUSTOM_ID) {
        throw new Error(`discord sendChoices 第 ${index + 1} 个按钮 token 超过 ${MAX_CUSTOM_ID} 字符（平台硬限制）`)
      }
      return { type: 2, style: 1, label: clip(label, MAX_BUTTON_LABEL), custom_id: customId }
    })
    const components = []
    for (let index = 0; index < cells.length; index += BUTTONS_PER_ROW) {
      components.push({ type: 1, components: cells.slice(index, index + BUTTONS_PER_ROW) })
    }
    const content = clip(typeof text === 'string' ? text : String(text ?? ''), MAX_MESSAGE_LENGTH)
    try {
      await createMessage(chatId, { content, components }, { action: 'sendChoices' })
      rememberParticipated(chatId)
    } catch (error) {
      throw classifySendError(error, 'sendChoices')
    }
  }

  /**
   * 发文件：multipart/form-data（payload_json + files[0]）→ /channels/{id}/messages。
   * ≤20MB；400/403/429 → DeliveryRejected，5xx/网络 → 送达未知。
   */
  async function sendFile (chatId, file, signal) {
    const channel = assertChannelId(chatId, 'sendFile')
    const bytes = toBytes(file?.data)
    if (!bytes || bytes.length === 0) throw new Error('discord sendFile 未发送：文件内容为空')
    if (bytes.length > MAX_FILE_BYTES) {
      throw new Error(`discord sendFile 未发送：文件超过 ${MAX_FILE_BYTES / 1024 / 1024} MiB 上限`)
    }
    if (signal?.aborted) throw new Error('discord sendFile 已取消')
    const name = sanitizeFileName(file?.name) || 'file'
    const form = new FormData()
    form.append('payload_json', JSON.stringify({ allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: name }] }))
    // 复制一份字节再交给 Blob：调用方之后改原 buffer 不影响在途上传
    form.append('files[0]', new Blob([bytes.slice()], { type: 'application/octet-stream' }), name)
    const timeoutSignal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    const combined = [timeoutSignal, signal, lifecycle?.signal].filter((item) => item instanceof AbortSignal)
    let response
    try {
      response = await doFetch(new URL(messagePath(channel), API_BASE), {
        method: 'POST',
        // 不能手动设置 content-type：multipart 的 boundary 由 FormData 自动生成
        headers: { authorization: `Bot ${token}`, 'user-agent': USER_AGENT },
        body: form,
        redirect: 'error',
        signal: combined.length > 1 ? AbortSignal.any(combined) : combined[0],
      })
    } catch (error) {
      throw classifySendError(new DiscordApiError('sendFile', {
        network: true,
        timeout: timeoutSignal.aborted,
        aborted: signal?.aborted === true,
        description: '网络请求失败',
        cause: sanitizeCause(error),
      }), 'sendFile')
    }
    const { data } = await readResponseData(response)
    if (response?.ok !== true) {
      throw classifySendError(new DiscordApiError('sendFile', {
        status: Number(response?.status) || 0,
        providerCode: readProviderCode(data),
        description: truncate(redact(typeof data?.message === 'string' ? data.message : ''), MAX_ERROR_LENGTH),
        retryAfterMs: readRetryAfterMs(data, response),
      }), 'sendFile')
    }
    rememberParticipated(chatId)
  }

  /** typing 状态：纯提示，失败只记日志，不影响 agent 回复。 */
  async function sendAction (chatId, action = 'typing') {
    if (action !== 'typing') return
    let channel
    try {
      channel = snowflake(chatId, 'channel')
    } catch (error) {
      safeLog(`[discord] typing 状态跳过（chatId 无效）：${describe(error)}`)
      return
    }
    try {
      await apiRequest(`channels/${channel}/typing`, { method: 'POST', timeoutMs: API_TIMEOUT_MS, retry429: false })
    } catch (error) {
      safeLog(`[discord] typing 状态发送失败（忽略）：${describe(error)}`)
    }
  }

  /**
   * 状态表情：success/ended → 👍、error → 👎、waiting → 🤔、其它 → 👀。
   * interaction 伪消息无法加表情，直接跳过；失败只记日志。
   */
  async function addStatusReaction (message, state) {
    if (!message || typeof message !== 'object') return
    const messageId = String(message.messageId ?? '')
    if (!messageId || messageId.startsWith('interaction:')) return
    const emoji = (state === 'success' || state === 'ended')
      ? '👍'
      : state === 'error'
        ? '👎'
        : state === 'waiting'
          ? '🤔'
          : '👀'
    let channel
    try {
      channel = snowflake(message.chatId, 'channel')
      snowflake(messageId, 'message')
    } catch (error) {
      safeLog(`[discord] 状态表情跳过（id 无效）：${describe(error)}`)
      return
    }
    try {
      await apiRequest(`channels/${channel}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`, {
        method: 'PUT',
        timeoutMs: API_TIMEOUT_MS,
        retry429: false,
      })
    } catch (error) {
      safeLog(`[discord] 状态表情发送失败（忽略）：${describe(error)}`)
      return
    }
    return emoji
  }

  // —— 网关 ——

  function clearHeartbeat () {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  function clearReconnectTimer () {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  function clearTimers () {
    clearHeartbeat()
    clearReconnectTimer()
  }

  function sendFrame (socket, payload) {
    try {
      socket.send(JSON.stringify(payload))
      return true
    } catch (error) {
      safeLog(`[discord] 发送网关帧失败：${describe(error)}`)
      return false
    }
  }

  /** 心跳：按 Hello 的 interval 发 op1；上一拍未收到 op11 就 close(4000) 让上层重连。 */
  function startHeartbeat (intervalMs, socket, socketGeneration) {
    clearHeartbeat()
    heartbeatAcked = true
    // 官方 heartbeat_interval 约 41250ms；上限只用来挡住异常的 0/负值造成忙循环（离线测试会注入小间隔）
    const interval = Math.max(10, Math.floor(intervalMs))
    const beat = () => {
      if (!lifecycle || lifecycle.stopped || socketGeneration !== generation || ws !== socket) return
      if (!heartbeatAcked) {
        safeLog('[discord] 心跳未收到 ACK，关闭连接重连')
        try { socket.close(4000, 'heartbeat timeout') } catch { /* 已关闭：忽略 */ }
        return
      }
      heartbeatAcked = false
      sendFrame(socket, { op: 1, d: sequence })
      heartbeatTimer = setTimeout(beat, interval)
    }
    heartbeatTimer = setTimeout(beat, interval)
  }

  function gatewayCloseError (code) {
    if (code === 4004) {
      return Object.assign(new Error('Discord Bot Token 无效或已重置，请重新填写。'), { code: 'discord-401' })
    }
    if (code === 4013 || code === 4014) {
      return Object.assign(new Error('Discord Gateway Intents 配置不正确：请在 Developer Portal 的 Bot 页开启 Message Server Members / Message Content Intent。'), { code: 'discord-intents' })
    }
    return Object.assign(new Error(`Discord Gateway 关闭（code ${code || '未知'}）`), { code: 'discord-gateway-closed' })
  }

  function fatalGatewayError (error) {
    const code = error?.code
    return code === 'discord-401' || code === 'discord-intents'
  }

  function abortedError () {
    return Object.assign(new Error('Discord 连接已停止'), { name: 'AbortError', code: 'discord-stopped' })
  }

  /** 处理一条 Gateway 帧（hello/心跳/READY/事件）。 */
  async function receiveFrame (packet, context) {
    const { socket, socketGeneration, finish, resumeRequested } = context
    if (!packet || typeof packet !== 'object') return
    if (Number.isSafeInteger(packet.s)) {
      sequence = packet.s
      persistCursor(false)
    }
    switch (packet.op) {
      case 10: {
        // Hello：先起心跳，再 Identify（或 Resume）
        const interval = Number(packet.d?.heartbeat_interval)
        if (!Number.isFinite(interval) || interval < 10) {
          try { socket.close(4000, 'invalid heartbeat interval') } catch { /* 忽略 */ }
          return
        }
        startHeartbeat(interval, socket, socketGeneration)
        if (resumeRequested && sessionId && sequence !== null) {
          sendFrame(socket, { op: 6, d: { token, session_id: sessionId, seq: sequence } })
          safeLog('[discord] 已收到 Hello，发送 resume')
        } else {
          sendFrame(socket, {
            op: 2,
            d: {
              token,
              intents: INTENTS,
              properties: { os: process.platform, browser: 'dsh-im', device: 'dsh-im' },
            },
          })
          safeLog('[discord] 已收到 Hello，发送 identify')
        }
        state = 'handshaking'
        return
      }
      case 11:
        heartbeatAcked = true
        return
      case 1:
        // 服务端要求立即心跳
        sendFrame(socket, { op: 1, d: sequence })
        return
      case 7:
        safeLog('[discord] 网关要求重连')
        try { socket.close(4000, 'reconnect') } catch { /* 忽略 */ }
        return
      case 9:
        // invalid session：d !== true 时清游标，避免拿失效 session 反复 resume
        if (packet.d !== true) clearCursor()
        safeLog('[discord] 网关会话失效，重新 identify')
        try { socket.close(4000, 'invalid session') } catch { /* 忽略 */ }
        return
      case 0:
        break
      default:
        return
    }
    if (packet.t === 'READY' || packet.t === 'RESUMED') {
      if (packet.t === 'READY') {
        sessionId = typeof packet.d?.session_id === 'string' ? packet.d.session_id : ''
        resumeUrl = typeof packet.d?.resume_gateway_url === 'string' ? packet.d.resume_gateway_url : ''
        if (!botId && packet.d?.user?.id !== undefined) botId = String(packet.d.user.id)
        persistCursor(true)
      }
      readyOnce = true
      reconnectAttempt = 0
      clearReconnectTimer()
      state = 'running'
      lastError = ''
      safeLog(packet.t === 'READY' ? '[discord] Gateway 已连接' : '[discord] Gateway 已恢复')
      finish()
      return
    }
    if (packet.t === 'GUILD_CREATE') {
      for (const channel of [...(Array.isArray(packet.d?.channels) ? packet.d.channels : []), ...(Array.isArray(packet.d?.threads) ? packet.d.threads : [])]) {
        rememberChannel(channel)
      }
      return
    }
    if (packet.t === 'CHANNEL_CREATE' || packet.t === 'CHANNEL_UPDATE'
      || packet.t === 'THREAD_CREATE' || packet.t === 'THREAD_UPDATE') {
      rememberChannel(packet.d)
      return
    }
    if (packet.t === 'THREAD_LIST_SYNC') {
      for (const thread of Array.isArray(packet.d?.threads) ? packet.d.threads : []) rememberChannel(thread)
      return
    }
    if (packet.t === 'CHANNEL_DELETE' || packet.t === 'THREAD_DELETE') {
      if (packet.d?.id !== undefined && packet.d?.id !== null) channels.delete(String(packet.d.id))
      return
    }
    if (packet.t === 'MESSAGE_CREATE') {
      inboundQueue = inboundQueue
        .then(() => handleMessage(packet.d))
        .catch((error) => safeLog(`[discord] 消息处理异常：${describe(error)}`))
      return
    }
    if (packet.t === 'INTERACTION_CREATE') {
      inboundQueue = inboundQueue
        .then(() => handleInteraction(packet.d))
        .catch((error) => safeLog(`[discord] 交互处理异常：${describe(error)}`))
    }
  }

  function closeSocket (code, reason) {
    const socket = ws
    ws = undefined
    if (!socket) return
    try { socket.close(code, reason) } catch { /* 已关闭：忽略 */ }
  }

  /**
   * 建立一条 Gateway 连接，返回的 Promise 在 READY/RESUMED 时 resolve，
   * 在关闭/握手失败时 reject（close 处理里负责安排重连）。
   */
  function openSocket (resumeRequested) {
    return new Promise((resolve, reject) => {
      const socketGeneration = ++generation
      let targetUrl
      try {
        targetUrl = resumeRequested && resumeUrl ? normalizeGatewayUrl(resumeUrl) : gatewayBase
      } catch (error) {
        reject(error)
        return
      }
      let socket
      try {
        socket = new WebSocketCtor(targetUrl)
      } catch (error) {
        reject(new Error(`Discord Gateway 连接创建失败：${describe(error)}`))
        return
      }
      ws = socket
      state = 'connecting'
      let settled = false
      const finish = (error) => {
        if (settled || socketGeneration !== generation) return
        settled = true
        if (error) reject(error)
        else resolve()
      }
      const current = () => !lifecycle?.stopped && socketGeneration === generation && ws === socket
      socket.onopen = () => {
        if (current()) state = 'handshaking'
      }
      socket.onmessage = (event) => {
        if (!current()) return
        let packet
        try {
          packet = JSON.parse(String(event?.data ?? ''))
        } catch {
          safeLog('[discord] 忽略无法解析的 Gateway 帧')
          return
        }
        receiveFrame(packet, { socket, socketGeneration, finish, resumeRequested }).catch((error) => {
          if (current()) safeLog(`[discord] 网关帧处理失败：${describe(error)}`)
        })
      }
      socket.onerror = () => {
        if (current()) safeLog('[discord] Gateway WebSocket 错误（等待关闭事件）')
      }
      socket.onclose = (event) => {
        const stale = socketGeneration !== generation
        if (ws === socket) ws = undefined
        clearHeartbeat()
        if (stale) {
          finish(abortedError())
          return
        }
        persistCursor(true)
        const code = Number(event?.code) || 0
        const error = gatewayCloseError(code)
        if (!lifecycle || lifecycle.stopped) {
          finish(abortedError())
          return
        }
        lastError = describe(error)
        if (fatalGatewayError(error)) {
          state = 'error'
          readyOnce = false
          safeLog(`[discord] 连接终止：${lastError}`)
          finish(error)
          return
        }
        state = readyOnce ? 'disconnected' : 'connecting'
        safeLog(`[discord] ${lastError}`)
        finish(error)
        scheduleReconnect()
      }
    })
  }

  function scheduleReconnect () {
    if (!lifecycle || lifecycle.stopped || reconnectTimer) return
    const waitMs = RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)]
    reconnectAttempt += 1
    state = 'reconnecting'
    safeLog(`[discord] ${waitMs / 1000}s 后重连（第 ${reconnectAttempt} 次）`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!lifecycle || lifecycle.stopped) return
      connect(Boolean(sessionId)).catch((error) => {
        if (!lifecycle || lifecycle.stopped || fatalGatewayError(error)) return
        safeLog(`[discord] 重连失败：${describe(error)}`)
        scheduleReconnect()
      })
    }, waitMs)
  }

  /** 打开一次连接并等 READY/RESUMED；超时则主动关闭，避免悬挂。 */
  async function connect (resumeRequested) {
    let timedOut = false
    let timer
    try {
      await Promise.race([
        openSocket(resumeRequested),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            reject(new Error('Discord Gateway 未在时限内就绪'))
          }, GATEWAY_CONNECT_TIMEOUT_MS)
        }),
      ])
    } catch (error) {
      if (timedOut) closeSocket(4000, 'handshake timeout')
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  // —— 诊断 ——

  function classifyProbeError (error) {
    if (!(error instanceof DiscordApiError)) return { status: 'unverified', reason: 'unknown-error' }
    if (error.aborted) return { status: 'unverified', reason: 'aborted' }
    if (error.timeout) return { status: 'unverified', reason: 'timeout' }
    if (error.network) return { status: 'unverified', reason: 'network-error' }
    if (error.status === 401) return { status: 'failed', reason: 'unauthorized' }
    if (error.status === 403) return { status: 'failed', reason: 'forbidden' }
    if (error.status === 404) return { status: 'failed', reason: 'not-found' }
    if (error.status === 429) return { status: 'failed', reason: 'rate-limited' }
    return { status: 'failed', reason: 'rejected' }
  }

  /**
   * 只读诊断：GET /users/@me + GET /gateway/bot，不建 WebSocket、不发消息。
   * reason 只用稳定原因码，不回平台正文，也不回 Gateway URL。
   */
  async function probe (signal) {
    const checks = []
    if (!token) {
      checks.push({ id: 'bot', status: 'failed', reason: 'missing-token' })
      checks.push({ id: 'gateway', status: 'unverified', reason: 'missing-token' })
      return checks
    }
    if (signal?.aborted) {
      checks.push({ id: 'bot', status: 'unverified', reason: 'aborted' })
      checks.push({ id: 'gateway', status: 'unverified', reason: 'aborted' })
      return checks
    }
    const botStart = Date.now()
    let me
    try {
      me = await apiRequest('users/@me', {
        timeoutMs: PROBE_TIMEOUT_MS,
        signal,
        retry429: false,
        ignoreLifecycle: true,
      })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'bot', status: verdict.status, durationMs: Date.now() - botStart, reason: verdict.reason })
      checks.push({ id: 'gateway', status: 'unverified', reason: 'bot-unavailable' })
      return checks
    }
    if (!me || typeof me !== 'object' || me.id === undefined || me.bot !== true) {
      checks.push({ id: 'bot', status: 'failed', durationMs: Date.now() - botStart, reason: 'invalid-response' })
      checks.push({ id: 'gateway', status: 'unverified', reason: 'bot-unavailable' })
      return checks
    }
    botId = String(me.id)
    checks.push({ id: 'bot', status: 'passed', durationMs: Date.now() - botStart })

    const gatewayStart = Date.now()
    try {
      const gateway = await apiRequest('gateway/bot', {
        timeoutMs: PROBE_TIMEOUT_MS,
        signal,
        retry429: false,
        ignoreLifecycle: true,
      })
      try {
        normalizeGatewayUrl(gateway?.url)
      } catch {
        checks.push({ id: 'gateway', status: 'failed', durationMs: Date.now() - gatewayStart, reason: 'invalid-response' })
        return checks
      }
      checks.push({ id: 'gateway', status: 'passed', durationMs: Date.now() - gatewayStart })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'gateway', status: verdict.status, durationMs: Date.now() - gatewayStart, reason: verdict.reason })
    }
    return checks
  }

  // —— 生命周期 ——

  async function doStart () {
    clearTimers()
    closeSocket(1000, 'restart')
    state = 'starting'
    lastError = ''
    readyOnce = false
    reconnectAttempt = 0
    const controller = new AbortController()
    lifecycle = { stopped: false, controller, signal: controller.signal }
    try {
      // 先只读确认 token 与网关地址：凭据错误要让 manager 立刻看到
      const [me, gateway] = await Promise.all([
        apiRequest('users/@me', { timeoutMs: API_TIMEOUT_MS }),
        apiRequest('gateway/bot', { timeoutMs: API_TIMEOUT_MS }),
      ])
      if (!me || typeof me !== 'object' || me.id === undefined || me.bot !== true) {
        throw new Error('Discord Token 不属于机器人账号')
      }
      botId = String(me.id)
      gatewayBase = normalizeGatewayUrl(gateway?.url)
    } catch (error) {
      state = 'error'
      lastError = describe(error)
      throw new Error(lastError)
    }
    if (!lifecycle || lifecycle.stopped) return

    const canResume = Boolean(sessionId && resumeUrl && sequence !== null)
    let connected = false
    try {
      await connect(canResume)
      connected = true
    } catch (error) {
      if (!lifecycle || lifecycle.stopped) return
      if (fatalGatewayError(error)) {
        state = 'error'
        lastError = describe(error)
        throw new Error(lastError)
      }
      if (canResume) {
        // 断点续连失败：清掉失效游标，用 Identify 重开
        safeLog('[discord] 断点续连失败，改为重新 identify')
        clearCursor()
        try {
          await connect(false)
          connected = true
        } catch (retryError) {
          error = retryError
        }
      }
      if (!connected) {
        if (fatalGatewayError(error)) {
          state = 'error'
          lastError = describe(error)
          throw new Error(lastError)
        }
        state = 'reconnecting'
        lastError = describe(error)
        safeLog(`[discord] 启动时网关未就绪，将自动重连：${lastError}`)
        scheduleReconnect()
      }
    }
  }

  async function start () {
    if (['running', 'connecting', 'handshaking', 'reconnecting', 'disconnected'].includes(state)) return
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
    clearTimers()
    generation += 1
    closeSocket(1000, 'stopped')
    persistCursor(true)
    lifecycle = null
    readyOnce = false
    if (state !== 'idle') state = 'stopped'
  }

  function statusText () {
    if (state === 'running') return '已连接'
    if (state === 'starting' || state === 'connecting' || state === 'handshaking') return '连接中'
    if (state === 'reconnecting') return lastError ? `重连中：${lastError}` : '重连中'
    if (state === 'disconnected') return lastError ? `已断开：${lastError}` : '已断开'
    if (state === 'error') return `错误：${lastError || '连接失败'}`
    if (state === 'stopped') return '已停止'
    return '未启动'
  }

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'discord',
    platform: 'discord',
    label: typeof label === 'string' && label ? label : PLATFORM_LABEL,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    start,
    stop,
    status: statusText,
    setMessageHandler (next) {
      handler = typeof next === 'function' ? next : undefined
    },
    send,
    sendChoices,
    sendFile,
    sendAction,
    addStatusReaction,
    // Discord typing 状态约 10s 消失，心跳间隔留余量
    typingIntervalMs: 8_000,
    canDeliverDeferred () {
      return state === 'running'
    },
    probe,
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
