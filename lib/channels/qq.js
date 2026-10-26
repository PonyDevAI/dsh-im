// dsh-im · QQ 渠道适配器（M3）
//
// 职责边界：只做「连接 QQ 开放平台机器人 + 收发消息」——AccessToken 管理、官方 WebSocket
// 网关（hello / identify / heartbeat / 重连）、入站归一化（C2C / 群 @ / 引用 / 附件）、
// 出站（markdown 优先、纯文本降级、文件上传）、只读诊断。准入、会话、队列、投递、审批全在 engine。
//
// 安全约定：config.appSecret 与运行时 access token 只存在于内存。任何进入日志、错误 message、
// status 字符串、probe 结果的文本都先过 redact()：appSecret / access token → ***，
// 任何 wss:// 地址（网关签名票据）→ wss://***。
//
// 协议依据（只读参考实现 @michengai/dsh-im-connect/src/channels/qq.ts + qq-markdown.ts）：
// - AccessToken：POST https://bots.qq.com/app/getAppAccessToken { appId, clientSecret }
// - 网关：GET https://api.sgroup.qq.com/gateway → { url: 'wss://...' }
// - WS：op10 hello(heartbeat_interval) → op2 identify(token/intents/shard) → READY；
//   客户端按 interval 发 op1 心跳（d = 最近序列号）；op7 要求重连、op9 会话失效。
// - 发送：POST /v2/groups/{group_openid}/messages 或 /v2/users/{user_openid}/messages，
//   被动回复必须带最近一条入站消息的 msg_id（窗口 5 分钟），msg_seq 同一 msg_id 内递增。
// - markdown：msg_type=2 + markdown.content；被拒（err_code 50055/50056/50057）后永久降纯文本。
import {
  DeliveryRejected,
  MAX_INPUT_FILES,
  MAX_INPUT_FILES_BYTES,
  assertAdapter,
} from './contract.js'
import { CHANNEL_META } from './registry.js'

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const API_BASE = 'https://api.sgroup.qq.com'
const GATEWAY_PATH = '/gateway'
// 群聊 C2C 消息事件 intent（官方 GROUP_AND_C2C_EVENT，1 << 25）。
const GROUP_AND_C2C_INTENT = 1 << 25
// 单 shard 机器人固定 [0, 1]（官方文档：未分片传 [0,1]）。
const SHARD = [0, 1]

// —— 关键魔法值与依据 ——
// AccessToken 提前 5 分钟刷新（官方 expires_in 默认 7200s）。WebSocket 靠心跳可长期在线，
// 不主动刷新会在 token 过期后让所有 HTTP 调用（发送/重连）连续 401。
const TOKEN_REFRESH_AHEAD_MS = 5 * 60_000
// 被动回复窗口：官方规定回复最近一条消息需在 5 分钟内（msg_id 过期后必须让用户重发）。
const PASSIVE_REPLY_WINDOW_MS = 5 * 60_000
// 断线重连指数退避：3s 起、翻倍、封顶 60s（与 im-connect 一致；抖动恢复通常只需几秒）。
const RECONNECT_BASE_MS = 3_000
const RECONNECT_MAX_MS = 60_000
// READY 后稳定 60s 才把重连计数归零：避免「连上即断」的坏节点把退避永久保持在 3s。
const READY_STABLE_MS = 60_000
// 普通 API 调用超时（发送/网关）。超时属于「送达未知」，绝不自动重发。
const API_TIMEOUT_MS = 30_000
// 文件上传超时：20MB base64 在移动网络下可能较慢，给足 120s。
const UPLOAD_TIMEOUT_MS = 120_000
// 诊断是设置页交互，10s 内必须给结论。
const PROBE_TIMEOUT_MS = 10_000
// 入站附件下载超时。
const MEDIA_TIMEOUT_MS = 30_000
// QQ 附件上限：单条消息附件累计 ≤ 20 MiB（与宿主文件输入上限对齐）。
const MAX_ATTACHMENT_COUNT = MAX_INPUT_FILES
const MAX_ATTACHMENT_BYTES = MAX_INPUT_FILES_BYTES
// 发送文本上限（QQ markdown 2000 码点；registry 是唯一事实源）。
const MAX_MESSAGE_LENGTH = CHANNEL_META?.qq?.maxMessageLength ?? 2000
const PLATFORM_LABEL = CHANNEL_META?.qq?.label ?? 'QQ'
// 错误摘要 / 日志截断：避免把平台长正文（可能含签名 URL / 用户内容）写进状态和日志。
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500
// markdown 不可用（内容非法 / 未开通 / 模板冲突）的官方 err_code；只有这几种允许降级重发。
const MARKDOWN_FALLBACK_CODES = new Set([50055, 50056, 50057])
// QQ 官方富媒体 CDN 主机白名单：入站附件只从这些域名下载，绝不信任任意 url。
const TRUSTED_MEDIA_HOSTS = new Set(['multimedia.nt.qq.com', 'multimedia.nt.qq.com.cn', 'gchat.qpic.cn'])
// 引用展开预算：防止 msg_elements 引用链把一条消息撑爆。
const MAX_QUOTE_ELEMENTS = 20
const MAX_QUOTE_CHARS = 2_000
const MAX_QUOTE_AUTHOR = 80
// 被动回复目标缓存上限（按 chatId），防止长期运行无限增长。
const MAX_TARGETS = 500
// 单条消息最多 4 个附件（与 MAX_INPUT_FILES 一致），超出的忽略并提示。

/**
 * QQ 开放平台调用失败。所有字段都是本地确定的，message 在构造时已脱敏。
 * 不导出：宿主只看 send 抛出的 DeliveryRejected / Error。
 */
class QqApiError extends Error {
  constructor (action, info = {}) {
    const statusPart = info.status ? ` HTTP ${info.status}` : ''
    const codePart = info.errCode !== undefined ? ` err_code=${info.errCode}` : ''
    const detailPart = info.description ? ` ${info.description}` : ''
    super(`${action}${statusPart}${codePart}${detailPart}`.trim())
    this.name = 'QqApiError'
    this.action = action
    this.status = Number.isFinite(info.status) ? info.status : 0
    this.errCode = Number.isFinite(info.errCode) ? info.errCode : undefined
    this.description = info.description || ''
    this.retryAfterMs = Number.isFinite(info.retryAfterMs) ? info.retryAfterMs : 0
    this.network = Boolean(info.network)
    this.timeout = Boolean(info.timeout)
    this.aborted = Boolean(info.aborted)
    if (info.cause !== undefined) this.cause = info.cause
  }
}

/** 按码点截断（避免把 emoji 的代理对切一半）。 */
function sliceCodepoints (text, max) {
  const value = String(text ?? '')
  const points = Array.from(value)
  return points.length <= max ? value : points.slice(0, max).join('')
}

/** 统一换行，保留多行结构。 */
function normalizeNewlines (text) {
  return String(text ?? '').replace(/\x0d\n?/g, '\n')
}

/**
 * 入站正文清洗：去掉 QQ 的 <@!123> mention 标记和开头的 "@bot "，
 * 让群里 @ 机器人后发送的命令能直接被 engine 解析。
 */
function cleanQqText (content) {
  return normalizeNewlines(content)
    .replace(/<@!?\w+>/g, '')
    .replace(/^\s*@\S+\s+/, '')
    .trim()
}

/**
 * 仅展开「完整的单条引用包装」；多条顶层消息（聊天记录/合并转发）原样保留，
 * 避免把后续正文当模板静默丢掉。
 */
function directQuoteText (content) {
  const text = normalizeNewlines(content).trim()
  if (/\n=== 消息 \d+ ===(?:\n|$)/.test(text)) return text
  const match = /^=== 消息 1 ===\n\[消息内容\][ \t]?([\s\S]*?)\n\[消息类型\][ \t]*引用消息[ \t]*(?:\n\[关联消息\](?:\n|$)|$)/.exec(text)
  return match ? (match[1] ?? '').trim() : text
}

/**
 * 把 msg_elements 里的引用展开成文本前缀，格式 `[引用 作者: 内容]`。
 * 引用是用户原文：不做 @ 清洗，只做换行归一与预算截断。
 */
function extractQuoteText (elements) {
  if (!Array.isArray(elements) || elements.length === 0) return ''
  const rendered = []
  let used = 0
  for (const element of elements.slice(0, MAX_QUOTE_ELEMENTS)) {
    if (!element || typeof element !== 'object') continue
    let content = typeof element.content === 'string' ? directQuoteText(element.content) : ''
    if (!content && Array.isArray(element.attachments) && element.attachments.length > 0) {
      const names = element.attachments
        .slice(0, MAX_QUOTE_ELEMENTS)
        .map((item) => {
          const name = sanitizeFileName(item?.filename)
          if (name) return name
          return /^image\//i.test(String(item?.content_type ?? '')) ? '图片' : '文件'
        })
        .join(', ')
      content = `[${names}]`
    }
    if (!content) content = '（无文字）'
    const authorName = typeof element.author?.username === 'string' && element.author.username
      ? ` ${sliceCodepoints(normalizeNewlines(element.author.username).trim(), MAX_QUOTE_AUTHOR)}`
      : ''
    const prefix = `[引用${authorName}: `
    const room = MAX_QUOTE_CHARS - used - prefix.length - 1
    if (room <= 8) {
      rendered.push('[引用内容过长，已截断]')
      break
    }
    const body = sliceCodepoints(content, room)
    rendered.push(`${prefix}${body}]`)
    used += prefix.length + body.length + 1 + 2
    if (used >= MAX_QUOTE_CHARS) {
      if (body.length < Array.from(content).length) rendered.push('[引用内容过长，已截断]')
      break
    }
  }
  return sliceCodepoints(rendered.join('\n\n'), MAX_QUOTE_CHARS)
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
  const type = value.trim().toLowerCase()
  return /^[a-z][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(type) ? type : ''
}

/** 从失败响应体读取官方 err_code（只认 err_code / code；不把系统 error.code 当业务码）。 */
function readErrCode (data) {
  if (!data || typeof data !== 'object') return undefined
  const raw = data.err_code ?? data.code
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return Number(raw)
  return undefined
}

// —— QQ markdown 方言（移植 qq-markdown.ts，只保留发送/降级所需部分）——

const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_SEPARATOR = /^\s*\|[\s:|-]+\|\s*$/
const CODE_FENCE = /^\s{0,3}```/
const DEEP_HEADING = /^(\s{0,3})#{3,6}/

function tableCells (line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim())
}

/** 管道表格在 QQ markdown 里渲染不可靠，降级成列表（纯文本兜底时用）。 */
function convertQqTables (text) {
  const lines = String(text ?? '').split('\n')
  const out = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const next = lines[index + 1] ?? ''
    if (TABLE_ROW.test(line) && TABLE_SEPARATOR.test(next)) {
      const headers = tableCells(line)
      out.push(`- ${headers[0] ?? ''}`)
      let row = index + 2
      while (row < lines.length && TABLE_ROW.test(lines[row] ?? '')) {
        const cells = tableCells(lines[row] ?? '')
        const rest = cells
          .slice(1)
          .map((cell, column) => (headers[column + 1] ? `${headers[column + 1]}：${cell}` : cell))
          .join('；')
        out.push(`  · ${cells[0] ?? ''}${rest ? `（${rest}）` : ''}`)
        row += 1
      }
      index = row - 1
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 整理成 QQ 能渲染的 markdown：去掉代码围栏、三级及更深标题收成 ##，表格保持。 */
function prepareQqMarkdown (text) {
  const lines = normalizeNewlines(text).split('\n')
  const out = []
  const prose = []
  let inCode = false
  const flush = () => {
    if (!prose.length) return
    out.push(prose.splice(0).map((line) => line.replace(DEEP_HEADING, '$1##')).join('\n'))
  }
  for (const line of lines) {
    if (CODE_FENCE.test(line)) {
      flush()
      inCode = !inCode
      continue
    }
    if (inCode) {
      flush()
      out.push(line)
      continue
    }
    prose.push(line)
  }
  flush()
  return out.join('\n')
}

/** markdown 被拒后的纯文本兜底：去标记、表格先降级。 */
function toQqPlainText (text) {
  return convertQqTables(text ?? '')
    .replace(/^[ \t]*```[^\n]*\n?/gm, '')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1（$2）')
}

/** 只有 markdown 内容无效/未开通/模板冲突时才允许降级重发，其它错误不能重发。 */
function isMarkdownRejection (error) {
  return error instanceof QqApiError && MARKDOWN_FALLBACK_CODES.has(error.errCode)
}

// —— 出站文件类型判定（先看魔数，再看扩展名；文件可能被改名）——

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
const VIDEO_EXTENSIONS = new Set(['.mp4'])

function matchesBytes (data, offset, bytes) {
  if (data.length < offset + bytes.length) return false
  return bytes.every((byte, index) => data[offset + index] === byte)
}

function matchesAscii (data, offset, text) {
  if (data.length < offset + text.length) return false
  for (let index = 0; index < text.length; index += 1) {
    if (data[offset + index] !== text.charCodeAt(index)) return false
  }
  return true
}

function looksLikeImage (data) {
  return matchesBytes(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    || matchesBytes(data, 0, [0xff, 0xd8, 0xff])
    || matchesAscii(data, 0, 'GIF87a') || matchesAscii(data, 0, 'GIF89a')
    || (matchesAscii(data, 0, 'RIFF') && matchesAscii(data, 8, 'WEBP'))
}

/** QQ 富媒体上传 file_type：1 图片、2 视频、4 文件。 */
function qqUploadFileType (name, data) {
  if (looksLikeImage(data)) return 1
  if (matchesAscii(data, 4, 'ftyp')) return 2
  const dot = name.lastIndexOf('.')
  const extension = dot < 0 ? '' : name.slice(dot).toLowerCase()
  if (IMAGE_EXTENSIONS.has(extension)) return 1
  if (VIDEO_EXTENSIONS.has(extension)) return 2
  return 4
}

/** 把各种二进制输入统一成 Uint8Array（宿主/引擎可能传 Buffer 或 ArrayBuffer）。 */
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
 * 创建 QQ 渠道适配器。
 *
 * @param {object} options
 * @param {string} [options.accountId] 账号实例 id（telegram_xxx 同款 <platform>_<hash>）
 * @param {string} [options.label] 展示名
 * @param {{ appId?: string, appSecret?: string }} [options.config] 宿主已从凭据库解出的明文
 * @param {string} [options.cursorDir] M3 未使用（被动回复窗口是内存态，重启即失效），保留签名一致性
 * @param {(line: string) => void} [options.log]
 * @param {typeof fetch} [options.fetchImpl] 测试注入
 * @param {typeof WebSocket} [options.WebSocketImpl] 测试注入（默认 Node 内置 WebSocket）
 * @param {() => number} [options.now] 时钟注入（仅测试用于验证 token 提前刷新）
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createQqChannel (options = {}) {
  const { accountId, label, config, log, fetchImpl, WebSocketImpl, now: nowImpl } = options || {}
  const appId = typeof config?.appId === 'string' ? config.appId.trim() : ''
  const appSecret = typeof config?.appSecret === 'string' ? config.appSecret.trim() : ''
  if (!appId || !appSecret) throw new Error('QQ 渠道缺少 config.appId / config.appSecret，无法创建适配器')
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('当前运行环境没有 fetch，QQ 渠道不可用')
  const WebSocketCtor = typeof WebSocketImpl === 'function' ? WebSocketImpl : globalThis.WebSocket
  if (typeof WebSocketCtor !== 'function') throw new Error('当前运行环境没有 WebSocket，QQ 渠道不可用')
  const notify = typeof log === 'function' ? log : () => {}
  const now = typeof nowImpl === 'function' ? nowImpl : Date.now

  // —— 运行时状态 ——
  let state = 'idle' // idle | starting | connecting | handshaking | authenticating | running | reconnecting | disconnected | stopped | error
  let lifecycle = null // { stopped: boolean, controller: AbortController, signal: AbortSignal }
  let ws
  let heartbeatTimer
  let reconnectTimer
  let stableTimer
  let reconnectAttempts = 0
  let seq = null
  let accessToken = ''
  let tokenExpireAt = 0
  let tokenTask = null
  let markdownDisabled = false
  let lastError = ''
  let handler
  let startTask = null
  let inboundQueue = Promise.resolve()
  /** @type {Map<string, { kind: 'dm'|'group', lastMsgId?: string, lastMsgAt: number, seq: number }>} */
  const targets = new Map()

  // —— 脱敏 / 日志 ——

  /** 抹掉 appSecret、access token、QQBot 凭据串与所有 wss/ws 地址（网关票据）。 */
  function redact (text) {
    let out = typeof text === 'string' ? text : String(text ?? '')
    for (const secret of [appSecret, accessToken]) {
      if (secret) out = out.split(secret).join('***')
    }
    out = out.replace(/wss?:\/\/[^\s"'<>)\]]+/gi, 'wss://***')
    out = out.replace(/QQBot\s+[A-Za-z0-9._~+/=-]{8,}/g, 'QQBot ***')
    out = out.replace(/((?:access_token|clientSecret|appSecret)\\?"?\s*[:=]\s*\\?"?)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
    return out
  }

  function truncate (text, limit) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim()
    return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
  }

  /** 统一的错误摘要：脱敏 + 单行 + 截断，可直接进日志 / status。 */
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

  // —— 响应解析 / 请求 ——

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

  /** 解析限流等待时间：优先 retry-after 响应头（秒），兼容 body 里的 retry_after。 */
  function readRetryAfterMs (response, data) {
    const header = response?.headers?.get?.('retry-after')
    const fromHeader = Number(header)
    if (Number.isFinite(fromHeader) && fromHeader > 0) return Math.round(fromHeader * 1000)
    const fromBody = Number(data?.retry_after)
    if (Number.isFinite(fromBody) && fromBody > 0) return Math.round(fromBody * 1000)
    return 0
  }

  /**
   * 用 appId/appSecret 换 AccessToken（每次调用都真实发请求；缓存逻辑在 ensureToken）。
   * 失败信息只描述 HTTP 状态 / err_code，不回显请求体（里面有 clientSecret）。
   */
  async function requestAccessToken ({ timeoutMs = API_TIMEOUT_MS, signal } = {}) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combined = [timeoutSignal, signal, lifecycle?.signal].filter((item) => item instanceof AbortSignal)
    const requestSignal = combined.length > 1 ? AbortSignal.any(combined) : combined[0]
    let response
    try {
      response = await doFetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId, clientSecret: appSecret }),
        signal: requestSignal,
      })
    } catch (error) {
      throw new QqApiError('getAppAccessToken', {
        network: true,
        timeout: timeoutSignal.aborted,
        aborted: signal?.aborted === true,
        description: '网络请求失败',
        cause: sanitizeCause(error),
      })
    }
    const { data } = await readResponseData(response)
    const token = typeof data?.access_token === 'string' ? data.access_token : ''
    if (response?.ok !== true || !token) {
      throw new QqApiError('getAppAccessToken', {
        status: Number(response?.status) || 0,
        errCode: readErrCode(data),
        description: 'AccessToken 获取失败',
        retryAfterMs: readRetryAfterMs(response, data),
      })
    }
    const expiresIn = Number(data?.expires_in) || 7200
    const ttlSeconds = Math.max(60, expiresIn - TOKEN_REFRESH_AHEAD_MS / 1000)
    return { token, ttlMs: ttlSeconds * 1000 }
  }

  /** 缓存 AccessToken；提前 5 分钟视为过期。并发调用合并成一次请求。 */
  async function ensureToken () {
    if (accessToken && now() < tokenExpireAt) return accessToken
    if (tokenTask) return tokenTask
    tokenTask = (async () => {
      const fetched = await requestAccessToken({ timeoutMs: API_TIMEOUT_MS })
      // stop()/重连期间可能已经换了 generation：仍写入缓存无副作用，下次会按过期时间重取
      accessToken = fetched.token
      tokenExpireAt = now() + fetched.ttlMs
      return accessToken
    })()
    try {
      return await tokenTask
    } finally {
      tokenTask = null
    }
  }

  /**
   * 调一次 QQ 开放平台 HTTP API。
   * 401 时清缓存重取 token 并重试一次（token 被吊销/时钟漂移提前过期）。
   * 错误 message 只含 action/状态码/err_code，绝不含 URL、token、appSecret。
   */
  async function qqFetch (path, { method = 'GET', body, timeoutMs = API_TIMEOUT_MS, signal } = {}) {
    await ensureToken()
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combined = () => [timeoutSignal, signal, lifecycle?.signal].filter((item) => item instanceof AbortSignal)
    const send = async () => {
      const requestSignal = combined().length > 1 ? AbortSignal.any(combined()) : combined()[0]
      try {
        return await doFetch(`${API_BASE}${path}`, {
          method,
          headers: {
            authorization: `QQBot ${accessToken}`,
            'x-union-appid': appId,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: requestSignal,
        })
      } catch (error) {
        throw new QqApiError(path, {
          network: true,
          timeout: timeoutSignal.aborted,
          aborted: signal?.aborted === true,
          description: '网络请求失败',
          cause: sanitizeCause(error),
        })
      }
    }
    let response = await send()
    if (response?.status === 401) {
      accessToken = ''
      tokenExpireAt = 0
      await ensureToken()
      response = await send()
    }
    const { data } = await readResponseData(response)
    const errCode = readErrCode(data)
    if (response?.ok !== true || (errCode !== undefined && errCode !== 0)) {
      const rawDescription = typeof data?.message === 'string' ? data.message : (typeof data?.err_msg === 'string' ? data.err_msg : '')
      throw new QqApiError(path, {
        status: Number(response?.status) || 0,
        errCode,
        description: truncate(redact(rawDescription), MAX_ERROR_LENGTH),
        retryAfterMs: readRetryAfterMs(response, data),
      })
    }
    return data ?? {}
  }

  // —— 出站错误分类 ——

  /** DeliveryRejected（明确拒收，可重试）与普通 Error（送达未知，绝不重发）的分界。 */
  function classifySendError (error, action) {
    if (!(error instanceof QqApiError)) {
      const message = describe(error) || '未知错误'
      const cause = sanitizeCause(error)
      return error instanceof Error
        ? new Error(truncate(`qq ${action} 失败（送达未知）：${message}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
        : new Error(truncate(`qq ${action} 失败（送达未知）：${message}`, MAX_ERROR_LENGTH))
    }
    const detail = describe(error)
    const cause = sanitizeCause(error)
    if (error.network) {
      // 连接中断/超时：请求可能已被受理，必须按「送达未知」处理
      return new Error(truncate(`qq ${action} 请求未完成（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.status === 429) {
      const retryAfterMs = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0
      const wait = retryAfterMs > 0 ? `，retry_after=${Math.ceil(retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`qq ${action} 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs, ...(cause ? { cause } : {}) })
    }
    // 4xx，以及 HTTP 200 但带业务 err_code（请求被平台拒绝、未受理）→ 明确拒收
    if ((error.status >= 400 && error.status < 500) || (error.status === 0 && error.errCode !== undefined)) {
      return new DeliveryRejected(truncate(`qq ${action} 被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    // 5xx：平台可能已受理，属于「送达未知」
    return new Error(truncate(`qq ${action} 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  // —— 被动回复目标缓存 ——

  function remember (chatId, kind, messageId) {
    const previous = targets.get(chatId)
    if (previous) targets.delete(chatId) // 重新插入，保持 Map 顺序 = 最近使用顺序
    targets.set(chatId, {
      kind,
      lastMsgId: messageId || previous?.lastMsgId,
      lastMsgAt: messageId ? now() : (previous?.lastMsgAt ?? 0),
      seq: previous?.seq ?? 0,
    })
    while (targets.size > MAX_TARGETS) targets.delete(targets.keys().next().value)
  }

  /**
   * 解析发送目标：`g:<group_openid>` 自描述群聊；其余按缓存的 kind 判断，
   * 没缓存时按私聊处理（C2C 的 chatId 就是 user_openid）。
   * 被动回复 msg_id 超过 5 分钟即视为不可用，send 会明确报错让用户重发。
   */
  function resolveTarget (chatId) {
    const raw = String(chatId ?? '').trim()
    if (!raw) return undefined
    const cached = targets.get(raw)
    const isGroup = raw.startsWith('g:') || cached?.kind === 'group'
    const openid = isGroup ? raw.replace(/^g:/, '') : raw
    if (!openid) return undefined
    const fresh = cached?.lastMsgId && now() - cached.lastMsgAt <= PASSIVE_REPLY_WINDOW_MS
    return {
      chatId: raw,
      kind: isGroup ? 'group' : 'dm',
      openid,
      passiveMsgId: fresh ? cached.lastMsgId : undefined,
    }
  }

  function nextSeq (chatId) {
    const target = targets.get(chatId)
    const next = (target?.seq ?? 0) + 1
    if (target) target.seq = next
    return next
  }

  function messagePath (target) {
    return target.kind === 'group'
      ? `/v2/groups/${encodeURIComponent(target.openid)}/messages`
      : `/v2/users/${encodeURIComponent(target.openid)}/messages`
  }

  // —— 入站 ——

  /** 附件地址校验：只允许 QQ 官方 CDN、https、无凭据/端口/重定向。 */
  function trustedAttachmentUrl (rawUrl) {
    const raw = typeof rawUrl === 'string' ? rawUrl.trim() : ''
    if (!raw) return ''
    const withScheme = raw.startsWith('//') ? `https:${raw}` : (/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)
    let url
    try { url = new URL(withScheme) } catch { return '' }
    if (url.protocol !== 'https:') return ''
    if (url.username || url.password || url.port) return ''
    if (!TRUSTED_MEDIA_HOSTS.has(url.hostname)) return ''
    return url.href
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
   * 入站附件：只识别 + 有界下载（≤ 20 MiB，最多 4 个）。
   * engine 的文件输入要求 media.data 有字节；所以这里下载成功才填 media，失败就丢弃该附件
   * 并保留文字正文（绝不因为附件失败吞掉消息）。
   */
  async function collectAttachments (attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return []
    if (attachments.length > MAX_ATTACHMENT_COUNT) {
      safeLog(`[qq] 附件数量超过 ${MAX_ATTACHMENT_COUNT} 个，多余附件已忽略`)
    }
    const media = []
    let remaining = MAX_ATTACHMENT_BYTES
    for (const item of attachments.slice(0, MAX_ATTACHMENT_COUNT)) {
      if (lifecycle?.stopped) break
      if (!item || typeof item !== 'object') continue
      const url = trustedAttachmentUrl(item.url)
      if (!url) {
        safeLog('[qq] 附件地址不在可信 CDN 白名单，已跳过')
        continue
      }
      const declared = Number(item.size)
      if (Number.isFinite(declared) && declared > remaining) {
        safeLog('[qq] 附件累计超过 20 MiB 上限，已跳过')
        continue
      }
      try {
        const data = await downloadAttachment(url, remaining)
        if (!data.length) continue
        remaining -= data.length
        const name = sanitizeFileName(item.filename) || 'file'
        const mediaType = sanitizeMediaType(item.content_type)
        media.push({ kind: 'file', data, name, ...(mediaType ? { mediaType } : {}) })
      } catch (error) {
        // 只记原因，不记 URL（QQ CDN 链接是带签名的临时地址）
        safeLog(`[qq] 附件下载失败（已忽略该附件）：${describe(error)}`)
      }
    }
    return media
  }

  function firstString (...values) {
    for (const value of values) {
      if (typeof value === 'string' && value) return value
    }
    return ''
  }

  /** 一条 C2C / 群 @ 消息归一化成 ImMessage；所有校验失败都静默忽略（offset 由网关序列推进）。 */
  async function receiveMessage (eventType, data) {
    if (!data || typeof data !== 'object') return
    const messageId = data.id === undefined || data.id === null ? '' : String(data.id)
    if (!messageId) return
    const author = data.author && typeof data.author === 'object' ? data.author : {}
    const isGroup = eventType === 'GROUP_AT_MESSAGE_CREATE'
    const groupOpenid = typeof data.group_openid === 'string' ? data.group_openid : ''
    const userOpenid = firstString(author.user_openid, author.member_openid, author.id)
    const userId = isGroup ? firstString(author.member_openid, author.id, author.user_openid) : userOpenid
    const chatId = isGroup ? (groupOpenid ? `g:${groupOpenid}` : '') : userOpenid
    if (!chatId || !userId) return
    // 先记被动回复目标：handler 处理期间回复也能立刻用上这条 msg_id
    remember(chatId, isGroup ? 'group' : 'dm', messageId)

    const baseText = cleanQqText(typeof data.content === 'string' ? data.content : '')
    const quoteText = extractQuoteText(data.msg_elements)
    const text = quoteText ? (baseText ? `${quoteText}\n\n${baseText}` : quoteText) : baseText
    const attachments = Array.isArray(data.attachments) ? data.attachments : []
    const media = await collectAttachments(attachments)
    if (!text && media.length === 0) {
      // 纯附件消息但没拿到字节（超限/不可信地址/下载失败）：明确提示，不静默丢
      if (attachments.length > 0) {
        await sendText(chatId, `附件接收失败或超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB 上限，请改用文字描述或压缩后重发。`).catch((error) => {
          safeLog(`[qq] 附件失败提示未发送（忽略）：${describe(error)}`)
        })
      }
      return
    }
    if (lifecycle?.stopped) return
    const username = typeof author.username === 'string' && author.username ? author.username : undefined
    const message = {
      chatId,
      userId,
      ...(username ? { username } : {}),
      text,
      kind: isGroup ? 'group' : 'dm',
      // QQ 只把 @ 机器人的群消息推给我们，私聊也是点对点：两条路径都算 addressed
      addressed: true,
      messageId,
      ...(media.length > 0 ? { media } : {}),
      context: { messageType: isGroup ? 'group' : 'c2c' },
    }
    if (typeof handler !== 'function') return
    try {
      await handler(message)
    } catch (error) {
      // 单条隔离：handler 抛错不能打断网关消息循环
      safeLog(`[qq] 处理消息失败（已忽略该条）：${describe(error)}`)
    }
  }

  // —— 网关 ——

  function clearHeartbeat () {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  function clearStableTimer () {
    if (stableTimer) {
      clearTimeout(stableTimer)
      stableTimer = undefined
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
    clearStableTimer()
    clearReconnectTimer()
  }

  function scheduleReconnect () {
    if (!lifecycle || lifecycle.stopped || reconnectTimer) return
    const delayMs = Math.min(RECONNECT_BASE_MS * (2 ** reconnectAttempts), RECONNECT_MAX_MS)
    reconnectAttempts += 1
    state = 'reconnecting'
    safeLog(`[qq] ${Math.ceil(delayMs / 1000)}s 后重连`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!lifecycle || lifecycle.stopped) return
      connect().catch((error) => {
        if (!lifecycle || lifecycle.stopped) return
        lastError = describe(error)
        state = 'reconnecting'
        safeLog(`[qq] 重连失败：${lastError}`)
        scheduleReconnect()
      })
    }, delayMs)
  }

  /** 网关帧发送：socket 状态异常时只记日志（不能因为一个心跳把循环打挂）。 */
  function sendFrame (socket, payload) {
    try {
      socket.send(JSON.stringify(payload))
      return true
    } catch (error) {
      safeLog(`[qq] 发送网关帧失败：${describe(error)}`)
      return false
    }
  }

  async function receiveFrame (payload, socket) {
    if (!payload || typeof payload !== 'object') return
    if (typeof payload.s === 'number') seq = payload.s
    switch (payload.op) {
      case 10: {
        // Hello：拿到心跳间隔后立刻 identify（intents 只订阅群/C2C 消息事件）
        const interval = Math.max(10, Number(payload.d?.heartbeat_interval) || 30_000)
        const identify = {
          op: 2,
          d: { token: `QQBot ${accessToken}`, intents: GROUP_AND_C2C_INTENT, shard: SHARD },
        }
        sendFrame(socket, identify)
        clearHeartbeat()
        heartbeatTimer = setInterval(() => {
          if (ws !== socket) return
          sendFrame(socket, { op: 1, d: seq })
        }, interval)
        state = 'authenticating'
        safeLog('[qq] 已收到 Hello，发送 identify')
        break
      }
      case 0: {
        if (payload.t === 'READY') {
          clearStableTimer()
          stableTimer = setTimeout(() => {
            stableTimer = undefined
            reconnectAttempts = 0
            safeLog('[qq] 连接已稳定 60s，重连计数归零')
          }, READY_STABLE_MS)
          state = 'running'
          lastError = ''
          safeLog('[qq] 网关就绪')
          break
        }
        if (payload.t === 'C2C_MESSAGE_CREATE' || payload.t === 'GROUP_AT_MESSAGE_CREATE') {
          // 串行处理，保持同一连接内的消息顺序；单条失败不影响后续
          inboundQueue = inboundQueue
            .then(() => receiveMessage(payload.t, payload.d))
            .catch((error) => safeLog(`[qq] 网关消息处理异常：${describe(error)}`))
        }
        break
      }
      case 7:
        // 服务端要求重连：主动断开旧连接，交给 onclose 走统一重连
        safeLog('[qq] 网关要求重连')
        try { socket.close(4000, 'reconnect') } catch { /* 已关闭：忽略 */ }
        break
      case 9:
        // 会话失效（v10 invalid session）：不复用，直接重连重新 identify
        safeLog('[qq] 网关会话失效，重新鉴权')
        try { socket.close(4000, 'invalid-session') } catch { /* 忽略 */ }
        break
      default:
        // op 11（心跳 ACK）等：无需处理
        break
    }
  }

  /** 建立一条网关连接：取 token → GET /gateway → new WebSocket（不等待 READY，状态由帧驱动）。 */
  async function connect () {
    if (!lifecycle || lifecycle.stopped) return
    state = 'connecting'
    const gateway = await qqFetch(GATEWAY_PATH, { timeoutMs: API_TIMEOUT_MS })
    const gatewayUrl = typeof gateway?.url === 'string' ? gateway.url.trim() : ''
    if (!/^wss:\/\//i.test(gatewayUrl)) throw new Error('gateway 返回的 WebSocket 地址无效')
    if (!lifecycle || lifecycle.stopped) return
    const generation = lifecycle
    const socket = new WebSocketCtor(gatewayUrl)
    ws = socket
    const current = () => Boolean(lifecycle === generation && !generation.stopped && ws === socket)
    socket.onopen = () => {
      if (!current()) return
      state = 'handshaking'
    }
    socket.onmessage = (event) => {
      if (!current()) return
      let payload
      try { payload = JSON.parse(String(event?.data ?? '')) } catch {
        safeLog('[qq] 收到无法解析的网关消息')
        return
      }
      receiveFrame(payload, socket).catch((error) => {
        if (current()) safeLog(`[qq] 网关帧处理失败：${describe(error)}`)
      })
    }
    socket.onerror = () => {
      if (current()) safeLog('[qq] WebSocket 错误（等待关闭事件后重连）')
    }
    socket.onclose = (event) => {
      if (ws !== socket) return
      clearHeartbeat()
      clearStableTimer()
      ws = undefined
      if (lifecycle?.stopped) return
      const code = Number(event?.code) || 0
      if (code === 4004) {
        // 鉴权失败：丢掉 token，重连时会重新获取
        accessToken = ''
        tokenExpireAt = 0
        lastError = '鉴权失败（将刷新 AccessToken 后重连）'
      } else {
        lastError = `连接断开（code ${code || '未知'}）`
      }
      state = 'disconnected'
      safeLog(`[qq] ${lastError}`)
      scheduleReconnect()
    }
  }

  // —— 出站 ——

  function requirePassiveTarget (action, chatId) {
    const target = resolveTarget(chatId)
    if (!target) throw new Error(`qq ${action}：chatId 无效`)
    if (!target.passiveMsgId) {
      throw new Error(`qq ${action} 未发送：没有可用的被动回复 msg_id（最近消息超过 ${PASSIVE_REPLY_WINDOW_MS / 60_000} 分钟或从未收到），请让用户重新发送一条消息后再试`)
    }
    return target
  }

  /** 发一条被动回复消息（msg_type=0 纯文本 / 2 markdown / 7 富媒体）。 */
  async function postMessage (target, payload, { timeoutMs = API_TIMEOUT_MS, signal } = {}) {
    const body = {
      ...payload,
      msg_seq: nextSeq(target.chatId),
      msg_id: target.passiveMsgId,
    }
    await qqFetch(messagePath(target), { method: 'POST', body, timeoutMs, signal })
  }

  /**
   * 纯文本/markdown 发送：默认尝试 markdown（msg_type=2）；被平台以
   * 50055/50056/50057 拒绝后永久降级纯文本并立即重发一次，其它错误按分类直接抛。
   */
  async function sendText (chatId, text) {
    const target = requirePassiveTarget('send', chatId)
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload.trim()) throw new Error('qq send 未发送：正文为空')
    const prepared = sliceCodepoints(prepareQqMarkdown(payload), MAX_MESSAGE_LENGTH)
    if (!prepared.trim()) throw new Error('qq send 未发送：正文为空')
    if (!markdownDisabled) {
      try {
        await postMessage(target, { msg_type: 2, markdown: { content: prepared } })
        return
      } catch (error) {
        if (!isMarkdownRejection(error)) throw classifySendError(error, 'send')
        // 平台明确说这条 markdown 不可用：记住并永久降级，用同一 msg_id 重发纯文本
        markdownDisabled = true
        safeLog('[qq] markdown 被平台拒绝（err_code 50055/50056/50057），后续永久降级纯文本')
      }
    }
    const plain = sliceCodepoints(toQqPlainText(prepared), MAX_MESSAGE_LENGTH)
    try {
      await postMessage(target, { msg_type: 0, content: plain })
    } catch (error) {
      throw classifySendError(error, 'send')
    }
  }

  async function send (chatId, text) {
    await sendText(chatId, text)
  }

  /**
   * 发文件：先 POST {root}/files 上传换 file_info，再发 msg_type=7 富媒体消息。
   * 上传失败时若平台拒绝的是富媒体类型，会退回 file_type=4（文件）重试一次；
   * 其余失败按分类抛出，由 engine（files.js）降级成纯文本提示。
   */
  async function sendFile (chatId, file, signal) {
    const bytes = toBytes(file?.data)
    if (!bytes || bytes.length === 0) throw new Error('qq sendFile 未发送：文件内容为空')
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`qq sendFile 未发送：文件超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB 上限`)
    }
    const target = requirePassiveTarget('sendFile', chatId)
    if (signal?.aborted) throw new Error('qq sendFile 已取消')
    const name = sanitizeFileName(file?.name) || 'file'
    const root = target.kind === 'group'
      ? `/v2/groups/${encodeURIComponent(target.openid)}`
      : `/v2/users/${encodeURIComponent(target.openid)}`
    const upload = (fileType) => qqFetch(`${root}/files`, {
      method: 'POST',
      timeoutMs: UPLOAD_TIMEOUT_MS,
      signal,
      body: {
        file_type: fileType,
        file_data: Buffer.from(bytes).toString('base64'),
        file_name: name,
        srv_send_msg: false,
      },
    })
    const preferred = qqUploadFileType(name, bytes)
    let uploaded
    try {
      uploaded = await upload(preferred)
    } catch (error) {
      if (preferred === 4 || error instanceof DeliveryRejected) throw classifySendError(error, 'sendFile')
      // 平台可能不接受该富媒体类型：退回「文件」重试一次，可用性不变
      safeLog(`[qq] 富媒体上传被拒（file_type=${preferred}），按文件类型重试`)
      try {
        uploaded = await upload(4)
      } catch (retryError) {
        throw classifySendError(retryError, 'sendFile')
      }
    }
    const fileInfo = typeof uploaded?.file_info === 'string' ? uploaded.file_info : ''
    if (!fileInfo) throw new Error('qq sendFile 未发送：上传未返回 file_info')
    if (signal?.aborted) throw new Error('qq sendFile 已取消')
    try {
      await postMessage(target, { msg_type: 7, media: { file_info: fileInfo } }, { timeoutMs: UPLOAD_TIMEOUT_MS, signal })
    } catch (error) {
      throw classifySendError(error, 'sendFile')
    }
  }

  // —— 诊断 ——

  function classifyProbeError (error) {
    if (!(error instanceof QqApiError)) return { status: 'unverified', reason: 'unknown-error' }
    if (error.aborted) return { status: 'unverified', reason: 'aborted' }
    if (error.timeout) return { status: 'unverified', reason: 'timeout' }
    if (error.network) return { status: 'unverified', reason: 'network-error' }
    if (error.status === 401 || error.status === 403) return { status: 'failed', reason: 'unauthorized' }
    if (error.status === 429) return { status: 'failed', reason: 'rate-limited' }
    return { status: 'failed', reason: 'rejected' }
  }

  /**
   * 只读诊断：换一次 AccessToken（凭据）+ GET /gateway（网关 wss），不建 WebSocket、不发消息。
   * reason 只用稳定原因码，不回平台正文，也不回 wss 地址。
   */
  async function probe (signal) {
    const checks = []
    const credentialsStart = Date.now()
    if (!appId || !appSecret) {
      checks.push({ id: 'credentials', status: 'failed', durationMs: Date.now() - credentialsStart, reason: 'missing-credentials' })
      checks.push({ id: 'gateway', status: 'unverified', reason: 'missing-credentials' })
      return checks
    }
    if (signal?.aborted) {
      checks.push({ id: 'credentials', status: 'unverified', reason: 'aborted' })
      checks.push({ id: 'gateway', status: 'unverified', reason: 'aborted' })
      return checks
    }

    const tokenStart = Date.now()
    let token
    try {
      token = (await requestAccessToken({ timeoutMs: PROBE_TIMEOUT_MS, signal })).token
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'credentials', status: verdict.status, durationMs: Date.now() - tokenStart, reason: verdict.reason })
      checks.push({ id: 'gateway', status: 'unverified', reason: 'credentials-unavailable' })
      return checks
    }
    checks.push({ id: 'credentials', status: 'passed', durationMs: Date.now() - tokenStart })

    const gatewayStart = Date.now()
    let response
    try {
      const timeoutSignal = AbortSignal.timeout(PROBE_TIMEOUT_MS)
      const combined = [timeoutSignal, signal].filter((item) => item instanceof AbortSignal)
      response = await doFetch(`${API_BASE}${GATEWAY_PATH}`, {
        method: 'GET',
        headers: { authorization: `QQBot ${token}`, 'x-union-appid': appId },
        signal: combined.length > 1 ? AbortSignal.any(combined) : combined[0],
      })
    } catch (error) {
      const verdict = classifyProbeError(new QqApiError('gateway', {
        network: true,
        aborted: signal?.aborted === true,
        description: '网络请求失败',
        cause: sanitizeCause(error),
      }))
      checks.push({ id: 'gateway', status: verdict.status, durationMs: Date.now() - gatewayStart, reason: verdict.reason })
      return checks
    }
    const { data } = await readResponseData(response)
    if (response?.ok !== true) {
      const verdict = classifyProbeError(new QqApiError('gateway', {
        status: Number(response?.status) || 0,
        errCode: readErrCode(data),
        description: '',
      }))
      checks.push({ id: 'gateway', status: verdict.status, durationMs: Date.now() - gatewayStart, reason: verdict.reason })
      return checks
    }
    const gatewayUrl = typeof data?.url === 'string' ? data.url.trim() : ''
    checks.push(/^wss:\/\//i.test(gatewayUrl)
      ? { id: 'gateway', status: 'passed', durationMs: Date.now() - gatewayStart }
      : { id: 'gateway', status: 'failed', durationMs: Date.now() - gatewayStart, reason: 'invalid-response' })
    return checks
  }

  // —— 生命周期 ——

  function closeSocket (code, reason) {
    const socket = ws
    ws = undefined
    if (!socket) return
    try { socket.close(code, reason) } catch { /* 已关闭：忽略 */ }
  }

  async function doStart () {
    clearTimers()
    closeSocket(1000, 'restart')
    state = 'starting'
    lastError = ''
    const controller = new AbortController()
    lifecycle = { stopped: false, controller, signal: controller.signal }
    reconnectAttempts = 0
    seq = null
    try {
      // 凭据错误必须让 manager 立刻看到（start 抛错 → 账号 lastError）
      await ensureToken()
    } catch (error) {
      state = 'error'
      lastError = describe(error)
      throw new Error(lastError)
    }
    try {
      await connect()
    } catch (error) {
      // 网关/网络抖动：适配器照常注册，靠退避自动恢复
      if (!lifecycle || lifecycle.stopped) return
      lastError = describe(error)
      state = 'reconnecting'
      safeLog(`[qq] 连接失败，将自动重连：${lastError}`)
      scheduleReconnect()
    }
  }

  async function start () {
    if (['running', 'connecting', 'handshaking', 'authenticating', 'reconnecting', 'disconnected'].includes(state)) return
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
    closeSocket(1000, 'shutdown')
    lifecycle = null
    if (state !== 'idle') state = 'stopped'
  }

  function statusText () {
    if (state === 'running') return '已连接'
    if (state === 'starting' || state === 'connecting' || state === 'handshaking' || state === 'authenticating') return '连接中'
    if (state === 'reconnecting') return lastError ? `重连中：${lastError}` : '重连中'
    if (state === 'disconnected') return lastError ? `已断开：${lastError}` : '已断开'
    if (state === 'error') return `错误：${lastError || '连接失败'}`
    if (state === 'stopped') return '已停止'
    return '未启动'
  }

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'qq',
    platform: 'qq',
    label: typeof label === 'string' && label ? label : PLATFORM_LABEL,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    start,
    stop,
    status: statusText,
    setMessageHandler (next) {
      handler = typeof next === 'function' ? next : undefined
    },
    send,
    // 文件回传（M2 能力）：上传 + msg_type=7；engine 在失败时会降级为纯文本提示
    sendFile,
    canDeliverDeferred () {
      return state === 'running'
    },
    probe,
    // 不实现 sendChoices / sendAction / addStatusReaction：QQ 官方机器人没有按钮、
    // typing 与消息表情回执，由 engine 自动降级（文字菜单 / 无 typing）。
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
