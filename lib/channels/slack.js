// dsh-im · Slack 渠道适配器（M4）
//
// 职责边界：只做「连接 Slack + 收发消息」——Socket Mode 长连接（Node 内置 WebSocket）、
// 入站归一化（message / app_mention / interactive / 附件）、出站（chat.postMessage /
// Block Kit 按钮 / 文件两步上传 / 状态表情）、只读诊断。准入、会话、队列、投递、审批全在 engine。
//
// 零第三方依赖：传输只用 Node 内置 fetch 与 WebSocket（Node >= 22）。
// 长回复（M5）：转换后 >3000 字符时按 Block Kit section 分块发送，短回复保持单条 text。
//
// 安全约定：config.token（xoxb-）与 config.appToken（xapp-）只存在于内存。任何进入日志、
// 错误 message、status 字符串、probe 结果的文本都先过 redact()：两个 token、常见 xox*/xapp*
// 形态、Bearer 头、以及 Socket Mode 的 wss 地址（带一次性 ticket）全部抹掉。
// 日志只记静态原因码 / 数量 / 长度，不记平台正文（消息原文、文件 URL）。
//
// 协议依据（只读参考实现 @michengai/dsh-im-connect/src/channels/slack.ts / slack-markdown.ts）：
// - Socket Mode：POST /api/apps.connections.open（App Token）→ { url: wss://... } →
//   连接后先收 { type:'hello' }；每条事件帧带 envelope_id，必须在 3 秒内回 { envelope_id }。
// - Web API：POST /api/<method>，Bearer Bot Token，返回 { ok, error?, ... }。
// - 附件：event.files[].url_private(_download)，主机必须是 files.slack.com，带 Bearer 下载。
// - 文件发送：files.getUploadURLExternal → POST 到上传地址（multipart，字段 file）→
//   files.completeUploadExternal（可带 channel_id / thread_ts）。
import { join } from 'node:path'

import {
  DeliveryRejected,
  MAX_IMAGE_BYTES,
  MAX_INPUT_FILES,
  MAX_INPUT_FILES_BYTES,
  MAX_INPUT_IMAGES,
  assertAdapter,
  normalizeImageMedia,
} from './contract.js'
import { CHANNEL_META } from './registry.js'
import { readJsonFile, writeJsonAtomic } from '../store.js'

const API_BASE = 'https://slack.com/api/'
// 单条消息上限（registry 是唯一事实源：slack.maxMessageLength = 4000）。
const MAX_MESSAGE_LENGTH = CHANNEL_META?.slack?.maxMessageLength ?? 4000
const PLATFORM_LABEL = CHANNEL_META?.slack?.label ?? 'Slack'
// Block Kit section 文本上限 3000，留一点余量（按钮卡片的 section 用）。
const SECTION_LIMIT = 2_900
// —— 长文渲染（M5）——
// 转换后正文 ≤3000 走单条 text；超过则按 section 分块，每块 ≤3000（平台硬限制）。
const LONG_TEXT_THRESHOLD = 3_000
const RENDER_SECTION_LIMIT = 3_000
// 单条消息 blocks 上限（Slack 平台硬限制 50）。
const MAX_BLOCKS_PER_MESSAGE = 50
// blocks 消息的 fallback 纯文本上限。
const FALLBACK_TEXT_LIMIT = 3_000
// Slack 单条消息按钮数上限 25；按钮文案 ≤75，value ≤2000，action_id ≤255。
const MAX_BUTTONS = 25
const BUTTON_TEXT_LIMIT = 75
const BUTTON_VALUE_LIMIT = 2_000
const ACTION_ID_LIMIT = 255
// 附件：单条消息最多 8 个；图片与文件分别受引擎媒体上限约束（4 / 4）。
const MAX_ATTACHMENTS = 8
// Socket Mode 重连退避（需求指定 1/3/5/10/30s，之后固定 30s）。
const RECONNECT_DELAYS_MS = [1_000, 3_000, 5_000, 10_000, 30_000]
// hello 握手超时：换到 wss 地址后迟迟没有 hello 时必须给结论。
const HELLO_TIMEOUT_MS = 20_000
// 普通 Web API 调用超时。超时属于「送达未知」，绝不自动重发。
const API_TIMEOUT_MS = 30_000
// 文件上传超时（20MB 在慢速网络下可能较慢）。
const UPLOAD_TIMEOUT_MS = 120_000
// 附件下载超时：图片 30s、文件 60s。
const IMAGE_TIMEOUT_MS = 30_000
const FILE_TIMEOUT_MS = 60_000
// 诊断是设置页交互，10s 内必须给结论。
const PROBE_TIMEOUT_MS = 10_000
// 错误摘要 / 日志截断：避免把平台长正文（可能含签名 URL / 用户内容）写进状态和日志。
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500
// 事件去重窗口：app_mention 与 message 会同时投递同一条消息。
const SEEN_TTL_MS = 5 * 60_000
const MAX_SEEN = 512
// 参与线程记录上限（重启后可恢复；内存里也是 FIFO 淘汰）。
const MAX_THREADS = 512
const THREADS_FILE = 'slack-threads.json'

// 事件里只处理这几种消息子类型；编辑 / 撤回 / 入群 / bot_message 等都不驱动 agent。
const MESSAGE_SUBTYPES = new Set(['file_share', 'thread_broadcast'])
// Slack 鉴权类错误码：不会自愈，重连没有意义。
const AUTH_ERRORS = new Set([
  'invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'invalid_refresh_token',
  'not_allowed_token_type', 'missing_scope', 'ekm_access_denied', 'no_permission',
])
// 文件下载只允许 Slack 自己的文件域名：令牌不能跟着事件里的任意 URL 走。
const FILE_HOSTS = new Set(['files.slack.com'])

const CHANNEL_ID = /^[A-Za-z0-9]{2,32}$/
const MESSAGE_TS = /^\d{1,20}\.\d{1,10}$/
// Bot Token 必须是 xoxb-（用户令牌 xoxp- 会绕过机器人身份）；App-Level Token 固定 xapp-。
const BOT_TOKEN_PREFIX = /^xoxb-/
const APP_TOKEN_PREFIX = /^xapp-/
const BOT_TOKEN_HINT = 'Slack Bot Token 不对：请填写 OAuth & Permissions 页面安装应用后的 Bot User OAuth Token（xoxb- 开头）；App ID / Client ID / Client Secret / Signing Secret 都不是这个字段。'
const APP_TOKEN_HINT = 'Slack App Token 不对：请在 Slack 应用的 Socket Mode 页面 Generate Token and Scopes 生成 App-Level Token（xapp- 开头，需要 connections:write）。'

// 用户可读提示（不把平台正文 / URL / 文件内容回给用户）。
const HINT_IMAGE_FAILED = '图片读取失败或格式不支持，已忽略这张图；消息中的文字仍会照常处理。'
const HINT_IMAGE_TOO_LARGE = `图片超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB，已忽略这张图；消息中的文字仍会照常处理。`
const HINT_FILE_FAILED = '文件读取失败，已忽略这个文件；消息中的文字仍会照常处理。'
const HINT_FILE_TOO_LARGE = `文件超过 ${Math.round(MAX_INPUT_FILES_BYTES / (1024 * 1024))}MB，已忽略这个文件；消息中的文字仍会照常处理。`
const HINT_TOO_MANY = `单条消息最多接收 ${MAX_ATTACHMENTS} 个附件，多余的已忽略。`
const HINT_MEDIA_FAILED = '图片或文件接收失败，请检查格式和大小后重新发送。'

/** 附件下载失败（固定原因码，不含 URL / 令牌）。 */
class SlackMediaError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'SlackMediaError'
    this.code = code
  }
}

/**
 * Slack Web API 调用失败。所有字段都是本地确定的，message 在构造时已脱敏。
 * 不导出：宿主只看 send/sendChoices/sendFile 抛出的 DeliveryRejected / Error。
 */
class SlackApiError extends Error {
  constructor (method, info = {}) {
    const parts = [method]
    if (info.status) parts.push(String(info.status))
    if (info.code) parts.push(info.code)
    super(parts.join(' '))
    this.name = 'SlackApiError'
    this.method = method
    this.status = Number.isFinite(info.status) ? info.status : 0
    this.code = typeof info.code === 'string' ? info.code : ''
    this.network = Boolean(info.network)
    this.timeout = Boolean(info.timeout)
    this.aborted = Boolean(info.aborted)
    this.retryAfterMs = Number.isFinite(info.retryAfterMs) ? info.retryAfterMs : 0
    if (info.cause !== undefined) this.cause = info.cause
  }
}

/** 鉴权/令牌问题：重连不会自愈，start 必须直接失败。 */
function credentialError (message) {
  return Object.assign(new Error(message), { code: 'slack-401', status: 401 })
}

// ---------------------------------------------------------------- 纯函数工具

function codePoints (value) {
  return [...String(value ?? '')]
}

function clip (value, limit) {
  return codePoints(value).slice(0, limit).join('')
}

/** chatId = `<channel>` 或 `<channel>~<thread_ts>`（渠道不透明标识，线程是收件目标的一部分）。 */
export function slackChatId (channel, threadTs) {
  return threadTs ? `${channel}~${threadTs}` : channel
}

export function parseSlackChatId (chatId) {
  const raw = String(chatId ?? '').trim()
  const index = raw.indexOf('~')
  const channel = index < 0 ? raw : raw.slice(0, index)
  const threadTs = index < 0 ? undefined : raw.slice(index + 1)
  if (!CHANNEL_ID.test(channel) || (threadTs !== undefined && !MESSAGE_TS.test(threadTs))) {
    throw new Error('Slack chatId 格式不正确（应为 <channel> 或 <channel>~<thread_ts>）')
  }
  return threadTs === undefined ? { channel } : { channel, threadTs }
}

/** 只保留文件名本身（防路径穿越 / 控制字符），空或 '.'/'..' 视为无文件名。 */
function sanitizeFileName (value) {
  if (typeof value !== 'string') return ''
  const base = value.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return cleaned
}

/** 文件 MIME 只接受 `type/subtype` 形态。 */
function sanitizeMediaType (value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9.+-]*\/[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(text)) return ''
  return text
}

/** Slack 只认 & < > 三个实体；其余字符原样保留。 */
function escapeSlackText (value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const CODE_FENCE = /^\s{0,3}(?:```|~~~)/
const HEADING = /^\s{0,3}#{1,6}\s+(.*\S)\s*$/
const INLINE_LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
const INLINE_BOLD = /\*\*([^*\n]+)\*\*|__([^_\n]+)__/g
const INLINE_STRIKE = /~~([^~\n]+)~~/g

/** 行内 Markdown → Slack mrkdwn；输入已完成实体转义（链接语法最后插入裸尖括号）。 */
function slackInline (value) {
  return value
    .replace(INLINE_LINK, '<$2|$1>')
    .replace(INLINE_STRIKE, '~$1~')
    .replace(INLINE_BOLD, (_match, double, underscore) => `*${double ?? underscore}*`)
}

/** 行内代码段原样（只做实体转义），其余走 mrkdwn 转换。 */
function convertInlineLine (line) {
  const parts = []
  let cursor = 0
  const pattern = /`+/g
  while (cursor < line.length) {
    pattern.lastIndex = cursor
    const match = pattern.exec(line)
    if (!match) break
    const fence = match[0]
    const close = line.indexOf(fence, match.index + fence.length)
    if (close < 0) break
    if (match.index > cursor) parts.push({ text: line.slice(cursor, match.index), code: false })
    parts.push({ text: line.slice(match.index, close + fence.length), code: true })
    cursor = close + fence.length
  }
  if (cursor < line.length) parts.push({ text: line.slice(cursor), code: false })
  if (parts.length === 0) parts.push({ text: line, code: false })
  return parts.map((part) => (part.code
    ? escapeSlackText(part.text)
    : slackInline(escapeSlackText(part.text)))).join('')
}

/** Markdown → Slack mrkdwn（代码围栏内不改写；标题转整行粗体；表格不特殊处理）。 */
export function toSlackMrkdwn (text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let inCode = false
  for (const line of lines) {
    if (CODE_FENCE.test(line)) {
      inCode = !inCode
      out.push(line)
      continue
    }
    if (inCode) {
      out.push(escapeSlackText(line))
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      out.push(`*${slackInline(escapeSlackText(heading[1] ?? ''))}*`)
      continue
    }
    out.push(convertInlineLine(line))
  }
  return out.join('\n')
}

const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/

function cpLen (value) {
  return codePoints(value).length
}

function sliceCp (value, limit) {
  return codePoints(value).slice(0, Math.max(0, limit)).join('')
}

function isBlankLine (line) {
  return String(line ?? '').trim() === ''
}

/** 按「码点」硬切（不切断代理对）；最后一块可能为空串。 */
function hardSplitText (value, limit) {
  const safeLimit = Math.max(1, Math.floor(limit))
  const parts = []
  let rest = String(value ?? '')
  while (cpLen(rest) > safeLimit) {
    const part = sliceCp(rest, safeLimit)
    parts.push(part)
    rest = rest.slice(part.length)
  }
  if (rest || parts.length === 0) parts.push(rest)
  return parts
}

/**
 * 超长围栏代码块：在每块内重新开闭围栏，保证：
 * - 每块 ≤ limit；
 * - 任何一块都不含悬空围栏（每块一个完整 fenced block）。
 */
function fenceUnitChunks (unitLines, limit) {
  const first = unitLines[0] ?? '```'
  const match = /^(\s{0,3})(`{3,}|~{3,})(.*)$/.exec(first) ?? []
  const indent = match[1] ?? ''
  const marker = match[2] ?? '```'
  const info = String(match[3] ?? '').trim()
  const hasClose = unitLines.length > 1 && FENCE_CLOSE.test(unitLines[unitLines.length - 1])
  const body = hasClose ? unitLines.slice(1, -1) : unitLines.slice(1)
  let opening = `${indent}${marker}${info}`
  if (cpLen(opening) > Math.max(16, limit - 64)) {
    const room = Math.max(0, limit - cpLen(indent) - cpLen(marker) - 64)
    opening = `${indent}${marker}${sliceCp(info, room)}`
  }
  const closing = `${indent}${marker}`
  const available = Math.max(32, limit - cpLen(opening) - cpLen(closing) - 2)
  const innerChunks = []
  let currentLines = []
  let currentLen = 0
  const flushInner = () => {
    if (currentLines.length === 0) return
    innerChunks.push(currentLines.join('\n'))
    currentLines = []
    currentLen = 0
  }
  for (const line of body) {
    const lineLen = cpLen(line)
    if (lineLen > available) {
      flushInner()
      let rest = line
      while (cpLen(rest) > available) {
        const piece = sliceCp(rest, available)
        innerChunks.push(piece)
        rest = rest.slice(piece.length)
      }
      if (rest) {
        currentLines = [rest]
        currentLen = cpLen(rest)
      }
      continue
    }
    if (currentLen > 0 && currentLen + 1 + lineLen > available) flushInner()
    currentLines.push(line)
    currentLen = currentLen > 0 ? currentLen + 1 + lineLen : lineLen
  }
  flushInner()
  if (innerChunks.length === 0) innerChunks.push('')
  return innerChunks.flatMap((inner) => {
    const chunk = `${opening}\n${inner}\n${closing}`
    return cpLen(chunk) <= limit ? [chunk] : hardSplitText(chunk, limit)
  })
}

/**
 * 把已转换的 mrkdwn 文本切成 ≤limit 的 section 文本块（M5 长文渲染）。
 * - 优先在换行 / 段落（空行）处切；
 * - 围栏代码块尽量整体放进一个 section，不产生悬空围栏；
 * - 单块超限（超长单行 / 超长围栏）时硬切，围栏在每块内重新开闭。
 */
export function splitSlackSections (text, limit = RENDER_SECTION_LIMIT) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const sections = []
  let current = []

  const pushSection = (chunk) => {
    const trimmed = chunk.slice()
    while (trimmed.length > 0 && isBlankLine(trimmed[0])) trimmed.shift()
    while (trimmed.length > 0 && isBlankLine(trimmed[trimmed.length - 1])) trimmed.pop()
    if (trimmed.length === 0) return
    const value = trimmed.join('\n')
    if (value.trim() === '') return
    // 安全网：任何情况下 section 都不超过平台上限
    if (cpLen(value) <= limit) sections.push(value)
    else for (const part of hardSplitText(value, limit)) sections.push(part)
  }

  const appendUnit = (unitLines) => {
    const unitText = unitLines.join('\n')
    const unitLen = cpLen(unitText)
    const candidate = (current.length > 0 ? cpLen(current.join('\n')) + 1 : 0) + unitLen
    if (candidate <= limit) {
      current.push(...unitLines)
      return
    }
    // 段落优先：当前 section 内最后一个空行之后的内容留到下一块
    let cut = -1
    for (let index = current.length - 1; index > 0; index -= 1) {
      if (isBlankLine(current[index])) {
        cut = index
        break
      }
    }
    if (cut > 0) {
      pushSection(current.slice(0, cut + 1))
      current = current.slice(cut + 1)
      const retry = (current.length > 0 ? cpLen(current.join('\n')) + 1 : 0) + unitLen
      if (retry <= limit) {
        current.push(...unitLines)
        return
      }
      pushSection(current)
      current = []
    } else {
      pushSection(current)
      current = []
    }
    if (unitLen <= limit) {
      current = unitLines.slice()
      return
    }
    // 单个 unit 本身超限：围栏重新开闭切分；普通行按码点硬切
    if (FENCE_LINE.test(unitLines[0] ?? '')) {
      const chunks = fenceUnitChunks(unitLines, limit)
      for (const chunk of chunks.slice(0, -1)) sections.push(chunk)
      current = [chunks[chunks.length - 1] ?? '']
    } else {
      const parts = hardSplitText(unitText, limit)
      for (const part of parts.slice(0, -1)) sections.push(part)
      current = [parts[parts.length - 1] ?? '']
    }
  }

  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const fence = FENCE_LINE.exec(line)
    if (fence) {
      const marker = fence[1][0]
      const unit = [line]
      index += 1
      while (index < lines.length) {
        const next = lines[index]
        unit.push(next)
        index += 1
        const close = FENCE_CLOSE.exec(next)
        if (close && close[1][0] === marker) break
      }
      appendUnit(unit)
      continue
    }
    appendUnit([line])
    index += 1
  }
  pushSection(current)
  return sections.length > 0 ? sections : [String(text ?? '')]
}

/** blocks 消息的 fallback 纯文本（≤3000，超出截断）。 */
function fallbackTextFor (sections) {
  const joined = sections.join('\n\n')
  return cpLen(joined) <= FALLBACK_TEXT_LIMIT ? joined : `${sliceCp(joined, FALLBACK_TEXT_LIMIT - 1)}…`
}

const USER_MENTION = /<@([A-Z0-9]+)(?:\|([^>]*))?>/g
const CHANNEL_LINK = /<#([A-Z0-9]+)(?:\|([^>]*))?>/g
const LABELLED_LINK = /<(https?:\/\/[^>|]+)\|([^>]*)>/g
const BARE_LINK = /<(https?:\/\/[^>]+)>/g
const SPECIAL_MENTION = /<!(?:channel|here|everyone)(?:\|([^>]*))?>/g

function unescapeSlack (value) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/**
 * 入站 mrkdwn → 纯文本：机器人提及去掉（命令解析需要干净正文），
 * 其它用户提及保留名字，频道链接/特殊提及还原，链接还原成 Markdown。
 */
export function slackInboundText (text, botUserId) {
  let value = unescapeSlack(String(text ?? ''))
  value = value.replace(USER_MENTION, (_match, id, name) => (botUserId && id === botUserId ? '' : (name ? `@${name}` : '')))
  value = value.replace(CHANNEL_LINK, (_match, _id, name) => (name ? `#${name}` : ''))
  value = value.replace(SPECIAL_MENTION, (_match, name) => (name ? `@${name}` : ''))
  value = value.replace(LABELLED_LINK, (_match, url, label) => (label && label !== url ? `[${label}](${url})` : url))
  value = value.replace(BARE_LINK, '$1')
  return value.replace(/[ \t]+\n/g, '\n').trim()
}

/** 事件正文里是否提到了机器人（app_mention 与 message 事件会重复投递）。 */
export function slackMentionsBot (text, botUserId) {
  if (!botUserId) return false
  return new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`).test(String(text ?? ''))
}

/** Socket Mode wss 地址校验：只接受 slack.com 域、wss、无凭据/端口。 */
function validSocketUrl (value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    throw new Error('Slack Socket Mode 地址无效')
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'wss:' || url.username || url.password || url.port ||
    (host !== 'slack.com' && !host.endsWith('.slack.com'))) {
    throw new Error('Slack Socket Mode 地址无效')
  }
  return url.href
}

/** 上传地址校验：只允许 Slack 域、https、无凭据。 */
function validUploadUrl (value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    throw new Error('Slack 上传地址无效')
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password ||
    (host !== 'slack.com' && !host.endsWith('.slack.com'))) {
    throw new Error('Slack 上传地址无效')
  }
  return url.href
}

/** 附件地址校验：只允许 Slack 文件域名、https、无凭据/端口。 */
function trustedFileUrl (value) {
  let url
  try {
    url = new URL(String(value ?? '').trim())
  } catch {
    return ''
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return ''
  if (!FILE_HOSTS.has(url.hostname.toLowerCase())) return ''
  return url.href
}

/** 读下载响应体，边读边卡上限（不信任 content-length）。 */
async function readLimitedBytes (response, limit) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new SlackMediaError('media-too-large', '附件超过大小限制')
  const reader = response?.body && typeof response.body.getReader === 'function' ? response.body.getReader() : undefined
  if (!reader) {
    if (typeof response?.arrayBuffer !== 'function') throw new SlackMediaError('media-download-failed', '附件下载失败')
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > limit) throw new SlackMediaError('media-too-large', '附件超过大小限制')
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
      if (total > limit) throw new SlackMediaError('media-too-large', '附件超过大小限制')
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
 * 创建 Slack 渠道适配器。
 * @param {{ accountId?: string, label?: string, config?: { token?: string, appToken?: string },
 *   cursorDir?: string, log?: (line: string) => void, fetchImpl?: typeof fetch,
 *   WebSocketImpl?: typeof WebSocket }} options
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createSlackChannel (options = {}) {
  const { accountId, label, config, cursorDir, log, fetchImpl, WebSocketImpl } = options || {}
  const token = typeof config?.token === 'string' ? config.token.trim() : ''
  const appToken = typeof config?.appToken === 'string' ? config.appToken.trim() : ''
  if (!token) throw new Error('Slack 渠道缺少 config.token（Bot Token，xoxb- 开头），无法创建适配器')
  if (!appToken) throw new Error('Slack 渠道缺少 config.appToken（App Token，xapp- 开头），无法创建适配器')
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('当前运行环境没有 fetch，Slack 渠道不可用')
  const WebSocketCtor = typeof WebSocketImpl === 'function' ? WebSocketImpl : globalThis.WebSocket
  if (typeof WebSocketCtor !== 'function') throw new Error('当前运行环境没有 WebSocket，Slack 渠道不可用')
  const notify = typeof log === 'function' ? log : () => {}
  const threadsFile = typeof cursorDir === 'string' && cursorDir ? join(cursorDir, THREADS_FILE) : ''

  // —— 运行时状态 ——
  let state = 'idle' // idle | starting | connecting | running | reconnecting | disconnected | error | stopped
  let statusText = '未启动'
  let lifecycle = null // { stopped: boolean }
  let lifecycleController = null
  let startTask = null
  let handler
  let socket
  let socketReady = false
  let generation = 0
  let reconnectAttempt = 0
  let reconnectTimer
  let botUserId = ''
  let lastError = ''
  /** @type {Map<string, number>} 事件去重（channel:ts → 过期时间） */
  const seenEvents = new Map()
  /** @type {Map<string, number>} 已参与的线程（channel~thread_ts → 永久） */
  const participatedThreads = new Map()

  // —— 脱敏 / 日志 ——

  /** 抹掉两个 token、常见 Slack 令牌形态、Bearer 头与所有 wss 地址（Socket Mode 票据）。 */
  function redact (text) {
    let out = typeof text === 'string' ? text : String(text ?? '')
    for (const secret of [token, appToken]) {
      if (secret) out = out.split(secret).join('***')
    }
    out = out.replace(/xox[abprs]-[A-Za-z0-9-]{6,}/g, 'xox*-***')
    out = out.replace(/xapp-[A-Za-z0-9-]{6,}/g, 'xapp-***')
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer ***')
    out = out.replace(/wss?:\/\/[^\s"'<>)\]]+/gi, 'wss://***')
    out = out.replace(/((?:token|secret|app_token|ticket)\s*[:=]\s*)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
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

  // —— 参与线程持久化（可选 cursorDir）——

  function pruneThreads () {
    while (participatedThreads.size > MAX_THREADS) participatedThreads.delete(participatedThreads.keys().next().value)
  }

  function loadThreads (identity) {
    participatedThreads.clear()
    if (!threadsFile) return
    try {
      const { value } = readJsonFile(threadsFile, null)
      if (!value || value.botUserId !== identity || !Array.isArray(value.threads)) return
      for (const key of value.threads.slice(-MAX_THREADS)) {
        if (typeof key !== 'string') continue
        try {
          const parsed = parseSlackChatId(key)
          if (parsed.threadTs) participatedThreads.set(key, Number.POSITIVE_INFINITY)
        } catch {
          // 损坏的线程记录不能扩大免提及范围，直接跳过
        }
      }
    } catch {
      safeLog('[slack] 参与线程记录读取失败，忽略')
    }
  }

  function rememberThread (key) {
    if (!key) return
    participatedThreads.delete(key)
    participatedThreads.set(key, Number.POSITIVE_INFINITY)
    pruneThreads()
    if (!threadsFile) return
    try {
      writeJsonAtomic(threadsFile, { botUserId, threads: [...participatedThreads.keys()] })
    } catch {
      safeLog('[slack] 参与线程记录保存失败（重启后可能需要重新 @机器人）')
    }
  }

  // —— Web API ——

  /** 跟随 stop 一起取消在途请求；start 期间同样可被 stop 打断。 */
  function lifecycleSignal () {
    return lifecycleController?.signal
  }

  function readRetryAfterMs (response) {
    const header = Number(response?.headers?.get?.('retry-after'))
    if (Number.isFinite(header) && header > 0) return Math.round(header * 1000)
    return 0
  }

  /**
   * 调一次 Slack Web API。返回 payload（ok=true）；失败抛 SlackApiError（message 已脱敏）。
   * 注意：请求头带 token，所以错误只描述 method/状态码/错误码，不回传请求体或 URL。
   */
  async function slackApi (method, body = {}, apiOptions = {}) {
    const credential = typeof apiOptions.token === 'string' && apiOptions.token ? apiOptions.token : token
    const timeoutMs = Number.isFinite(apiOptions.timeoutMs) ? apiOptions.timeoutMs : API_TIMEOUT_MS
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combined = [timeoutSignal, apiOptions.signal, lifecycleSignal()]
      .filter((item) => item instanceof AbortSignal)
    const signal = combined.length > 1 ? AbortSignal.any(combined) : combined[0]
    let response
    try {
      response = await doFetch(`${API_BASE}${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${credential}` },
        body: JSON.stringify(body ?? {}),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      throw new SlackApiError(method, {
        network: true,
        aborted: apiOptions.signal?.aborted === true,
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
    const httpStatus = Number(response?.status) || 0
    const retryAfterMs = readRetryAfterMs(response)
    if (!data || typeof data !== 'object' || typeof data.ok !== 'boolean') {
      // 代理返回 HTML 也是 200：没有 JSON 就不能当成功
      throw new SlackApiError(method, { status: httpStatus, code: 'invalid_response', retryAfterMs })
    }
    if (data.ok !== true) {
      throw new SlackApiError(method, {
        status: httpStatus,
        code: typeof data.error === 'string' ? data.error : 'unknown_error',
        retryAfterMs,
      })
    }
    return data
  }

  /** 统一限流等待：优先 retry-after 响应头（秒）。 */
  function retryAfterMsOf (error) {
    return error instanceof SlackApiError ? error.retryAfterMs : 0
  }

  /**
   * 明确拒收 vs 送达未知：400/403/429（含 ok:false 被平台拒绝、且 HTTP ≥400）→ DeliveryRejected；
   * 5xx / 网络 / 超时 / 其它未知 → 普通 Error。错误 message 与 cause 均已脱敏。
   */
  function classifySendError (error, label) {
    if (!(error instanceof SlackApiError)) {
      const message = describe(error) || '未知错误'
      const cause = sanitizeCause(error)
      return new Error(truncate(`slack ${label} 失败（送达未知）：${message}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    const detail = describe(error)
    const cause = sanitizeCause(error)
    if (error.network) {
      return new Error(truncate(`slack ${label} 请求未完成（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.status === 429 || error.code === 'ratelimited') {
      const retryAfterMs = error.retryAfterMs
      const wait = retryAfterMs > 0 ? `，retry_after=${Math.ceil(retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`slack ${label} 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs, ...(cause ? { cause } : {}) })
    }
    if (error.status === 400 || error.status === 403) {
      return new DeliveryRejected(truncate(`slack ${label} 被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    return new Error(truncate(`slack ${label} 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  function fatalSlack (error) {
    if (error?.code === 'slack-401' || error?.status === 401) return true
    return error instanceof SlackApiError && AUTH_ERRORS.has(error.code)
  }

  // —— 入站事件 ——

  function seenBefore (key) {
    const now = Date.now()
    for (const [entry, expires] of seenEvents) if (expires <= now) seenEvents.delete(entry)
    if (seenEvents.has(key)) return true
    seenEvents.set(key, now + SEEN_TTL_MS)
    while (seenEvents.size > MAX_SEEN) seenEvents.delete(seenEvents.keys().next().value)
    return false
  }

  /**
   * 事件 → 收件目标。返回 undefined 表示不驱动 agent：
   * - 只接受 message / app_mention，子类型白名单（none / file_share / thread_broadcast）；
   * - bot 自己、编辑/撤回/入群等一律忽略；
   * - 频道/群聊：被 @，或该线程已参与过 → addressed；私聊直通；
   * - 线程内回复：chatId 编码为 `<channel>~<thread_ts>`，回复落在原线程。
   */
  function routeEvent (event) {
    if (!event || typeof event !== 'object') return undefined
    if (event.type !== 'message' && event.type !== 'app_mention') return undefined
    if (event.hidden === true) return undefined
    if (event.subtype !== undefined && !MESSAGE_SUBTYPES.has(event.subtype)) return undefined
    if (event.bot_id) return undefined
    const channel = typeof event.channel === 'string' ? event.channel : ''
    if (!CHANNEL_ID.test(channel)) return undefined
    const ts = typeof event.ts === 'string' ? event.ts : ''
    if (!MESSAGE_TS.test(ts)) return undefined
    const userId = typeof event.user === 'string' ? event.user : ''
    if (!userId || userId === botUserId) return undefined
    const direct = event.channel_type === 'im' || channel.startsWith('D')
    const mentioned = event.type === 'app_mention' || slackMentionsBot(event.text, botUserId)
    const threadRoot = direct ? undefined : (MESSAGE_TS.test(event.thread_ts) ? event.thread_ts : ts)
    const threadKey = threadRoot === ts ? `${channel}~${ts}` : `${channel}~${threadRoot ?? ''}`
    const inKnownThread = !direct && Boolean(event.thread_ts) && participatedThreads.has(threadKey)
    const addressed = direct || mentioned || inKnownThread
    if (!addressed) return undefined
    const text = slackInboundText(event.text, botUserId)
    const files = Array.isArray(event.files) ? event.files : []
    if (!text && files.length === 0) return undefined
    return {
      chatId: slackChatId(channel, threadRoot),
      channel,
      ...(threadRoot ? { threadTs: threadRoot } : {}),
      kind: direct ? 'dm' : 'group',
      addressed: true,
      userId,
      ...(typeof event.username === 'string' && event.username ? { username: event.username } : {}),
      text,
      messageId: ts,
      files,
      threadKey: direct ? undefined : threadKey,
    }
  }

  /** block_actions 回调 → 收件目标（text 空串，actionToken 原样回传）。 */
  function routeInteraction (payload) {
    if (!payload || payload.type !== 'block_actions') return undefined
    const action = Array.isArray(payload.actions) ? payload.actions[0] : undefined
    const actionToken = typeof action?.value === 'string' && action.value
      ? action.value
      : (typeof action?.action_id === 'string' ? action.action_id : '')
    const channel = payload.container?.channel_id ?? payload.channel?.id
    const userId = payload.user?.id
    if (!actionToken || typeof channel !== 'string' || !CHANNEL_ID.test(channel) || typeof userId !== 'string' || !userId) {
      return undefined
    }
    const threadTs = MESSAGE_TS.test(payload.message?.thread_ts)
      ? payload.message.thread_ts
      : (MESSAGE_TS.test(payload.container?.thread_ts) ? payload.container.thread_ts : undefined)
    const ts = MESSAGE_TS.test(payload.message?.ts) ? payload.message.ts : ''
    const direct = channel.startsWith('D') || payload.channel?.name === 'directmessage'
    const username = payload.user?.username ?? payload.user?.name
    return {
      chatId: slackChatId(channel, threadTs),
      // 卡片回调也带线程根：审批/提问的答复必须回到原线程
      kind: direct ? 'dm' : 'group',
      userId,
      ...(typeof username === 'string' && username ? { username } : {}),
      messageId: `interaction:${ts || channel}`,
      actionToken,
    }
  }

  // —— 附件 ——

  function mediaLogReason (error) {
    if (error instanceof SlackMediaError) return error.code
    if (error instanceof SlackApiError) return 'media-api-error'
    return 'media-download-failed'
  }

  /**
   * 下载附件（带 Bot Token）。只允许 files.slack.com + https + 不跟随重定向；
   * 超限 / 失败只记静态原因码，绝不把 URL / 令牌写进日志。
   */
  async function downloadAttachment (url, limit, timeoutMs) {
    let response
    try {
      response = await doFetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new SlackMediaError('media-download-failed', '附件下载失败')
    }
    if (!response || response.ok !== true) throw new SlackMediaError('media-download-failed', '附件下载失败')
    let data
    try {
      data = await readLimitedBytes(response, limit)
    } catch (error) {
      if (error instanceof SlackMediaError) throw error
      throw new SlackMediaError('media-download-failed', '附件下载失败')
    }
    // 代理/登录页返回 HTML 时不能当图片/文件处理
    const head = Buffer.from(data.subarray(0, 32)).toString('utf8').trimStart().toLowerCase()
    if (head.startsWith('<!doctype') || head.startsWith('<html')) {
      throw new SlackMediaError('media-url-invalid', '附件内容不是文件')
    }
    return data
  }

  /**
   * 收集入站附件：单条最多 8 个；图片 ≤10MB（魔数校验）、文件 ≤20MB。
   * 图片/文件分别受引擎媒体上限约束（4 / 4），超出部分忽略并提示。
   */
  async function loadAttachments (files, lc) {
    const media = []
    const hints = []
    let imageCount = 0
    let fileCount = 0
    const list = Array.isArray(files) ? files.filter((item) => item && typeof item === 'object') : []
    if (list.length > MAX_ATTACHMENTS) hints.push(HINT_TOO_MANY)
    for (const file of list.slice(0, MAX_ATTACHMENTS)) {
      if (lc.stopped) break
      const mimetype = sanitizeMediaType(file.mimetype)
      const isImage = Boolean(mimetype && mimetype.toLowerCase().startsWith('image/'))
      if (isImage && imageCount >= MAX_INPUT_IMAGES) {
        if (!hints.includes(HINT_TOO_MANY)) hints.push(HINT_TOO_MANY)
        continue
      }
      if (!isImage && fileCount >= MAX_INPUT_FILES) {
        if (!hints.includes(HINT_TOO_MANY)) hints.push(HINT_TOO_MANY)
        continue
      }
      const url = trustedFileUrl(file.url_private_download) || trustedFileUrl(file.url_private)
      if (!url) {
        safeLog('[slack] 附件地址不符合安全要求（已跳过）')
        hints.push(isImage ? HINT_IMAGE_FAILED : HINT_FILE_FAILED)
        continue
      }
      const limit = isImage ? MAX_IMAGE_BYTES : MAX_INPUT_FILES_BYTES
      const declared = Number(file.size)
      if (Number.isFinite(declared) && declared > limit) {
        hints.push(isImage ? HINT_IMAGE_TOO_LARGE : HINT_FILE_TOO_LARGE)
        continue
      }
      try {
        const data = await downloadAttachment(url, limit, isImage ? IMAGE_TIMEOUT_MS : FILE_TIMEOUT_MS)
        if (isImage) {
          media.push(normalizeImageMedia({ kind: 'image', data }))
          imageCount += 1
        } else {
          const name = sanitizeFileName(file.name) || sanitizeFileName(new URL(url).pathname) || 'file.bin'
          media.push({
            kind: 'file',
            data,
            name,
            ...(mimetype ? { mediaType: mimetype } : {}),
          })
          fileCount += 1
        }
      } catch (error) {
        const code = mediaLogReason(error)
        safeLog(`[slack] 附件读取失败（已忽略）：${code}`)
        const tooLarge = code === 'media-too-large'
        hints.push(isImage
          ? (tooLarge ? HINT_IMAGE_TOO_LARGE : HINT_IMAGE_FAILED)
          : (tooLarge ? HINT_FILE_TOO_LARGE : HINT_FILE_FAILED))
      }
    }
    return { media, hints }
  }

  // —— 出站 ——

  async function postMessage (chatId, text, blocks) {
    const route = parseSlackChatId(chatId)
    const payload = {
      channel: route.channel,
      text,
      mrkdwn: true,
      unfurl_links: false,
      unfurl_media: false,
    }
    if (route.threadTs) payload.thread_ts = route.threadTs
    if (blocks) payload.blocks = blocks
    try {
      return await slackApi('chat.postMessage', payload)
    } catch (error) {
      throw classifySendError(error, 'send')
    }
  }

  async function send (chatId, text) {
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload) throw new Error('slack send 未发送：正文为空')
    parseSlackChatId(chatId) // 先本地校验 chatId，格式错不发请求
    const rendered = toSlackMrkdwn(payload)
    // 短消息保持原样：单条 text（+ thread_ts）
    if (cpLen(rendered) <= LONG_TEXT_THRESHOLD) {
      await postMessage(chatId, rendered)
      return
    }
    // 长文：Block Kit section 分块（每块 ≤3000），一条消息最多 50 blocks
    const sections = splitSlackSections(rendered, RENDER_SECTION_LIMIT)
    const groups = []
    for (let index = 0; index < sections.length; index += MAX_BLOCKS_PER_MESSAGE) {
      groups.push(sections.slice(index, index + MAX_BLOCKS_PER_MESSAGE))
    }
    // 安全：日志只记长度 / 块数 / 消息数，不记正文
    safeLog(`[slack] 长文分块发送：length=${cpLen(rendered)} blocks=${sections.length} messages=${groups.length}`)
    let delivered = 0
    for (const group of groups) {
      const blocks = group.map((section) => ({ type: 'section', text: { type: 'mrkdwn', text: section } }))
      try {
        await postMessage(chatId, fallbackTextFor(group), blocks)
        delivered += 1
      } catch (error) {
        // 第一条就失败：错误已按 400/403/429 分类，引擎可安全处理
        if (delivered === 0) throw error
        // 已经有部分送达：不能报 DeliveryRejected（引擎会自动重发整条 → 重复刷屏），
        // 按「送达未知」交给用户/手动 /delivery retry。
        safeLog(`[slack] 长文分块发送中断：${delivered}/${groups.length} 条已送达（剩余不自动重发）`)
        throw new Error(truncate(`slack send 长文分块发送中断（${delivered}/${groups.length} 条已送达，剩余送达未知）：${describe(error)}`, MAX_ERROR_LENGTH))
      }
    }
  }

  function sectionBlocks (text) {
    const parts = []
    for (let index = 0; index < text.length;) {
      parts.push(text.slice(index, index + SECTION_LIMIT))
      index += SECTION_LIMIT
    }
    return (parts.length ? parts : ['…']).map((part) => ({
      type: 'section',
      text: { type: 'mrkdwn', text: part },
    }))
  }

  function actionBlocks (buttons) {
    const blocks = []
    for (let index = 0; index < buttons.length; index += 5) {
      blocks.push({
        type: 'actions',
        elements: buttons.slice(index, index + 5).map((button) => ({
          type: 'button',
          text: { type: 'plain_text', text: clip(button.label, BUTTON_TEXT_LIMIT) || '…', emoji: true },
          action_id: clip(button.token, ACTION_ID_LIMIT),
          value: clip(button.token, BUTTON_VALUE_LIMIT),
        })),
      })
    }
    return blocks
  }

  /**
   * 按钮消息：Block Kit section + actions，按钮 value=token。
   * 返回可选的 close(status)：用 chat.update 去掉按钮块（引擎当前忽略返回值，保留给后续里程碑）。
   */
  async function sendChoices (chatId, text, buttons) {
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    const valid = Array.isArray(buttons)
      ? buttons.filter((button) => button && typeof button.label === 'string' && button.label.trim() &&
        typeof button.token === 'string' && button.token)
      : []
    if (valid.length === 0) {
      await send(chatId, payload)
      return
    }
    if (valid.length > MAX_BUTTONS) throw new Error(`Slack 按钮最多 ${MAX_BUTTONS} 个（本次 ${valid.length} 个）`)
    if (valid.some((button) => Buffer.byteLength(button.token, 'utf8') > BUTTON_VALUE_LIMIT)) {
      throw new Error(`Slack 按钮 token 超过 ${BUTTON_VALUE_LIMIT} 字节`)
    }
    parseSlackChatId(chatId)
    const rendered = toSlackMrkdwn(payload)
    const blocks = [...sectionBlocks(rendered), ...actionBlocks(valid.map((button) => ({
      label: button.label.trim(),
      token: button.token,
    })))]
    const sent = await postMessage(chatId, rendered, blocks)
    const route = parseSlackChatId(chatId)
    const ts = typeof sent?.ts === 'string' ? sent.ts : ''
    if (!ts) return
    return {
      // 收口时移除按钮块：避免旧按钮被重复点击。失败只记日志（引擎当前不使用返回值）。
      close: async (status) => {
        const body = `${rendered}\n\n${status}`
        try {
          await slackApi('chat.update', {
            channel: route.channel,
            ts,
            text: body,
            blocks: sectionBlocks(body),
          })
        } catch (error) {
          safeLog(`[slack] 按钮消息收口失败（忽略）：${describe(error)}`)
        }
      },
    }
  }

  /** 两步上传：getUploadURLExternal → POST multipart → completeUploadExternal。 */
  async function sendFile (chatId, file, signal) {
    const route = parseSlackChatId(chatId)
    const name = sanitizeFileName(file?.name) || 'file'
    const data = file?.data
    if (!(data instanceof Uint8Array) || data.length === 0) throw new Error('slack sendFile 未发送：文件内容为空')
    if (data.length > MAX_INPUT_FILES_BYTES) {
      throw new Error(`slack sendFile 未发送：文件超过上传上限（${Math.round(MAX_INPUT_FILES_BYTES / (1024 * 1024))}MB）`)
    }
    if (signal?.aborted) throw new Error('slack sendFile 已取消')
    const combined = [AbortSignal.timeout(UPLOAD_TIMEOUT_MS), signal, lifecycleSignal()]
      .filter((item) => item instanceof AbortSignal)
    const abort = combined.length > 1 ? AbortSignal.any(combined) : combined[0]

    let ticket
    try {
      ticket = await slackApi('files.getUploadURLExternal', { filename: name, length: data.length }, { signal: abort })
    } catch (error) {
      throw classifySendError(error, 'sendFile')
    }
    const uploadUrl = typeof ticket?.upload_url === 'string' ? ticket.upload_url : ''
    const fileId = typeof ticket?.file_id === 'string' ? ticket.file_id : ''
    if (!uploadUrl || !fileId) throw new DeliveryRejected('slack sendFile 失败：上传地址响应缺少 upload_url / file_id（未上传）')

    let target
    try {
      target = validUploadUrl(uploadUrl)
    } catch (error) {
      throw new DeliveryRejected(`slack sendFile 失败：${describe(error)}`)
    }
    const form = new FormData()
    form.append('file', new Blob([data.slice()], { type: 'application/octet-stream' }), name)
    let upload
    try {
      upload = await doFetch(target, {
        method: 'POST',
        body: form,
        redirect: 'error',
        signal: abort,
      })
    } catch (error) {
      throw new Error(truncate(`slack sendFile 上传未完成（送达未知）：${describe(error)}`, MAX_ERROR_LENGTH))
    }
    if (!upload || upload.ok !== true) {
      const status = Number(upload?.status) || 0
      const mapped = new SlackApiError('uploadFile', { status, code: 'upload_failed' })
      throw classifySendError(mapped, 'sendFile')
    }
    try {
      await slackApi('files.completeUploadExternal', {
        files: [{ id: fileId, title: name }],
        channel_id: route.channel,
        ...(route.threadTs ? { thread_ts: route.threadTs } : {}),
      }, { signal: abort })
    } catch (error) {
      throw classifySendError(error, 'sendFile')
    }
  }

  /** 状态表情：success → white_check_mark、error → x、waiting → thinking_face、其余 eyes。失败只记日志。 */
  async function addStatusReaction (message, reactionState) {
    const messageId = typeof message?.messageId === 'string' ? message.messageId : ''
    if (!messageId || reactionState === 'cancelled' || !MESSAGE_TS.test(messageId)) return
    let route
    try {
      route = parseSlackChatId(message.chatId)
    } catch {
      return
    }
    const name = reactionState === 'success' || reactionState === 'ended'
      ? 'white_check_mark'
      : (reactionState === 'error' ? 'x' : (reactionState === 'waiting' ? 'thinking_face' : 'eyes'))
    try {
      await slackApi('reactions.add', { channel: route.channel, timestamp: messageId, name })
    } catch (error) {
      safeLog(`[slack] 状态表情失败（忽略）：${describe(error)}`)
      return
    }
    return name
  }

  // —— Socket Mode ——

  function onSocket (target, type, listener) {
    if (typeof target.addEventListener === 'function') target.addEventListener(type, listener)
    else target[`on${type}`] = listener
  }

  function sendAck (target, envelopeId) {
    try {
      target.send(JSON.stringify({ envelope_id: envelopeId }))
      return true
    } catch {
      safeLog('[slack] 事件确认发送失败')
      return false
    }
  }

  /** 处理一条 Socket Mode 帧：hello / disconnect / 事件（先 ack 再处理）。 */
  function receiveFrame (raw, target, currentGeneration) {
    if (!lifecycle || lifecycle.stopped || currentGeneration !== generation) return
    let envelope
    try {
      envelope = JSON.parse(raw)
    } catch {
      safeLog('[slack] 忽略无法解析的事件帧')
      return
    }
    if (!envelope || typeof envelope !== 'object') return
    if (envelope.type === 'hello') {
      reconnectAttempt = 0
      socketReady = true
      state = 'running'
      statusText = '长连接已建立'
      lastError = ''
      if (helloResolve) {
        const resolve = helloResolve
        helloResolve = undefined
        helloReject = undefined
        clearTimeout(helloTimer)
        resolve()
      }
      return
    }
    if (envelope.type === 'disconnect') {
      const reason = typeof envelope.reason === 'string' ? envelope.reason : ''
      if (reason === 'link_disabled') {
        haltReconnect = true
        statusText = '连接失败，请查看本机日志'
        safeLog('[slack] Socket Mode 链接已被禁用（link_disabled），请检查 Slack 应用设置')
      } else {
        safeLog(`[slack] Socket Mode 断开请求（${reason || 'unknown'}），主动重连`)
      }
      try { target.close(1000, 'disconnect') } catch { /* 已关闭：忽略 */ }
      return
    }
    // 事件必须在 3 秒内确认，且确认不能等业务处理完
    if (typeof envelope.envelope_id === 'string' && envelope.envelope_id) sendAck(target, envelope.envelope_id)
    void acceptEnvelope(envelope).catch((error) => {
      safeLog(`[slack] 事件处理失败（已忽略）：${describe(error)}`)
    })
  }

  async function acceptEnvelope (envelope) {
    if (envelope.type === 'events_api') {
      const payload = envelope.payload
      const event = payload && typeof payload === 'object' ? payload.event : undefined
      if (!event) return
      await acceptEvent(event)
      return
    }
    if (envelope.type === 'interactive') {
      const route = routeInteraction(envelope.payload)
      if (!route) return
      if (typeof handler !== 'function') return
      await invokeHandler({
        chatId: route.chatId,
        userId: route.userId,
        ...(route.username ? { username: route.username } : {}),
        text: '',
        kind: route.kind,
        addressed: true,
        messageId: route.messageId,
        actionToken: route.actionToken,
        context: { type: 'block_actions' },
      })
      return
    }
    // slash_commands / 其它 envelope 类型不在 M4 范围
  }

  async function acceptEvent (event) {
    if (!lifecycle || lifecycle.stopped) return
    const route = routeEvent(event)
    if (!route) return
    if (seenBefore(`${route.channel}:${route.messageId}`)) return
    if (route.threadKey) rememberThread(route.threadKey)
    let media = []
    let hints = []
    if (route.files.length > 0) {
      const loaded = await loadAttachments(route.files, lifecycle)
      media = loaded.media
      hints = loaded.hints
    }
    if (lifecycle?.stopped) return
    // 提示走普通消息（不占用回调，也不影响正文投递）；失败只记日志
    if (hints.length > 0) {
      try {
        await postMessage(route.chatId, hints.join('\n'))
      } catch (error) {
        safeLog(`[slack] 附件失败提示发送失败（忽略）：${describe(error)}`)
      }
    }
    if (!route.text && media.length === 0) {
      if (route.files.length > 0 && hints.length === 0) {
        try { await postMessage(route.chatId, HINT_MEDIA_FAILED) } catch { /* 忽略 */ }
      }
      return
    }
    if (typeof handler !== 'function') return
    await invokeHandler({
      chatId: route.chatId,
      userId: route.userId,
      ...(route.username ? { username: route.username } : {}),
      text: route.text,
      ...(media.length > 0 ? { media } : {}),
      kind: route.kind,
      addressed: true,
      messageId: route.messageId,
      context: { type: event.type, subtype: event.subtype, channelType: event.channel_type },
    })
  }

  /** handler 串行（同连接内保持顺序），单条失败只记日志。 */
  let handlerQueue = Promise.resolve()
  async function invokeHandler (msg) {
    handlerQueue = handlerQueue.then(() => handler?.(msg)).catch((error) => {
      safeLog(`[slack] 处理消息失败（已忽略该条）：${describe(error)}`)
    })
    await handlerQueue
  }

  // hello 握手状态（每次 openSocket 重置）
  let helloResolve
  let helloReject
  let helloTimer
  let haltReconnect = false

  /** 用 App Token 换 wss 地址并连接；resolve 只发生在收到 hello 之后。 */
  async function openSocket () {
    let opened
    try {
      opened = await slackApi('apps.connections.open', {}, { token: appToken, timeoutMs: 15_000 })
    } catch (error) {
      // App Token 失效/缺 scope：给出可操作的提示，而不是让 user 猜 invalid_auth
      if (fatalSlack(error)) throw credentialError(APP_TOKEN_HINT)
      throw error
    }
    const url = validSocketUrl(opened.url)
    // 每条连接一个独立的 generation：旧连接的迟到事件（close/message）不能影响新连接
    const currentGeneration = ++generation
    const target = new WebSocketCtor(url)
    socket = target
    socketReady = false
    state = 'connecting'
    statusText = '连接中'

    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (error) => {
        if (settled) return
        settled = true
        if (helloTimer) {
          clearTimeout(helloTimer)
          helloTimer = undefined
        }
        helloResolve = undefined
        helloReject = undefined
        if (error) reject(error)
        else resolve()
      }
      helloResolve = () => finish()
      helloReject = (error) => finish(error)
      helloTimer = setTimeout(() => {
        helloTimer = undefined
        safeLog('[slack] Socket Mode 握手超时')
        try { target.close(1000, 'timeout') } catch { /* 忽略 */ }
        finish(new Error('Slack Socket Mode 握手超时'))
      }, HELLO_TIMEOUT_MS)
      helloTimer.unref?.()

      onSocket(target, 'open', () => {
        if (currentGeneration !== generation || !lifecycle || lifecycle.stopped) return
        statusText = '连接中'
      })
      onSocket(target, 'message', (messageEvent) => {
        if (currentGeneration !== generation) return
        const raw = typeof messageEvent?.data === 'string'
          ? messageEvent.data
          : (messageEvent?.data === undefined ? '' : String(messageEvent.data))
        if (!raw) return
        receiveFrame(raw, target, currentGeneration)
      })
      onSocket(target, 'close', (closeEvent) => {
        if (currentGeneration !== generation) return
        if (socket === target) socket = undefined
        socketReady = false
        if (haltReconnect) {
          finish(new Error('Slack Socket Mode 链接被禁用'))
          return
        }
        if (!lifecycle || lifecycle.stopped) {
          finish(Object.assign(new Error('已停止'), { name: 'AbortError' }))
          return
        }
        const code = Number(closeEvent?.code) || 0
        lastError = code ? `连接断开（code ${code}）` : '连接断开'
        state = 'disconnected'
        statusText = '重连中'
        finish(new Error('Slack Socket Mode 连接断开'))
        // 已经 hello 过的连接断开由这里统一重连；start 期间的断线交给 start 的 catch 决定是否重连
        if (!startTask) scheduleReconnect()
      })
      onSocket(target, 'error', () => {
        if (currentGeneration === generation && lifecycle && !lifecycle.stopped) {
          safeLog('[slack] Socket WebSocket 错误（等待关闭事件后重连）')
        }
      })
    })
  }

  function clearReconnectTimer () {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  function scheduleReconnect () {
    if (!lifecycle || lifecycle.stopped || haltReconnect || reconnectTimer) return
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]
    reconnectAttempt += 1
    state = 'reconnecting'
    statusText = '重连中'
    safeLog(`[slack] ${Math.ceil(delay / 1000)}s 后重连`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!lifecycle || lifecycle.stopped) return
      connectOnce().then(() => {
        if (!lifecycle || lifecycle.stopped) return
        state = 'running'
        statusText = '长连接已建立'
        lastError = ''
        reconnectAttempt = 0
        safeLog('[slack] 重连成功')
      }).catch((error) => {
        if (!lifecycle || lifecycle.stopped) return
        if (fatalSlack(error)) {
          statusText = '连接失败，请查看本机日志'
          safeLog(`[slack] 重连失败（凭据错误，不再重试）：${describe(error)}`)
          return
        }
        lastError = describe(error)
        safeLog(`[slack] 重连失败：${lastError}`)
        scheduleReconnect()
      })
    }, delay)
    reconnectTimer.unref?.()
  }

  /** 一次完整的连接尝试：必要时取 bot 身份 → 换 wss → 连接 → 等 hello。 */
  async function connectOnce () {
    if (!botUserId) {
      let identity
      try {
        identity = await slackApi('auth.test', {}, { timeoutMs: 15_000 })
      } catch (error) {
        if (fatalSlack(error)) throw credentialError(BOT_TOKEN_HINT)
        throw error
      }
      if (typeof identity.user_id !== 'string' || !identity.user_id) throw credentialError('Slack auth.test 未返回 bot user_id，请确认 Bot Token 可用')
      botUserId = identity.user_id
      loadThreads(botUserId)
    }
    if (!lifecycle || lifecycle.stopped) return
    await openSocket()
  }

  // —— 生命周期 ——

  async function doStart () {
    state = 'starting'
    statusText = '连接中'
    lastError = ''
    haltReconnect = false
    reconnectAttempt = 0
    socketReady = false
    generation += 1
    clearReconnectTimer()
    lifecycleController = new AbortController()
    lifecycle = { stopped: false }
    seenEvents.clear()
    try {
      // 前缀错误直接给可操作的提示，不要等 auth.test 回一个 invalid_auth
      if (!BOT_TOKEN_PREFIX.test(token)) throw credentialError(BOT_TOKEN_HINT)
      if (!APP_TOKEN_PREFIX.test(appToken)) throw credentialError(APP_TOKEN_HINT)
      await connectOnce()
      if (lifecycle?.stopped) {
        state = 'stopped'
        statusText = '已停止'
        return
      }
      state = 'running'
      statusText = '长连接已建立'
      safeLog('[slack] Socket Mode 已连接')
    } catch (error) {
      if (!lifecycle || lifecycle.stopped) {
        state = 'stopped'
        statusText = '已停止'
        return
      }
      if (fatalSlack(error) || haltReconnect) {
        state = 'error'
        lastError = describe(error) || 'Socket Mode 链接被禁用'
        statusText = `错误：${lastError}`
        throw new Error(lastError)
      }
      // 网络/5xx：保留适配器靠退避自动恢复，不把 manager 拖进错误态
      state = 'reconnecting'
      lastError = describe(error)
      statusText = '重连中'
      safeLog(`[slack] 启动时未就绪，将自动重连：${lastError}`)
      scheduleReconnect()
    }
  }

  async function start () {
    if (['running', 'connecting', 'reconnecting', 'disconnected'].includes(state)) return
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
    if (current) current.stopped = true
    const pendingStart = startTask
    if (pendingStart) await pendingStart.catch(() => {})
    const late = lifecycle
    if (late && !late.stopped) late.stopped = true
    clearReconnectTimer()
    haltReconnect = false
    generation += 1
    try { lifecycleController?.abort() } catch { /* 已 abort：忽略 */ }
    lifecycleController = null
    const closing = socket
    socket = undefined
    socketReady = false
    if (closing) {
      try { closing.close(1000, 'stopped') } catch { /* 已关闭：忽略 */ }
    }
    lifecycle = null
    helloResolve = undefined
    helloReject = undefined
    if (helloTimer) {
      clearTimeout(helloTimer)
      helloTimer = undefined
    }
    if (state !== 'idle') state = 'stopped'
    statusText = '已停止'
  }

  function status () {
    if (state === 'running') {
      if (lastError) return `长连接已建立（最近错误：${lastError}）`
      return '长连接已建立'
    }
    if (state === 'reconnecting' || state === 'disconnected') return lastError ? `重连中：${lastError}` : '重连中'
    if (state === 'starting' || state === 'connecting') return '连接中'
    if (state === 'error') return `错误：${lastError || '连接失败'}`
    if (state === 'stopped') return '已停止'
    return '未启动'
  }

  // —— 诊断 ——

  function classifyProbeError (error) {
    if (!(error instanceof SlackApiError)) {
      return { status: 'unverified', reason: 'unknown-error' }
    }
    if (error.aborted) return { status: 'unverified', reason: 'aborted' }
    if (error.timeout) return { status: 'unverified', reason: 'timeout' }
    if (error.network) return { status: 'unverified', reason: 'network-error' }
    if (AUTH_ERRORS.has(error.code)) return { status: 'failed', reason: 'unauthorized' }
    if (error.status === 401 || error.status === 403) return { status: 'failed', reason: 'unauthorized' }
    if (error.status === 429 || error.code === 'ratelimited') return { status: 'unverified', reason: 'rate-limited' }
    if (error.status >= 500) return { status: 'unverified', reason: 'network-error' }
    return { status: 'failed', reason: 'rejected' }
  }

  /** 只读诊断：auth.test（Bot 身份）+ 现有 Socket 连接本地状态；不建连接、不发消息。 */
  async function probe (signal) {
    const checks = []
    const credentialsStart = Date.now()
    checks.push({ id: 'credentials', status: 'passed', durationMs: Date.now() - credentialsStart })

    if (signal?.aborted) {
      checks.push({ id: 'bot', status: 'unverified', reason: 'aborted' })
      checks.push({ id: 'connection', status: 'unverified', reason: 'aborted' })
      return checks
    }

    const botStart = Date.now()
    try {
      const identity = await slackApi('auth.test', {}, { timeoutMs: PROBE_TIMEOUT_MS, signal })
      if (typeof identity.user_id !== 'string' || !identity.user_id) {
        checks.push({ id: 'bot', status: 'failed', durationMs: Date.now() - botStart, reason: 'invalid-response' })
      } else {
        checks.push({ id: 'bot', status: 'passed', durationMs: Date.now() - botStart })
      }
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'bot', status: verdict.status, durationMs: Date.now() - botStart, reason: verdict.reason })
      checks.push({ id: 'connection', status: 'unverified', reason: 'bot-unavailable' })
      return checks
    }

    if (state === 'running' && socketReady) checks.push({ id: 'connection', status: 'passed' })
    else if (state === 'error') checks.push({ id: 'connection', status: 'failed', reason: 'connect-failed' })
    else checks.push({ id: 'connection', status: 'unverified', reason: state === 'reconnecting' ? 'reconnecting' : 'not-connected' })
    return checks
  }

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'slack',
    platform: 'slack',
    label: typeof label === 'string' && label ? label : PLATFORM_LABEL,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    start,
    stop,
    status,
    setMessageHandler (next) {
      handler = typeof next === 'function' ? next : undefined
    },
    send,
    sendChoices,
    sendFile,
    addStatusReaction,
    canDeliverDeferred () {
      return state === 'running' && socketReady
    },
    probe,
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
