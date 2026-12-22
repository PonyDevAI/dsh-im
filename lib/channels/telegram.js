// dsh-im · Telegram 渠道适配器（M2：图片/文件入站 + 文件出站 + 按钮回调 + 状态反馈）
//
// 职责边界：只做「连接 Telegram + 收发消息」——getMe/webhook 校验、长轮询、offset 游标、
// 入站归一化（含图片/文件下载）、纯文本/按钮/文件发送、typing、状态表情。准入、会话、队列、
// 投递、审批全在 engine；这里不做业务判断。
//
// 安全约定：config.token 只存在于内存。任何进入日志、错误 message、status 字符串的文本
// 都先过 redact()（bot<token> → bot***），错误 cause 也会被脱敏后再挂上去。
// 图片/文件下载 URL 里带 token，所以：只允许由 getFile 返回的 file_path 拼 URL（不信任 update
// 里的任何 URL）、强制 redirect:'error'（不跟随重定向，避免 token 被转到第三方）、大小/魔数校验。
//
// 协议依据：https://core.telegram.org/bots/api
import { join } from 'node:path'

import {
  DeliveryRejected,
  MAX_IMAGE_BYTES,
  MAX_INPUT_FILES_BYTES,
  assertAdapter,
  normalizeImageMedia,
} from './contract.js'
import { CHANNEL_META } from './registry.js'
import { readJsonFile, writeJsonAtomic } from '../store.js'

const TELEGRAM_API = 'https://api.telegram.org'

// —— 关键魔法值与依据 ——
// 单条文本上限由 registry 统一维护（telegram.maxMessageLength = 4000），这里直接复用，
// 避免适配器和平台元数据两处数字漂移。
const MAX_MESSAGE_LENGTH = CHANNEL_META.telegram.maxMessageLength
// getUpdates 的 timeout 参数是「服务端最多挂起多久」。取 25s：比常见 30s 的代理/防火墙空闲
// 超时短（避免每轮都被中间设备掐断），又比 5~10s 明显省请求量；停止时也最多等一轮长轮询。
const POLL_TIMEOUT_SECONDS = 25
// 本地请求超时必须大于上面的服务端 timeout（25s + 10s 网络余量），否则正常的长轮询
// 会被自己的超时掐断，变成「每 25s 一次假失败」。
const POLL_REQUEST_TIMEOUT_MS = 35_000
// 轮询请求失败后的固定退避，3s（与 im-connect 实测值一致）。不做指数增长：429 由平台
// retry_after 主导，其余失败（网络抖动/5xx）通常几秒内恢复，且固定退避便于日志判读。
const RETRY_DELAY_MS = 3_000
// 普通 API 调用（getMe/sendMessage）超时。Telegram 正常 <1s，30s 覆盖移动网络卡顿；
// 超时属于「送达未知」，绝不能自动重发。
const API_TIMEOUT_MS = 30_000
// 诊断是用户在设置页点出来的交互操作，10s 内必须给结论，不能让 UI 一直转圈。
const PROBE_TIMEOUT_MS = 10_000
// 错误摘要 / 日志截断：避免把平台长正文（可能含用户内容或 token）写进状态和日志。
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500

// 入站图片下载超时：10MB 在移动网络下的正常耗时远小于 30s；超时按下载失败回提示。
const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000
// 入站文件上限：直接复用契约的累计文件上限（20MB，与宿主附件限制一致；也是 Bot API 允许
// bot 下载的最大文件）。超限回提示而不是静默丢，避免适配器与契约两处数字漂移。
const MAX_INBOUND_FILE_BYTES = MAX_INPUT_FILES_BYTES
// 文件下载超时：20MB 在慢速移动网络下可能接近 60s，给到 60s；超时按下载失败回提示。
const FILE_DOWNLOAD_TIMEOUT_MS = 60_000
// 出站上传（sendDocument）：大文件上传可能要几十秒，120s 与参考实现一致。
const UPLOAD_TIMEOUT_MS = 120_000
// 上传文件名长度上限（字符）：只保留 basename 后再截断，避免超长文件名被平台 400。
const MAX_UPLOAD_NAME_LENGTH = 120
// Bot API 限制：callback_data 1–64 字节；按钮文字 ≤64 字节（都是 UTF-8 字节数，不是字符数）。
const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64
const TELEGRAM_BUTTON_TEXT_MAX_BYTES = 64
// 状态表情映射：state 由 engine 传（queued/processing/waiting/success/error/cancelled）。
// cancelled 不是表情，而是「移除 reaction」（reaction: []）。
const REACTION_EMOJI = {
  queued: '👀',
  processing: '👀',
  waiting: '🤔',
  success: '👍',
  ended: '👍',
  error: '👎',
}
// 只有「能识别但取不到字节」的媒体（voice/audio/video/...）且没有文字时的提示。
const UNSUPPORTED_MEDIA_HINT = '暂不支持该类型的媒体（目前支持图片与文件），请改用文字描述或重新发送。'
// 入站媒体获取失败时给用户的提示（不丢文字：正文仍会交给 engine）。
const MEDIA_FAILURE_HINTS = {
  image: {
    'too-large': `图片超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB，已忽略这张图；消息中的文字仍会照常处理。`,
    unsupported: '图片格式不受支持（仅 PNG/JPEG/GIF/WebP），已忽略这张图；消息中的文字仍会照常处理。',
    'download-failed': '图片下载失败，已忽略这张图；消息中的文字仍会照常处理。',
  },
  file: {
    'too-large': `文件超过 ${Math.round(MAX_INBOUND_FILE_BYTES / (1024 * 1024))}MB，已忽略这个文件；消息中的文字仍会照常处理。`,
    'download-failed': '文件下载失败，已忽略这个文件；消息中的文字仍会照常处理。',
  },
}

/**
 * Telegram Bot API 调用失败。所有字段都是本地确定的，message 在构造时已脱敏。
 * 不导出：宿主只看 send 抛出的 DeliveryRejected / Error。
 */
class TelegramApiError extends Error {
  constructor (method, info = {}) {
    const statusPart = info.status ? ` ${info.status}` : ''
    const detailPart = info.description ? ` ${info.description}` : ''
    super(`${method}${statusPart}${detailPart}`.trim())
    this.name = 'TelegramApiError'
    this.method = method
    this.status = Number.isFinite(info.status) ? info.status : 0
    this.description = info.description || ''
    this.retryAfterMs = Number.isFinite(info.retryAfterMs) ? info.retryAfterMs : 0
    this.network = Boolean(info.network)
    this.timeout = Boolean(info.timeout)
    this.aborted = Boolean(info.aborted)
    if (info.cause !== undefined) this.cause = info.cause
  }
}

/**
 * 入站媒体（图片/文件）获取失败。kind 区分 image/file，code 是稳定原因码
 * （too-large/unsupported/download-failed）；message 只用本地固定文案，绝不含下载 URL / token。
 */
class MediaInputError extends Error {
  constructor (kind, code, message, cause) {
    super(message)
    this.name = 'MediaInputError'
    this.kind = kind
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

/** 可被 AbortSignal 打断的 sleep：stop() 时立刻醒来，不留悬挂定时器。 */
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

/**
 * 解析适配器内部会话键：普通会话 "<chatId>"，论坛/话题群 "<chatId>:<threadId>"。
 * chatId 为数字串时还原成 number（负数群 id 同样适用），否则按 @channel 之类的字符串透传。
 */
export function parseTelegramChatId (chatId) {
  const raw = String(chatId ?? '').trim()
  if (!raw) throw new Error('telegram chatId 不能为空')
  const index = raw.indexOf(':')
  const head = index < 0 ? raw : raw.slice(0, index)
  if (!head) throw new Error('telegram chatId 格式不正确')
  const threadText = index < 0 ? '' : raw.slice(index + 1)
  const threadId = /^[1-9]\d{0,15}$/.test(threadText) ? Number(threadText) : undefined
  return {
    chatId: /^-?\d{1,20}$/.test(head) && Number.isSafeInteger(Number(head)) ? Number(head) : head,
    ...(threadId !== undefined ? { threadId } : {}),
  }
}

/** 截断文件名但尽量保留扩展名（平台按扩展名判类型，超长名只截 stem）。 */
function truncateFileName (name, maxLength) {
  const text = String(name ?? '')
  if (text.length <= maxLength) return text
  const dot = text.lastIndexOf('.')
  const ext = dot > 0 && text.length - dot <= 12 ? text.slice(dot) : ''
  const stem = ext ? text.slice(0, dot) : text
  const room = Math.max(1, maxLength - ext.length)
  return `${stem.slice(0, room)}${ext}`
}

/** 只保留文件名本身（防路径穿越 / 控制字符 / 超长），空或 '.'/'..' 视为无文件名。 */
function sanitizeFileName (value) {
  if (typeof value !== 'string') return ''
  const base = value.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return truncateFileName(cleaned, MAX_UPLOAD_NAME_LENGTH)
}

/** 按 UTF-8 字节数截断（Bot API 的按钮文字/ callback_data 上限都是字节，不是字符）。 */
function truncateUtf8 (value, maxBytes) {
  const text = String(value ?? '')
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let used = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > maxBytes) break
    out += char
    used += size
  }
  return out
}

/** 入站媒体获取失败的用户可读提示（固定文案，不含 URL / token）。 */
function mediaFailureHint (error) {
  const kind = error instanceof MediaInputError && MEDIA_FAILURE_HINTS[error.kind] ? error.kind : 'image'
  const code = error instanceof MediaInputError && MEDIA_FAILURE_HINTS[kind][error.code] ? error.code : 'download-failed'
  return MEDIA_FAILURE_HINTS[kind][code]
}

/** 文件 MIME 只接受 `type/subtype` 形态；不可信字段不进 mediaType（也不进日志）。 */
function sanitizeMediaType (value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9.+-]*\/[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(text)) return ''
  return text
}

/**
 * 入站媒体收集：把 photo/document/voice/... 归一化成 ImMedia 元数据。
 * 图片（photo 最大一档 / mime_type 为 image/* 的 document）与文件（非图片 document）只返回
 * 「下载源」描述，由调用方在确认要处理这条消息后下载字节；其余媒体（voice/audio/video/...）
 * 只保留元数据（data 留空）。
 * 任何字段异常都吞掉：不能因为媒体识别失败丢掉文字。
 *   `unsupported` 是「能识别但取不到字节」的元数据（voice/audio/video/... 与没有 file_id 的
 *   document）。engine 会把任何 kind:'file' 的 media 当文件上传，所以这些条目只在
 *   「未 addressed 的群消息」里作为占位放回 media（那种消息会在准入阶段被忽略）。
 * @returns {{
 *   media: object[],
 *   image?: { fileId: string, fileSize?: number, name?: string, declaredType: string },
 *   file?: { fileId: string, fileSize?: number, name?: string, declaredType?: string },
 *   unsupported: object[],
 * }}
 */
function collectMedia (message) {
  const media = []
  const unsupported = []
  let image
  let file
  if (!message || typeof message !== 'object') return { media, image, file, unsupported }
  try {
    const photos = Array.isArray(message.photo)
      ? message.photo.filter((item) => item && typeof item === 'object' && typeof item.file_id === 'string' && item.file_id)
      : []
    if (photos.length > 0) {
      // photo 是同一张图的多档尺寸：取像素面积最大的一档（Telegram 不保证顺序）
      const best = photos.reduce((acc, item) => {
        const area = Number(item.width) * Number(item.height)
        const bestArea = Number(acc.width) * Number(acc.height)
        return Number.isFinite(area) && (!Number.isFinite(bestArea) || area > bestArea) ? item : acc
      })
      const fileSize = Number(best.file_size)
      image = {
        fileId: best.file_id,
        ...(Number.isFinite(fileSize) && fileSize > 0 ? { fileSize } : {}),
        declaredType: 'image/jpeg', // photo 由 Telegram 转码成 JPEG；最终以字节魔数为准
      }
    }
    const document = message.document
    if (document && typeof document === 'object') {
      const mediaType = sanitizeMediaType(document.mime_type) || undefined
      const name = sanitizeFileName(document.file_name)
      const fileSize = Number(document.file_size)
      const isImage = Boolean(mediaType && mediaType.toLowerCase().startsWith('image/'))
      const hasFileId = typeof document.file_id === 'string' && document.file_id
      if (!image && isImage && hasFileId) {
        image = {
          fileId: document.file_id,
          ...(Number.isFinite(fileSize) && fileSize > 0 ? { fileSize } : {}),
          ...(name ? { name } : {}),
          declaredType: mediaType,
        }
      } else if (!isImage && hasFileId) {
        // 非图片文档（pdf/zip/txt/...)：M2 下载字节；audio/voice 等其它字段仍只留元数据
        file = {
          fileId: document.file_id,
          ...(Number.isFinite(fileSize) && fileSize > 0 ? { fileSize } : {}),
          ...(name ? { name } : {}),
          ...(mediaType ? { declaredType: mediaType } : {}),
        }
      } else {
        // 无 file_id / 已有 photo 时的第二份媒体：只能留元数据（进不了 media，见 unsupported 注释）
        unsupported.push({
          kind: 'file',
          ...(mediaType ? { mediaType } : {}),
          ...(name ? { name } : {}),
        })
      }
    }
    for (const key of ['voice', 'audio', 'video', 'video_note', 'animation']) {
      const item = message[key]
      if (!item || typeof item !== 'object') continue
      const mediaType = sanitizeMediaType(item.mime_type) || undefined
      const name = sanitizeFileName(item.file_name)
      unsupported.push({ kind: 'file', ...(mediaType ? { mediaType } : {}), ...(name ? { name } : {}) })
    }
  } catch {
    // 媒体字段结构异常：保留已识别的部分，绝不因此吞掉整条消息
  }
  return { media, image, file, unsupported }
}

/**
 * 未处理消息（如群里没 @bot）的图片占位：保持 M0 的「有媒体就投递」语义，但不下载字节。
 * 这类消息会由 engine 的准入判定忽略，不会进入媒体解析。
 */
function imagePlaceholder (image) {
  return {
    kind: 'image',
    ...(image.declaredType ? { mediaType: image.declaredType } : {}),
    ...(image.name ? { name: image.name } : {}),
  }
}

/** 未处理消息里非图片文档的占位（不下载字节，只保留元数据，保持「有媒体就投递」语义）。 */
function filePlaceholder (file) {
  return {
    kind: 'file',
    ...(file.declaredType ? { mediaType: file.declaredType } : {}),
    ...(file.name ? { name: file.name } : {}),
  }
}

/** 读下载响应体，边读边卡上限，不信任 content-length 也不会因缺 header 超限。 */
async function readLimitedBytes (response, limit, kind) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    throw new MediaInputError(kind, 'too-large', '内容超过大小限制')
  }
  const reader = response?.body && typeof response.body.getReader === 'function' ? response.body.getReader() : undefined
  if (!reader) {
    if (typeof response?.arrayBuffer !== 'function') {
      throw new MediaInputError(kind, 'download-failed', '下载失败')
    }
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > limit) throw new MediaInputError(kind, 'too-large', '内容超过大小限制')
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
      if (total > limit) throw new MediaInputError(kind, 'too-large', '内容超过大小限制')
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

/** 去掉正文里对本 bot 的 @mention，让 "＠bot /help" 能被 engine 当命令解析（大小写不敏感）。 */
function stripBotMention (text, username) {
  if (!text || !username) return text
  // 只对合法 Bot username 做替换（Telegram 用户名只含字母数字下划线），避免把正文当正则
  if (!/^[A-Za-z0-9_]+$/.test(username)) return text
  const stripped = text.replace(new RegExp(`@${username}\\b`, 'gi'), '')
  if (stripped === text) return text
  return stripped.replace(/[ \t]{2,}/g, ' ').trim()
}

/**
 * 群聊是否真的叫到机器人：回复 bot 的消息，或 entities/caption_entities 里含 @本 bot 的 mention。
 * 私聊由调用方直接判 true，不走这里。
 */
function isAddressedToBot (message, botId, username) {
  const replyFrom = message?.reply_to_message?.from?.id
  if (botId && replyFrom !== undefined && replyFrom !== null && String(replyFrom) === botId) return true
  if (!username) return false
  const text = typeof message?.text === 'string'
    ? message.text
    : (typeof message?.caption === 'string' ? message.caption : '')
  if (!text) return false
  const entities = []
  if (Array.isArray(message.entities)) entities.push(...message.entities)
  if (Array.isArray(message.caption_entities)) entities.push(...message.caption_entities)
  const needle = `@${username.toLowerCase()}`
  return entities.some((entity) => {
    if (!entity || entity.type !== 'mention') return false
    if (!Number.isInteger(entity.offset) || !Number.isInteger(entity.length)) return false
    // entities 的 offset/length 是 UTF-16 code unit，与 JS slice 一致
    return text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === needle
  })
}

/**
 * 创建 Telegram 渠道适配器。
 * @param {{ accountId?: string, label?: string, config?: { token?: string }, cursorDir?: string,
 *   log?: (line: string) => void, fetchImpl?: typeof fetch }} options
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createTelegramChannel (options = {}) {
  const { accountId, label, config, cursorDir, log, fetchImpl } = options || {}
  const token = typeof config?.token === 'string' ? config.token.trim() : ''
  if (!token) throw new Error('Telegram 渠道缺少 config.token（Bot Token），无法创建适配器')
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('当前运行环境没有 fetch，Telegram 渠道不可用')
  const cursorFile = typeof cursorDir === 'string' && cursorDir ? join(cursorDir, 'cursor.json') : ''
  const notify = typeof log === 'function' ? log : () => {}

  // —— 状态 ——
  let state = 'idle' // idle | starting | running | stopped | error
  let lifecycle = null // { stopped: boolean, controller: AbortController, signal: AbortSignal }
  let pollTask = null
  let startTask = null
  let handler
  let botId = ''
  let username = ''
  let lastError = ''
  let offset = 0
  let persistedOffset = 0
  let cursorWriteWarned = false

  // —— 脱敏 / 日志 ——

  /** 把 URL 或错误文本里的 token 抹掉：bot<token> → bot***，裸 token → ***。 */
  function redact (text) {
    const value = typeof text === 'string' ? text : String(text ?? '')
    let out = value.split(`bot${token}`).join('bot***')
    out = out.split(token).join('***')
    // 防御性兜底：任何形如 "<数字>:<30+ token 字符>" 的串都当凭据处理
    return out.replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, 'bot***')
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
      // 宿主 logger 抛错不能影响轮询
    }
  }

  /** 挂到 Error.cause 之前先脱敏；原文不含 token 时保留原对象，方便宿主调试。 */
  function sanitizeCause (error) {
    if (!(error instanceof Error)) return undefined
    const message = redact(error.message || error.name || '')
    if (message === error.message) return error
    const copy = new Error(message)
    copy.name = error.name
    if (typeof error.code === 'string') copy.code = error.code
    return copy
  }

  // —— cursor.json（offset 游标）——
  if (cursorFile) {
    try {
      const { value, corrupt } = readJsonFile(cursorFile, null)
      if (corrupt) safeLog('[telegram] cursor.json 解析失败，已备份损坏文件并从 offset 0 开始')
      const candidate = Number(value?.offset)
      if (Number.isSafeInteger(candidate) && candidate >= 0) {
        offset = candidate
        persistedOffset = candidate
      }
    } catch (error) {
      safeLog(`[telegram] 读取 cursor.json 失败，将从 offset 0 开始：${describe(error)}`)
    }
  }

  /** 原子写 offset（0600）。写失败只提示一次，不影响收消息。 */
  function persistOffset () {
    if (!cursorFile || offset === persistedOffset) return
    try {
      writeJsonAtomic(cursorFile, { offset })
      persistedOffset = offset
    } catch (error) {
      if (!cursorWriteWarned) {
        cursorWriteWarned = true
        safeLog(`[telegram] 写入 cursor.json 失败（后续不再提示）：${describe(error)}`)
      }
    }
  }

  // —— Bot API ——

  /** 解析 Bot API 响应：成功取 result，失败抛 TelegramApiError（message 已脱敏，不含 URL / token）。 */
  async function parseApiResponse (method, response) {
    let data
    try {
      data = await response.json()
    } catch {
      data = undefined
    }
    if (!data || data.ok !== true) {
      const retryAfter = Number(data?.parameters?.retry_after)
      throw new TelegramApiError(method, {
        status: Number.isFinite(data?.error_code) ? data.error_code : (response?.status ?? 0),
        description: typeof data?.description === 'string' ? truncate(redact(data.description), MAX_ERROR_LENGTH) : '',
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.round(retryAfter * 1000) : 0,
      })
    }
    return data.result
  }

  /**
   * 调一次 Bot API。返回 result；失败抛 TelegramApiError（内部类型，message 已脱敏）。
   * 注意：URL 里带 token，所以错误只描述 method/状态码，不回传 URL。
   */
  async function api (method, body, apiOptions = {}) {
    const timeoutMs = Number.isFinite(apiOptions.timeoutMs) ? apiOptions.timeoutMs : API_TIMEOUT_MS
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = apiOptions.signal ? AbortSignal.any([apiOptions.signal, timeoutSignal]) : timeoutSignal
    let response
    try {
      response = await doFetch(`${TELEGRAM_API}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal,
      })
    } catch (error) {
      const aborted = apiOptions.signal?.aborted === true
      const timedOut = timeoutSignal.aborted
      throw new TelegramApiError(method, {
        network: true,
        aborted,
        timeout: timedOut,
        description: aborted ? '请求已取消' : (timedOut ? '请求超时' : '网络请求失败'),
        cause: sanitizeCause(error),
      })
    }
    return await parseApiResponse(method, response)
  }

  // —— 入站 ——

  /**
   * 下载入站媒体字节（图片/文件共用）。安全约束（全部是硬要求，改动需同步 docs/telegram.md）：
   * - URL 只能由 getFile 返回的 file_path 拼出，绝不使用 update / 调用方给的任何 URL；
   * - `redirect: 'error'`：带 token 的下载 URL 不允许跟随重定向（防止 token 被转发给第三方）；
   * - 平台声明大小 + content-length + 边读边卡上限，三重限制 limit；
   * - 失败只抛 MediaInputError（固定文案，无 URL / token），调用方回提示但保留文字。
   */
  async function fetchInboundMedia (source, { kind, limit, timeoutMs }) {
    const label = kind === 'image' ? '图片' : '文件'
    const tooLarge = `${label}超过大小限制`
    const failed = `${label}下载失败`
    if (source.fileSize !== undefined && source.fileSize > limit) {
      throw new MediaInputError(kind, 'too-large', tooLarge)
    }
    let file
    try {
      file = await api('getFile', { file_id: source.fileId }, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      throw new MediaInputError(kind, 'download-failed', failed, sanitizeCause(error))
    }
    const filePath = typeof file?.file_path === 'string' ? file.file_path : ''
    // file_path 由平台给出，仍严格校验：只允许安全字符、必须有扩展名、不允许空段 / '.' / '..'
    if (!/^[A-Za-z0-9_/-]+\.[A-Za-z0-9]+$/.test(filePath) ||
      filePath.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new MediaInputError(kind, 'download-failed', `${label}路径无效`)
    }
    const declaredSize = Number(file?.file_size)
    if (Number.isFinite(declaredSize) && declaredSize > limit) {
      throw new MediaInputError(kind, 'too-large', tooLarge)
    }
    let response
    try {
      response = await doFetch(`${TELEGRAM_API}/file/bot${token}/${filePath}`, {
        method: 'GET',
        // 关键：带 token 的下载 URL 不允许被重定向到别的地址
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new MediaInputError(kind, 'download-failed', failed, sanitizeCause(error))
    }
    if (!response || response.ok !== true) {
      throw new MediaInputError(kind, 'download-failed', failed)
    }
    let data
    try {
      data = await readLimitedBytes(response, limit, kind)
    } catch (error) {
      if (error instanceof MediaInputError) throw error
      throw new MediaInputError(kind, 'download-failed', failed, sanitizeCause(error))
    }
    if (data.length === 0) throw new MediaInputError(kind, 'download-failed', failed)
    return { data, filePath }
  }

  /** 入站图片：下载后按字节魔数校验（normalizeImageMedia），不信任 mime_type / 文件名。 */
  async function downloadInboundImage (image) {
    const { data } = await fetchInboundMedia(image, {
      kind: 'image',
      limit: MAX_IMAGE_BYTES,
      timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
    })
    try {
      return normalizeImageMedia({ kind: 'image', data, ...(image.name ? { name: image.name } : {}) })
    } catch {
      throw new MediaInputError('image', 'unsupported', '图片格式不受支持')
    }
  }

  /** 入站文件：name 取 basename(file_name || file_path)，mediaType 只保留可信形态的声明值。 */
  async function downloadInboundFile (file) {
    const { data, filePath } = await fetchInboundMedia(file, {
      kind: 'file',
      limit: MAX_INBOUND_FILE_BYTES,
      timeoutMs: FILE_DOWNLOAD_TIMEOUT_MS,
    })
    const name = file.name || sanitizeFileName(filePath) || 'file'
    return {
      kind: 'file',
      data,
      name,
      ...(file.declaredType ? { mediaType: file.declaredType } : {}),
    }
  }

  /** 入站媒体失败提示（best-effort）：失败只记日志，绝不影响消息处理，也不重试。 */
  async function sendMediaHint (chatId, notice) {
    let route
    try {
      route = parseTelegramChatId(chatId)
    } catch (error) {
      safeLog(`[telegram] 媒体提示未发送：${describe(error)}`)
      return
    }
    const body = { chat_id: route.chatId, text: notice, disable_web_page_preview: true }
    if (route.threadId !== undefined) body.message_thread_id = route.threadId
    try {
      await api('sendMessage', body, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      safeLog(`[telegram] 媒体失败提示未发送（忽略）：${describe(error)}`)
    }
  }

  /**
   * 按钮回调归一化：先 answerCallbackQuery（失败只记日志），再把点击变成一条
   * text=''、actionToken=callback_query.data 的 ImMessage（chatId/userId/messageId/kind 都来自
   * callback.message 及其 chat）。token 之外的字段一律不信任，语义映射在 Host 的 ChoiceStore。
   */
  async function handleCallbackQuery (callback, update) {
    if (!callback || typeof callback !== 'object') return
    const callbackId = callback.id === undefined || callback.id === null ? '' : String(callback.id)
    if (!callbackId) return
    try {
      await api('answerCallbackQuery', { callback_query_id: callbackId }, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      // 回执失败不影响继续处理：用户最多看到一个未关闭的转圈
      safeLog(`[telegram] 按钮回执失败（已继续处理）：${describe(error)}`)
    }
    if (callback.from?.is_bot === true) return
    const message = callback.message
    const chat = message?.chat
    if (!chat || typeof chat !== 'object' || chat.id === undefined || chat.id === null) return
    const chatType = chat.type
    const direct = chatType === 'private'
    if (!direct && chatType !== 'group' && chatType !== 'supergroup') return
    const actionToken = typeof callback.data === 'string' ? callback.data : ''
    if (!actionToken) {
      safeLog('[telegram] 按钮回调缺少 data（已忽略）')
      return
    }
    if (typeof handler !== 'function') return
    const from = callback.from
    const threadId = message.message_thread_id
    const msg = {
      chatId: typeof threadId === 'number' && threadId > 0 ? `${chat.id}:${threadId}` : String(chat.id),
      ...(from?.id !== undefined && from?.id !== null ? { userId: String(from.id) } : {}),
      ...(typeof from?.username === 'string' && from.username
        ? { username: from.username }
        : (typeof from?.first_name === 'string' && from.first_name ? { username: from.first_name } : {})),
      text: '',
      kind: direct ? 'dm' : 'group',
      addressed: true,
      ...(message.message_id !== undefined ? { messageId: String(message.message_id) } : {}),
      actionToken,
      context: { updateId: update?.update_id, chatType, callbackQueryId: callbackId },
    }
    try {
      await handler(msg)
    } catch (error) {
      safeLog(`[telegram] 处理按钮回调失败（已忽略该条）：${describe(error)}`)
    }
  }

  async function handleUpdate (update) {
    if (!update || typeof update !== 'object') return
    // 按钮回调优先消费；其余非 message 类型（edited_message 等）忽略，offset 仍会推进
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, update)
      return
    }
    const message = update.message
    if (!message || typeof message !== 'object') return
    if (message.from?.is_bot === true) return
    const chat = message.chat
    if (!chat || typeof chat !== 'object' || chat.id === undefined || chat.id === null) return
    const chatType = chat.type
    const direct = chatType === 'private'
    if (!direct && chatType !== 'group' && chatType !== 'supergroup') return

    const rawText = typeof message.text === 'string'
      ? message.text
      : (typeof message.caption === 'string' ? message.caption : '')
    const text = stripBotMention(rawText, username)
    // 群聊触发策略（账号配置 mentionPolicy / freeChatGroups）：放宽「必须 @ 或回复 bot」的默认
    const mentionPolicy = config?.mentionPolicy === 'always' ? 'always' : 'addressed'
    const freeGroups = String(config?.freeChatGroups || '').split(/[\s,，]+/).map((item) => item.trim()).filter(Boolean)
    const freeGroup = !direct && freeGroups.includes(String(chat.id))
    const addressed = direct || mentionPolicy === 'always' || freeGroup || isAddressedToBot(message, botId, username)
    const { media, image, file, unsupported } = collectMedia(message)
    let hint = ''
    let imageError = false
    let fileError = false
    if (image) {
      if (addressed) {
        try {
          media.push(await downloadInboundImage(image))
        } catch (error) {
          // 下载/格式/超限失败：回提示，但文字照常交给 engine（不丢正文）
          safeLog(`[telegram] 图片获取失败（已回提示、保留文字）：${describe(error)}`)
          hint = mediaFailureHint(error)
          imageError = true
        }
      } else {
        // 群里没叫到 bot：不下载、不提示（省流量也不打扰），保持 M0 的元数据语义交给 engine 判准入
        media.push(imagePlaceholder(image))
      }
    }
    if (file) {
      if (addressed) {
        try {
          media.push(await downloadInboundFile(file))
        } catch (error) {
          safeLog(`[telegram] 文件获取失败（已回提示、保留文字）：${describe(error)}`)
          hint = mediaFailureHint(error)
          fileError = true
        }
      } else {
        media.push(filePlaceholder(file))
      }
    }
    // 未 addressed 的群消息：保留 M0 的元数据占位（engine 在准入阶段就会忽略，不会走到文件上传）。
    // addressed 消息不能这样放：engine 把任何 kind:'file' 当文件上传，没有字节会整条失败、文字丢失。
    if (!addressed && unsupported.length > 0) media.push(...unsupported)

    const threadId = message.message_thread_id
    const chatId = typeof threadId === 'number' && threadId > 0 ? `${chat.id}:${threadId}` : String(chat.id)
    // 无正文、无可用媒体（例如只发了一张下载失败的图/文件）= 没有可交给 engine 的内容，只回提示
    if (!text && media.length === 0) {
      if (typeof handler === 'function') {
        if (hint) await sendMediaHint(chatId, hint)
        else if (unsupported.length > 0) await sendMediaHint(chatId, UNSUPPORTED_MEDIA_HINT)
      }
      return
    }

    const msg = {
      chatId,
      ...(message.from?.id !== undefined && message.from?.id !== null ? { userId: String(message.from.id) } : {}),
      ...(typeof message.from?.username === 'string' && message.from.username
        ? { username: message.from.username }
        : (typeof message.from?.first_name === 'string' && message.from.first_name ? { username: message.from.first_name } : {})),
      text,
      kind: direct ? 'dm' : 'group',
      addressed,
      ...(message.message_id !== undefined ? { messageId: String(message.message_id) } : {}),
      ...(media.length > 0 ? { media } : {}),
      context: {
        updateId: update.update_id,
        chatType,
        ...(imageError ? { imageError: true } : {}),
        ...(fileError ? { fileError: true } : {}),
      },
    }
    if (typeof handler !== 'function') return
    if (hint) await sendMediaHint(chatId, hint)
    try {
      await handler(msg)
    } catch (error) {
      // 单条隔离：handler 抛错不能退出轮询，否则一条坏消息就把机器人打死
      safeLog(`[telegram] 处理消息失败（已忽略该条）：${describe(error)}`)
    }
  }

  async function pollLoop (lc) {
    while (!lc.stopped) {
      let updates
      try {
        updates = await api('getUpdates', {
          offset,
          timeout: POLL_TIMEOUT_SECONDS,
          // 只拉会消费的类型（message + 按钮回调）；edited_message 等不拉取，减少无效流量
          allowed_updates: ['message', 'callback_query'],
        }, { timeoutMs: POLL_REQUEST_TIMEOUT_MS, signal: lc.signal })
        if (lastError) {
          lastError = ''
          safeLog('[telegram] 轮询已恢复')
        }
      } catch (error) {
        if (lc.stopped) break
        lastError = describe(error)
        safeLog(`[telegram] 轮询失败，${RETRY_DELAY_MS / 1000}s 后重试：${lastError}`)
        await delay(RETRY_DELAY_MS, lc.signal)
        continue
      }
      if (!Array.isArray(updates)) {
        // 协议异常也要退避，否则会变成热循环
        lastError = 'getUpdates 返回格式异常'
        safeLog(`[telegram] ${lastError}，${RETRY_DELAY_MS / 1000}s 后重试`)
        await delay(RETRY_DELAY_MS, lc.signal)
        continue
      }
      for (const update of updates) {
        if (lc.stopped) break
        await handleUpdate(update)
        // offset 是 at-least-once 游标：先处理（handler 抛错已隔离）再推进并落盘，
        // 崩溃重启最多重复一条已处理消息，不会漏消息。
        const next = Number(update?.update_id)
        if (Number.isSafeInteger(next) && next >= offset) {
          offset = next + 1
          persistOffset()
        }
      }
    }
  }

  // —— 生命周期 ——

  async function doStart () {
    state = 'starting'
    lastError = ''
    try {
      const me = await api('getMe', {}, { timeoutMs: API_TIMEOUT_MS })
      if (!me || typeof me !== 'object' || me.is_bot !== true || me.id === undefined || me.id === null) {
        throw new Error('getMe 返回的机器人信息无效')
      }
      botId = String(me.id)
      username = typeof me.username === 'string' ? me.username : ''
      const hook = await api('getWebhookInfo', {}, { timeoutMs: API_TIMEOUT_MS })
      if (hook && typeof hook.url === 'string' && hook.url.trim() !== '') {
        // 有 webhook 时 getUpdates 会直接 409，先明确报错，别让用户对着「轮询失败」猜
        throw new Error('该机器人已配置 Webhook，长轮询不可用：请先在原服务删除 webhook 后重试')
      }
      const controller = new AbortController()
      const lc = { stopped: false, controller, signal: controller.signal }
      lifecycle = lc
      state = 'running'
      safeLog(`[telegram] 已连接 @${username || botId}，开始长轮询`)
      pollTask = pollLoop(lc).catch((error) => {
        if (lc.stopped) return
        lastError = describe(error)
        state = 'error'
        safeLog(`[telegram] 轮询循环异常退出：${lastError}`)
      })
    } catch (error) {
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
      try { current.controller.abort() } catch { /* 已 abort：忽略 */ }
    }
    const pendingStart = startTask
    if (pendingStart) await pendingStart.catch(() => {})
    // start 可能在 stop 之后才把 lifecycle 建好（getMe/getWebhookInfo 期间调用了 stop）：再收一次
    const late = lifecycle
    if (late && !late.stopped) {
      late.stopped = true
      try { late.controller.abort() } catch { /* 忽略 */ }
    }
    const pendingPoll = pollTask
    if (pendingPoll) await pendingPoll.catch(() => {})
    pollTask = null
    lifecycle = null
    if (state !== 'idle') state = 'stopped'
    persistOffset()
  }

  // —— 出站 ——

  /**
   * DeliveryRejected（明确拒收，可重试）与普通 Error（送达未知，绝不重发）的分界。
   * label 只用于错误文案（send/sendChoices），不影响分类。
   */
  function mapSendError (error, label = 'sendMessage') {
    if (!(error instanceof TelegramApiError)) {
      const message = describe(error) || '未知错误'
      return error instanceof Error ? new Error(truncate(`telegram ${label} 失败（送达未知）：${message}`, MAX_ERROR_LENGTH), { cause: sanitizeCause(error) }) : new Error(message)
    }
    const detail = describe(error)
    const cause = sanitizeCause(error)
    if (error.network) {
      // 连接中断/超时：请求可能已被受理，必须按「送达未知」处理
      return new Error(truncate(`telegram ${label} 请求未完成（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.status === 429) {
      const retryAfterMs = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0
      const wait = retryAfterMs > 0 ? `，retry_after=${Math.ceil(retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`telegram ${label} 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs, ...(cause ? { cause } : {}) })
    }
    if (error.status >= 400 && error.status < 500) {
      // 4xx = 平台明确拒绝、请求未被受理：允许引擎自动重试 / 补发
      return new DeliveryRejected(truncate(`telegram ${label} 被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    // 5xx：平台可能已受理，属于「送达未知」
    return new Error(truncate(`telegram ${label} 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  /** 统一解析 chatId：格式错误在本地就抛（调用方 bug），不发请求。 */
  function resolveRoute (chatId, label) {
    try {
      return parseTelegramChatId(chatId)
    } catch (error) {
      throw new Error(truncate(`telegram ${label}：${describe(error)}`, MAX_ERROR_LENGTH))
    }
  }

  async function send (chatId, text) {
    const route = resolveRoute(chatId, 'sendMessage')
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload) throw new Error('telegram sendMessage 未发送：正文为空')
    const body = {
      chat_id: route.chatId,
      text: payload,
      // 不启用 parse_mode：模型输出常带 Markdown/HTML 残片，解析失败会整条 400 丢消息
      disable_web_page_preview: true,
    }
    if (route.threadId !== undefined) body.message_thread_id = route.threadId
    try {
      await api('sendMessage', body, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      throw mapSendError(error)
    }
  }

  /**
   * 按钮消息：inline_keyboard，callback_data=token（≤64 字节，超长直接抛错——token 被截断就
   * 永远匹配不上引擎里的语义），每行最多 2 个按钮。错误分类与 send 完全一致。
   */
  async function sendChoices (chatId, text, buttons) {
    if (!Array.isArray(buttons) || buttons.length === 0) {
      throw new Error('telegram sendChoices 至少需要一个按钮')
    }
    const cells = buttons.map((button, index) => {
      const label = typeof button?.label === 'string' ? button.label.trim() : ''
      const token = typeof button?.token === 'string' ? button.token : ''
      if (!label) throw new Error(`telegram sendChoices 第 ${index + 1} 个按钮缺少 label`)
      if (!token) throw new Error(`telegram sendChoices 第 ${index + 1} 个按钮缺少 token`)
      if (Buffer.byteLength(token, 'utf8') > TELEGRAM_CALLBACK_DATA_MAX_BYTES) {
        throw new Error(`telegram sendChoices 第 ${index + 1} 个按钮 token 超过 ${TELEGRAM_CALLBACK_DATA_MAX_BYTES} 字节（平台硬限制）`)
      }
      return { text: truncateUtf8(label, TELEGRAM_BUTTON_TEXT_MAX_BYTES), callback_data: token }
    })
    const route = resolveRoute(chatId, 'sendChoices')
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload) throw new Error('telegram sendChoices 未发送：正文为空')
    const inline_keyboard = []
    for (let index = 0; index < cells.length; index += 2) {
      inline_keyboard.push(cells.slice(index, index + 2))
    }
    const body = {
      chat_id: route.chatId,
      text: payload,
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard },
    }
    if (route.threadId !== undefined) body.message_thread_id = route.threadId
    try {
      await api('sendMessage', body, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      throw mapSendError(error, 'sendChoices')
    }
  }

  /** 出站文件名：basename + 控制字符清理 + 长度截断；空名回退 'file'（不把路径/控制字符带上线）。 */
  function uploadFileName (name) {
    // sanitizeFileName 已做 basename / 控制字符清理 / 保扩展名截断
    return sanitizeFileName(name) || 'file'
  }

  /**
   * 发文件：multipart/form-data（Node 内置 FormData/Blob）→ sendDocument，支持 chatId:threadId。
   * 失败语义与 send 一致：400/403/429 → DeliveryRejected（429 带 retryAfterMs），
   * 5xx/网络/超时 → 普通 Error（送达未知，绝不自动重发）。token 只出现在 URL，不进日志/错误。
   */
  async function sendFile (chatId, file, signal) {
    const route = resolveRoute(chatId, 'sendFile')
    const source = file?.data
    let bytes
    if (source instanceof Uint8Array) bytes = source
    else if (source instanceof ArrayBuffer) bytes = new Uint8Array(source)
    else if (ArrayBuffer.isView(source)) bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    else throw new Error('telegram sendFile 需要 Uint8Array 数据')
    if (bytes.length === 0) throw new Error('telegram sendFile 未发送：文件内容为空')
    const name = uploadFileName(file?.name)
    const form = new FormData()
    form.append('chat_id', String(route.chatId))
    if (route.threadId !== undefined) form.append('message_thread_id', String(route.threadId))
    // 复制一份字节再交给 Blob：调用方之后改原 buffer 不影响已经在途的上传内容
    form.append('document', new Blob([bytes.slice()], { type: 'application/octet-stream' }), name)
    const timeoutSignal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let response
    try {
      response = await doFetch(`${TELEGRAM_API}/bot${token}/sendDocument`, {
        method: 'POST',
        // 不能手动设置 content-type：multipart 的 boundary 由 FormData 自动生成
        body: form,
        signal: combined,
      })
    } catch (error) {
      const aborted = signal?.aborted === true
      const timedOut = timeoutSignal.aborted
      throw mapSendError(new TelegramApiError('sendDocument', {
        network: true,
        aborted,
        timeout: timedOut,
        description: aborted ? '请求已取消' : (timedOut ? '请求超时' : '网络请求失败'),
        cause: sanitizeCause(error),
      }), 'sendFile')
    }
    try {
      await parseApiResponse('sendDocument', response)
    } catch (error) {
      throw mapSendError(error, 'sendFile')
    }
  }

  /** typing 状态：纯提示，失败只记日志（绝不影响 agent 回复），不重试。 */
  async function sendAction (chatId, action = 'typing') {
    if (action !== 'typing') {
      safeLog(`[telegram] sendAction 不支持的动作（已忽略）：${truncate(String(action ?? ''), 32)}`)
      return
    }
    let route
    try {
      route = parseTelegramChatId(chatId)
    } catch (error) {
      safeLog(`[telegram] sendAction 无法解析 chatId（已忽略）：${describe(error)}`)
      return
    }
    const body = { chat_id: route.chatId, action: 'typing' }
    if (route.threadId !== undefined) body.message_thread_id = route.threadId
    try {
      await api('sendChatAction', body, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      safeLog(`[telegram] typing 状态发送失败（忽略）：${describe(error)}`)
    }
  }

  /**
   * 状态表情：queued/processing → 👀、waiting → 🤔、success → 👍、error → 👎、
   * cancelled → 移除 reaction（reaction: []）。没有 messageId（或不是数字的锚点）直接跳过；
   * 失败只记日志——状态反馈是锦上添花，不能影响主流程。
   */
  async function addStatusReaction (message, state) {
    if (!message || typeof message !== 'object') return
    const messageId = Number(message.messageId)
    if (!message.messageId || !Number.isSafeInteger(messageId) || messageId <= 0) return
    let route
    try {
      route = parseTelegramChatId(message.chatId)
    } catch (error) {
      safeLog(`[telegram] 状态表情跳过（chatId 无效）：${describe(error)}`)
      return
    }
    let reaction
    let emoji
    if (state === 'cancelled') {
      reaction = []
    } else {
      emoji = REACTION_EMOJI[state]
      if (!emoji) return
      reaction = [{ type: 'emoji', emoji }]
    }
    try {
      await api('setMessageReaction', { chat_id: route.chatId, message_id: messageId, reaction }, { timeoutMs: API_TIMEOUT_MS })
    } catch (error) {
      safeLog(`[telegram] 状态表情发送失败（忽略）：${describe(error)}`)
      return
    }
    return emoji
  }

  // —— 诊断 ——

  function classifyProbeError (error) {
    if (!(error instanceof TelegramApiError)) return { status: 'unverified', reason: 'unknown-error' }
    if (error.aborted) return { status: 'unverified', reason: 'aborted' }
    if (error.timeout) return { status: 'unverified', reason: 'timeout' }
    if (error.network) return { status: 'unverified', reason: 'network-error' }
    if (error.status === 401) return { status: 'failed', reason: 'unauthorized' }
    if (error.status === 403) return { status: 'failed', reason: 'forbidden' }
    if (error.status === 404) return { status: 'failed', reason: 'not-found' }
    return { status: 'failed', reason: 'rejected' }
  }

  function isBotIdentity (me) {
    return Boolean(me && typeof me === 'object' && me.is_bot === true && me.id !== undefined && me.id !== null)
  }

  /**
   * 只读诊断：getMe + getWebhookInfo，不建长轮询、不发消息。
   * reason 只用稳定原因码，不回平台正文，避免把凭据/用户内容带进设置页。
   */
  async function probe (signal) {
    const checks = []
    const credentialStart = Date.now()
    checks.push(token
      ? { id: 'credentials', status: 'passed', durationMs: Date.now() - credentialStart }
      : { id: 'credentials', status: 'failed', durationMs: Date.now() - credentialStart, reason: 'missing-token' })
    if (!token) {
      checks.push({ id: 'bot', status: 'unverified', reason: 'missing-token' })
      checks.push({ id: 'webhook', status: 'unverified', reason: 'missing-token' })
      return checks
    }
    if (signal?.aborted) {
      checks.push({ id: 'bot', status: 'unverified', reason: 'aborted' })
      checks.push({ id: 'webhook', status: 'unverified', reason: 'aborted' })
      return checks
    }

    const botStart = Date.now()
    let me
    try {
      me = await api('getMe', {}, { timeoutMs: PROBE_TIMEOUT_MS, signal })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'bot', status: verdict.status, durationMs: Date.now() - botStart, reason: verdict.reason })
      checks.push({ id: 'webhook', status: 'unverified', reason: 'bot-unavailable' })
      return checks
    }
    if (!isBotIdentity(me)) {
      checks.push({ id: 'bot', status: 'failed', durationMs: Date.now() - botStart, reason: 'invalid-response' })
      checks.push({ id: 'webhook', status: 'unverified', reason: 'bot-unavailable' })
      return checks
    }
    // 缓存身份：probe 后再 start 不必重复 getMe；也方便群聊 @ 判定
    botId = String(me.id)
    if (typeof me.username === 'string' && me.username) username = me.username
    checks.push({ id: 'bot', status: 'passed', durationMs: Date.now() - botStart })

    const webhookStart = Date.now()
    try {
      const hook = await api('getWebhookInfo', {}, { timeoutMs: PROBE_TIMEOUT_MS, signal })
      const configured = Boolean(hook && typeof hook.url === 'string' && hook.url.trim() !== '')
      checks.push(configured
        ? { id: 'webhook', status: 'failed', durationMs: Date.now() - webhookStart, reason: 'webhook-configured' }
        : { id: 'webhook', status: 'passed', durationMs: Date.now() - webhookStart })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'webhook', status: verdict.status, durationMs: Date.now() - webhookStart, reason: verdict.reason })
    }
    return checks
  }

  /** 论坛话题（<chatId>:<threadId>）改名：会话标题生成或 /rename 后同步到 Telegram 话题名。 */
  async function setTopicTitle (chatId, title) {
    let route
    try { route = parseTelegramChatId(chatId) } catch { return false }
    if (route.threadId === undefined) return false
    const name = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 128)
    if (!name) return false
    try {
      await api('editForumTopic', { chat_id: route.chatId, message_thread_id: route.threadId, name }, { timeoutMs: API_TIMEOUT_MS })
      return true
    } catch (error) {
      safeLog(`[telegram] 话题改名失败（忽略）：${describe(error)}`)
      return false
    }
  }

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'telegram',
    platform: 'telegram',
    label: typeof label === 'string' && label ? label : CHANNEL_META.telegram.label,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    start,
    stop,
    status () {
      if (state === 'running') {
        if (lastError) return `轮询异常：${lastError}`
        return username ? `已连接 @${redact(username)}` : '轮询中'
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
    sendAction,
    addStatusReaction,
    setTopicTitle,
    // 引擎据此决定 typing 心跳间隔；Telegram 的 chat action 约 5s 后自动消失
    typingIntervalMs: 5000,
    canDeliverDeferred () {
      return state === 'running'
    },
    probe,
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
