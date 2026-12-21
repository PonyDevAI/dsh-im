// dsh-im · 企业微信智能机器人渠道适配器（M3）
//
// 职责边界：只做「连接企业微信 + 收发消息」——WebSocket 长连接、入站归一化（文本/图文混排/
// 语音/图片/文件）、模板卡片按钮回调、文本 / markdown / 卡片发送、只读诊断。准入、会话、队列、
// 投递、审批全在 engine；这里不做业务判断。
//
// 与飞书/Telegram 的关键差异（由平台协议决定，不是实现偷懒）：
// - 企业微信长连接只推送「用户发给机器人」的消息帧，回复必须复用该帧的 req_id（被动回复）；
//   主动推送走 aibot_send_msg。因此适配器维护「每聊天待回复帧队列」：TTL 120s、单聊天最多 20 帧，
//   过期或超限只能改走主动推送。回调型通道不能等消息合并窗口 → skipMerge = true。
// - 群聊场景平台只在用户 @ 机器人时才推送，因此 addressed 恒为 true（无需也无法解析 mention）。
// - 模板卡片按钮的回调帧只有 5 秒更新窗口；窗口外不重试，只记日志降级。
//
// 安全约定：config.secret 只存在于内存。任何进入日志、错误 message、status 字符串、probe 结果的
// 文本都先过 redact()；SDK 自带 logger 被静音，避免 SDK/axios 把含 secret 的请求配置写进日志。
// 媒体下载 URL 带一次性签名，AES key 只用于本地解密：两者都不进日志 / 错误 / status。
//
// 协议依据（只读参考实现 @michengai/dsh-im-connect/src/channels/wecom.ts 与
// @wecom/aibot-node-sdk 1.x 的类型定义）：
// - 连接：new sdk.WSClient({ botId, secret, logger }).connect()，事件 authenticated /
//   disconnected / reconnecting / error / message / event.template_card_event
// - 回复：client.replyStream(frame, streamId, content, finish)（被动）、
//   client.sendMessage(chatid, { msgtype:'markdown' | 'template_card', ... })（主动）
// - 卡片：client.updateTemplateCard(frame, card)（仅回调事件 5s 内）
// - 媒体：消息里给 { url, aeskey }，下载后 sdk.decryptFile(bytes, aeskey) 解密
// - 出站文件（M4）：client.uploadMedia(bytes, {type:'file', filename}) → replyMedia(frame,'file',media_id)；
//   回调帧过期/超限时降级为主动推送 { msgtype:'file', file:{ media_id } }
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

// 被动回复帧有效期：企业微信服务端只接受短时间内的回调回复；过期必须改主动推送。
const CALLBACK_TTL_MS = 120_000
// 单聊天待回复帧硬上限：异常突发时避免无界增长；超限的旧帧一律改走主动推送。
const MAX_PENDING_FRAMES = 20
// 模板卡片更新窗口：回调事件后 5 秒内有效，超时不重试。
const CARD_UPDATE_WINDOW_MS = 5_000
// WS 握手（含认证）超时：凭据/网络有问题时让 start() 在有限时间内给结论。
const HANDSHAKE_TIMEOUT_MS = 20_000
// 媒体下载超时（加密字节）：图片 30s、文件 60s。
const IMAGE_TIMEOUT_MS = 30_000
const FILE_TIMEOUT_MS = 60_000
// 诊断 ping 回执超时：设置页点出来的交互操作必须尽快给结论。
const PROBE_TIMEOUT_MS = 10_000
// 错误摘要 / 日志截断：避免把平台长正文写进状态和日志。
// 出站文件上限（与入站文件 / 宿主上传限制一致）：20MB，超限在本地直接拒绝。
const MAX_OUTBOUND_FILE_BYTES = MAX_INPUT_FILES_BYTES
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500
// 模板卡片限制：button_list ≤ 6；按钮文案「建议不超过 10 个字」；task_id ≤128 字节。
const MAX_CHOICE_BUTTONS = 6
const MAX_BUTTON_LABEL = 20
const MAX_TASK_ID_BYTES = 128
// 单个模板卡片 key（按钮回调值）上限：1024 字节。
const MAX_CALLBACK_KEY_BYTES = 1024

// 用户可读提示（平台失败不静默丢，也不把平台正文/URL/AES key 回给用户）。
const HINT_IMAGE_FAILED = '图片读取失败或格式不支持，已忽略这张图；消息中的文字仍会照常处理。'
const HINT_IMAGE_TOO_LARGE = `图片超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB，已忽略这张图；消息中的文字仍会照常处理。`
const HINT_TOO_MANY_IMAGES = `单条消息最多接收 ${MAX_INPUT_IMAGES} 张图片，多余的图片已忽略。`
const HINT_FILE_FAILED = '文件读取失败，已忽略这个文件；消息中的文字仍会照常处理。'
const HINT_FILE_TOO_LARGE = `文件超过 ${Math.round(MAX_INPUT_FILES_BYTES / (1024 * 1024))}MB，已忽略这个文件；消息中的文字仍会照常处理。`
const HINT_UNSUPPORTED = '暂不支持该类型的消息（目前支持文字、图文混排、语音、图片、文件），请改用文字描述。'
const HINT_THINKING = '已收到选择，正在处理…'

const SUPPORTED_MSGTYPES = new Set(['text', 'mixed', 'voice', 'image', 'file'])
// 媒体解密相关静态原因码（只进日志，绝不带 URL / AES key / 平台原文）。
const MEDIA_REASONS = {
  'media-url-invalid': '媒体地址无效',
  'media-download-failed': '媒体下载失败',
  'media-too-large': '媒体超过大小限制',
  'media-decrypt-missing': '缺少解密密钥',
  'media-decrypt-unavailable': '当前 SDK 不支持解密',
  'media-decrypt-failed': '媒体解密失败',
  'fetch-unavailable': '当前环境不支持 fetch',
}

/** 入站媒体失败（固定原因码 + 固定文案，不含 URL / AES key）。 */
class WecomInputError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'WecomInputError'
    this.code = code
  }
}

/** 平台元数据（registry 是唯一事实源；缺字段时给安全兜底，避免适配器单独跑挂）。 */
function channelMeta () {
  const meta = CHANNEL_META?.wecom
  return {
    label: typeof meta?.label === 'string' && meta.label ? meta.label : '企业微信',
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

/** 按字符数截断（模板卡片文案是「建议」限制，按字符截断不会切坏 UTF-8）。 */
function truncateText (value, limit) {
  const text = String(value ?? '')
  return text.length > limit ? text.slice(0, limit) : text
}

/** 帧体：SDK 推送统一是 { cmd, headers, body }。 */
function frameBody (frame) {
  const body = frame && typeof frame === 'object' ? frame.body : undefined
  return body && typeof body === 'object' ? body : {}
}

/** 只接受可无损表示的 message id（字符串或安全整数）。 */
function wecomMessageId (value) {
  if (typeof value === 'string' && value) return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return undefined
}

/** 文本归一化：text / voice（平台已转写）/ mixed（拼接 text 子项）。 */
function messageText (body) {
  const msgtype = typeof body?.msgtype === 'string' ? body.msgtype : ''
  if (msgtype === 'text') {
    return typeof body?.text?.content === 'string' ? body.text.content.trim() : ''
  }
  if (msgtype === 'voice') {
    return typeof body?.voice?.content === 'string' ? body.voice.content.trim() : ''
  }
  if (msgtype === 'mixed') {
    const items = Array.isArray(body?.mixed?.msg_item) ? body.mixed.msg_item : []
    return items
      .filter((item) => item && item.msgtype === 'text' && typeof item.text?.content === 'string')
      .map((item) => item.text.content.trim())
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  return ''
}

/** 收集需要下载的图片源：image 消息一张；mixed 消息里的 image 项最多 MAX_INPUT_IMAGES 张。 */
function collectImages (body) {
  const msgtype = typeof body?.msgtype === 'string' ? body.msgtype : ''
  if (msgtype === 'image') {
    const image = body?.image
    return image && typeof image === 'object' ? [image] : []
  }
  if (msgtype === 'mixed') {
    const items = Array.isArray(body?.mixed?.msg_item) ? body.mixed.msg_item : []
    return items
      .filter((item) => item && item.msgtype === 'image' && item.image && typeof item.image === 'object')
      .map((item) => item.image)
  }
  return []
}

/** 文件源：仅 file 消息（每条消息最多一个文件）。 */
function collectFile (body) {
  if (body?.msgtype !== 'file') return undefined
  const file = body.file
  return file && typeof file === 'object' ? file : undefined
}

/**
 * 读下载响应体，边读边卡上限（不信任 content-length，也不会因缺 header 超限）。
 * 失败抛 WecomInputError，由调用方转成用户提示 / 静态日志。
 */
async function readLimitedBytes (response, limit) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new WecomInputError('media-too-large', '媒体超过大小限制')
  const reader = response?.body && typeof response.body.getReader === 'function' ? response.body.getReader() : undefined
  if (!reader) {
    if (typeof response?.arrayBuffer !== 'function') throw new WecomInputError('media-download-failed', '媒体下载失败')
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > limit) throw new WecomInputError('media-too-large', '媒体超过大小限制')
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
      if (total > limit) throw new WecomInputError('media-too-large', '媒体超过大小限制')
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

/** 带超时的 Promise；超时抛固定错误（不重试、不带平台内容）。 */
function withTimeout (promise, ms, code) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(code || 'timeout')
      error.code = code || 'timeout'
      reject(error)
    }, ms)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** 可被 AbortSignal 打断的 Promise 包装（诊断取消用）。 */
function withAbort (promise, signal) {
  if (!signal) return Promise.resolve(promise)
  if (signal.aborted) return Promise.reject(Object.assign(new Error('aborted'), { code: 'aborted' }))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(Object.assign(new Error('aborted'), { code: 'aborted' }))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => { cleanup(); resolve(value) },
      (error) => { cleanup(); reject(error) },
    )
  })
}

/** sendFile 的 data 归一化成 Buffer：Buffer / Uint8Array / ArrayBuffer / TypedArray 都接受。 */
function toFileBytes (value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return undefined
}

/**
 * 出站文件落地：独立临时目录（mkdtemp 默认 0700）+ 0600 文件，send 返回后 finally 必删。
 * SDK 的上传接口收 bytes，这里仍然先落盘再读回上传：文件名先按 basename 规范化落到磁盘，
 * 平台拿到的 filename 与磁盘一致，且磁盘上不会残留任何出站文件。
 */
async function withOutgoingFile (name, data, send) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-wc-out-'))
  try {
    const path = join(dir, name)
    await writeFile(path, data, { mode: 0o600 })
    return await send(path)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 创建企业微信渠道适配器。
 * @param {{ accountId?: string, label?: string, config?: { botId?: string, secret?: string },
 *   cursorDir?: string, log?: (line: string) => void, sdk?: object, fetchImpl?: typeof fetch }} options
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createWecomChannel (options = {}) {
  const { accountId, label, config, log, sdk: injectedSdk, fetchImpl } = options || {}
  const botId = typeof config?.botId === 'string' ? config.botId.trim() : ''
  const secret = typeof config?.secret === 'string' ? config.secret.trim() : ''
  if (!botId) throw new Error('企业微信渠道缺少 config.botId（Bot ID），无法创建适配器')
  if (!secret) throw new Error('企业微信渠道缺少 config.secret（Secret），无法创建适配器')
  const meta = channelMeta()
  const notify = typeof log === 'function' ? log : () => {}
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch

  // —— 状态 ——
  let state = 'idle' // idle | starting | running | error | stopped
  let lifecycle = null // { stopped: boolean }
  let startTask = null
  let handler
  let sdkModule = injectedSdk && typeof injectedSdk === 'object' ? injectedSdk : null
  let sdkPromise = null
  let sdkLogger = null
  let client = null
  let statusText = '未连接'
  let lastError = ''
  /** @type {Map<string, Array<{ frame: unknown, streamId: string, started: boolean, expiresAt: number }>>} */
  const pendingFrames = new Map()
  /** chatId → 最近一次成功 replyStream 的回调帧（出站文件复用；与回复帧同 TTL）。 */
  const lastReplied = new Map()
  const queues = new Map() // chatId -> Promise（同会话串行，保证顺序）
  const seenIds = new Set() // msgid 去重（重连后平台可能重投）
  const SEEN_LIMIT = 200

  // —— 脱敏 / 日志 ——

  /**
   * 抹掉 secret、URL 里的签名 / AES key、以及常见凭据形态。
   * 企业微信媒体 URL 带一次性签名、AES key 只用于本地解密，两者都不允许出现在任何输出里。
   */
  function redact (text) {
    let out = typeof text === 'string' ? text : String(text ?? '')
    if (secret) out = out.split(secret).join('***')
    if (botId) out = out.split(botId).join('***')
    // URL 查询参数里的 aeskey / key / token / secret 值一律抹掉（保留参数名便于排查）
    out = out.replace(/([?&](?:aeskey|key|token|secret|signature|sig)=)[^&\s"']+/gi, '$1***')
    // 防御性兜底：43 字符的 Base64 AES key 形态（encodingAESKey）
    out = out.replace(/\b[A-Za-z0-9+/]{43}={0,2}\b/g, '***')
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

  // —— SDK 懒加载 / 静音 logger ——

  /** 静音 SDK 日志：只记一行固定提示，绝不把请求配置（含 secret / URL / AES key）落到日志。 */
  function makeSdkLogger () {
    const quiet = () => {}
    return {
      fatal: () => { safeLog('[wecom] SDK 致命错误（敏感详情已隐藏）') },
      error: () => { safeLog('[wecom] SDK 请求或连接异常（敏感详情已隐藏）') },
      warn: quiet,
      info: quiet,
      debug: quiet,
      trace: quiet,
      log: quiet,
    }
  }

  async function loadSdk () {
    if (sdkModule) return sdkModule
    if (!sdkPromise) {
      sdkPromise = import('@wecom/aibot-node-sdk')
        .then((loaded) => loaded)
        .catch((error) => {
          sdkPromise = null
          throw new Error('请安装可选依赖 @wecom/aibot-node-sdk（缺少该依赖时企业微信渠道不可用：npm i @wecom/aibot-node-sdk）', { cause: sanitizeCause(error) })
        })
    }
    const loaded = await sdkPromise
    if (!loaded || typeof loaded.WSClient !== 'function') {
      throw new Error('可选依赖 @wecom/aibot-node-sdk 版本不完整：缺少 WSClient')
    }
    sdkModule = loaded
    return loaded
  }

  function requireClient () {
    if (!client) throw new Error('企业微信渠道尚未连接，无法发送消息')
    return client
  }

  function newStreamId (prefix = 'stream') {
    const generate = sdkModule && typeof sdkModule.generateReqId === 'function' ? sdkModule.generateReqId : undefined
    if (typeof generate === 'function') {
      try {
        const value = generate(prefix)
        if (typeof value === 'string' && value) return value
      } catch { /* 落到本地生成 */ }
    }
    return `${prefix}_${Date.now()}_${randomUUID().slice(0, 8)}`
  }

  // —— 媒体下载 / 解密 ——

  /**
   * 下载企业微信媒体（加密字节）。硬约束：
   * - 只接受 https URL，且 `redirect:'error'` 不跟随重定向（签名 URL / AES key 不外泄）；
   * - content-length + 流式累计双重限额；
   * - 失败只抛 WecomInputError（固定原因码），日志不含 URL / AES key。
   */
  async function downloadEncrypted (url, { limit, timeoutMs }) {
    let parsed
    try {
      parsed = new URL(String(url ?? ''))
    } catch {
      throw new WecomInputError('media-url-invalid', '媒体地址无效')
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      throw new WecomInputError('media-url-invalid', '媒体地址无效')
    }
    if (typeof doFetch !== 'function') {
      throw new WecomInputError('fetch-unavailable', '当前环境不支持 fetch')
    }
    let response
    try {
      response = await doFetch(parsed.toString(), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new WecomInputError('media-download-failed', '媒体下载失败')
    }
    if (!response || response.ok !== true) {
      throw new WecomInputError('media-download-failed', '媒体下载失败')
    }
    try {
      // 加密字节比明文多一个 PKCS#7 block（≤16B），留 4KB 余量；解密后再按正式上限校验。
      return await readLimitedBytes(response, limit + 4096)
    } catch (error) {
      if (error instanceof WecomInputError) throw error
      throw new WecomInputError('media-download-failed', '媒体下载失败')
    }
  }

  /** SDK.decryptFile 解密；失败只回静态原因码，绝不带 AES key / 平台错误正文。 */
  function decryptBytes (bytes, aesKey) {
    if (typeof aesKey !== 'string' || !aesKey) {
      throw new WecomInputError('media-decrypt-missing', '缺少解密密钥')
    }
    const decrypt = sdkModule && typeof sdkModule.decryptFile === 'function' ? sdkModule.decryptFile : undefined
    if (typeof decrypt !== 'function') {
      throw new WecomInputError('media-decrypt-unavailable', '当前 SDK 不支持解密')
    }
    let decrypted
    try {
      decrypted = decrypt(Buffer.from(bytes), aesKey)
    } catch {
      throw new WecomInputError('media-decrypt-failed', '媒体解密失败')
    }
    const data = decrypted instanceof Uint8Array
      ? decrypted
      : (decrypted?.data instanceof Uint8Array ? decrypted.data : new Uint8Array(decrypted || []))
    if (data.length === 0) throw new WecomInputError('media-decrypt-failed', '媒体解密失败')
    return data
  }

  function mediaLogReason (error) {
    if (error instanceof WecomInputError) return error.code
    return 'media-download-failed'
  }

  /**
   * 解析入站媒体：图片（≤4 张、每张 ≤10MB、魔数校验）+ 文件（≤20MB）。
   * 任何失败只加一条用户提示并记静态原因码，绝不因此丢掉同一帧的文字。
   */
  async function resolveMedia (body) {
    const media = []
    const hints = []
    const images = collectImages(body)
    if (images.length > MAX_INPUT_IMAGES) hints.push(HINT_TOO_MANY_IMAGES)
    let imageFailed = false
    for (const image of images.slice(0, MAX_INPUT_IMAGES)) {
      try {
        const encrypted = await downloadEncrypted(image.url, { limit: MAX_IMAGE_BYTES, timeoutMs: IMAGE_TIMEOUT_MS })
        const data = decryptBytes(encrypted, image.aeskey)
        media.push(normalizeImageMedia({ kind: 'image', data }))
      } catch (error) {
        imageFailed = true
        const code = mediaLogReason(error)
        safeLog(`[wecom] 图片读取失败（已忽略）：${code}`)
        if (code === 'media-too-large') hints.push(HINT_IMAGE_TOO_LARGE)
      }
    }
    if (imageFailed && !hints.includes(HINT_IMAGE_TOO_LARGE)) hints.push(HINT_IMAGE_FAILED)

    const file = collectFile(body)
    if (file) {
      try {
        const encrypted = await downloadEncrypted(file.url, { limit: MAX_INPUT_FILES_BYTES, timeoutMs: FILE_TIMEOUT_MS })
        const data = decryptBytes(encrypted, file.aeskey)
        if (data.length > MAX_INPUT_FILES_BYTES) throw new WecomInputError('media-too-large', '媒体超过大小限制')
        // 文件名只保留 basename；平台字段在部分版本叫 filename、部分叫 file_name。
        const name = sanitizeFileName(file.filename) || sanitizeFileName(file.file_name) || 'file.bin'
        media.push({ kind: 'file', data, name })
      } catch (error) {
        const code = mediaLogReason(error)
        safeLog(`[wecom] 文件读取失败（已忽略）：${code}`)
        hints.push(code === 'media-too-large' ? HINT_FILE_TOO_LARGE : HINT_FILE_FAILED)
      }
    }
    return { media, hints }
  }

  // —— 被动回复帧队列 ——

  function pruneFrames (chatId, now = Date.now()) {
    const list = pendingFrames.get(chatId)
    if (!list) return []
    const alive = list.filter((item) => item.expiresAt > now)
    if (alive.length > 0) pendingFrames.set(chatId, alive)
    else pendingFrames.delete(chatId)
    return alive
  }

  /**
   * 记住一条回调帧等待回复。TTL 120s、单聊天最多 20 帧；超限时清空待回复帧
   * （这些消息的回复一律改走主动推送，避免把回复错配到更早的消息上）。
   */
  function rememberFrame (chatId, frame) {
    const list = pruneFrames(chatId)
    if (list.length >= MAX_PENDING_FRAMES) {
      pendingFrames.delete(chatId)
      safeLog(`[wecom] 待回复回调帧超过上限（${MAX_PENDING_FRAMES}），改走主动推送`)
      return
    }
    list.push({ frame, streamId: newStreamId('stream'), started: false, expiresAt: Date.now() + CALLBACK_TTL_MS })
    pendingFrames.set(chatId, list)
  }

  function shiftFrame (chatId) {
    const list = pruneFrames(chatId)
    if (list.length === 0) return undefined
    const item = list.shift()
    if (list.length === 0) pendingFrames.delete(chatId)
    else pendingFrames.set(chatId, list)
    return item
  }

  /** 回调过期（平台明确拒绝）：846605。只有这种错误允许安全改走主动推送。 */
  function isExpiredCallback (error) {
    const code = Number(error?.errcode ?? error?.code ?? error?.response?.data?.errcode)
    return code === 846605
  }

  // —— 发送失败分类 ——

  function readErrorStatus (error) {
    for (const candidate of [error?.httpStatus, error?.status, error?.statusCode, error?.response?.status]) {
      const value = Number(candidate)
      if (Number.isInteger(value) && value >= 100) return value
    }
    const code = Number(error?.errcode ?? error?.code)
    return Number.isInteger(code) && [400, 403, 429].includes(code) ? code : 0
  }

  function readRetryAfterMs (error) {
    const direct = Number(error?.retryAfterMs)
    if (Number.isFinite(direct) && direct > 0) return Math.round(direct)
    const seconds = Number(error?.retry_after ?? error?.retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
    return 0
  }

  /**
   * 平台明确拒收（400/403/429）→ DeliveryRejected；其余（网络 / 超时 / 5xx / 未知业务码）
   * → 普通 Error（送达未知，绝不自动重发）。错误 message 与 cause 都已脱敏。
   */
  function mapSendError (error, label = '发送') {
    const status = readErrorStatus(error)
    const retryAfterMs = readRetryAfterMs(error)
    const detail = describe(error) || '未知错误'
    const cause = sanitizeCause(error)
    if (status === 429) {
      const wait = retryAfterMs > 0 ? `，retry_after=${Math.ceil(retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`企业微信 ${label} 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs, ...(cause ? { cause } : {}) })
    }
    if (status === 400 || status === 403) {
      return new DeliveryRejected(truncate(`企业微信 ${label} 被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    return new Error(truncate(`企业微信 ${label} 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  // —— 出站 ——

  /**
   * 选一个可用于 replyMedia 的回调帧：先看刚刚 replyStream 用过的帧（归属最准），
   * 再看最早一条待回复帧；replyMedia 与 replyStream 共用同一个回调帧。都过期就返回 undefined，
   * 调用方降级主动推送。TTL / 20 帧上限由 rememberFrame / pruneFrames 统一维护。
   */
  function pickMediaFrame (chatId) {
    const now = Date.now()
    const last = lastReplied.get(chatId)
    if (last) {
      if (last.expiresAt > now) return last
      lastReplied.delete(chatId)
    }
    const pending = pruneFrames(chatId)
    return pending.length > 0 ? pending[0] : undefined
  }

  /** 上传出站文件：SDK 的 uploadMedia(bytes, {type:'file', filename}) → media_id。失败按发送口径分类。 */
  async function uploadMediaBytes (bytes, name, signal) {
    const sender = requireClient()
    const uploader = sender.uploadMedia
    if (typeof uploader !== 'function') {
      throw new Error('企业微信 SDK 不支持媒体上传（缺少 uploadMedia），请升级 @wecom/aibot-node-sdk')
    }
    let uploaded
    try {
      uploaded = await withAbort(Promise.resolve(uploader.call(sender, Buffer.from(bytes), { type: 'file', filename: name })), signal)
    } catch (error) {
      throw mapSendError(error, '上传文件')
    }
    const mediaId = uploaded && typeof uploaded === 'object' ? uploaded.media_id : undefined
    if (typeof mediaId !== 'string' || !mediaId) throw new Error('企业微信 sendFile 上传失败：未返回 media_id')
    return mediaId
  }

  /**
   * 出站文件（M4）：临时文件 → 上传拿 media_id → 优先复用回调帧 replyMedia，
   * 帧缺失/过期/超限时降级为现有主动推送路径。≤20MB，超限与空内容在本地拒绝。
   */
  async function sendFile (chatId, file, signal) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('企业微信 sendFile 未发送：chatId 为空')
    const bytes = toFileBytes(file?.data)
    if (!bytes || bytes.length === 0) throw new Error('企业微信 sendFile 未发送：文件内容为空或 data 不是字节数组')
    if (bytes.length > MAX_OUTBOUND_FILE_BYTES) {
      throw new Error(`企业微信 sendFile 未发送：文件超过 ${Math.round(MAX_OUTBOUND_FILE_BYTES / (1024 * 1024))}MB 上限`)
    }
    const name = sanitizeFileName(file?.name) || 'file'
    await withOutgoingFile(name, bytes, async (path) => {
      signal?.throwIfAborted()
      const data = await readFile(path)
      const mediaId = await uploadMediaBytes(data, name, signal)
      signal?.throwIfAborted()
      const sender = requireClient()
      const frame = typeof sender.replyMedia === 'function' ? pickMediaFrame(target) : undefined
      if (frame) {
        try {
          await withAbort(sender.replyMedia(frame.frame, 'file', mediaId), signal)
          return
        } catch (error) {
          if (!isExpiredCallback(error)) throw mapSendError(error, '回调文件回复')
          safeLog('[wecom] 回调帧已过期，文件改走主动推送')
        }
      }
      // 降级：沿用现有主动发送（sendMessage）路径与错误分类
      await pushMessage(target, { msgtype: 'file', file: { media_id: mediaId } }, '发送文件')
    })
  }

  /** 主动推送（aibot_send_msg）；失败按 400/403/429 分类。 */
  async function pushMessage (chatId, body, label) {
    const sender = requireClient()
    try {
      return await sender.sendMessage(chatId, body)
    } catch (error) {
      throw mapSendError(error, label)
    }
  }

  /**
   * 发文本：优先复用待回复回调帧（被动回复）；帧过期 / 超限 / 不存在时改主动 markdown 推送。
   * 只有帧过期（平台明确拒绝）才安全降级；其它错误按送达未知抛出，不自动重发。
   */
  async function send (chatId, text) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('企业微信 send 未发送：chatId 为空')
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload) throw new Error('企业微信 send 未发送：正文为空')
    const sender = requireClient()
    const item = shiftFrame(target)
    if (item) {
      try {
        await sender.replyStream(item.frame, item.streamId, payload, true)
        // 记住这一帧：随后的文件回传复用同一个回调帧（replyMedia），不必等新消息。
        lastReplied.set(target, { frame: item.frame, expiresAt: item.expiresAt })
        if (lastReplied.size > 256) lastReplied.delete(lastReplied.keys().next().value)
        return
      } catch (error) {
        if (!isExpiredCallback(error)) throw mapSendError(error, '回调回复')
        safeLog('[wecom] 回调回复已过期，改走主动推送')
      }
    }
    await pushMessage(target, { msgtype: 'markdown', markdown: { content: payload } }, '主动推送')
  }

  /** 模板卡片按钮：task_id 只允许数字/字母/_/@-，超长截断。 */
  function cardTaskId (token) {
    const cleaned = String(token ?? '').replace(/[^A-Za-z0-9_@-]/g, '').slice(0, 128)
    if (!cleaned) return 'task'
    return Buffer.byteLength(cleaned, 'utf8') > MAX_TASK_ID_BYTES ? cleaned.slice(0, MAX_TASK_ID_BYTES) : cleaned
  }

  /**
   * 按钮消息：文本 + 编号先送达（卡片不可用时仍可回复序号），再发 template_card
   * （button_interaction，按钮 key 即引擎 token，回调时从 event_key 原样回传）。
   * 卡片被明确拒收时只降级记日志（文本已含编号）；未知错误继续抛给引擎。
   */
  async function sendChoices (chatId, text, buttons) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('企业微信 sendChoices 未发送：chatId 为空')
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    const valid = Array.isArray(buttons)
      ? buttons.filter((button) => button && typeof button.label === 'string' && button.label.trim() && typeof button.token === 'string' && button.token)
      : []
    if (valid.length === 0) {
      await send(target, payload)
      return
    }
    if (valid.length > MAX_CHOICE_BUTTONS) {
      // 让引擎降级为文字菜单（它自己会编号），避免只发出前 6 个造成选择缺失
      throw new Error(`企业微信按钮最多 ${MAX_CHOICE_BUTTONS} 个（本次 ${valid.length} 个）`)
    }
    const oversized = valid.find((button) => Buffer.byteLength(button.token, 'utf8') > MAX_CALLBACK_KEY_BYTES)
    if (oversized) throw new Error(`企业微信按钮 token 超过 ${MAX_CALLBACK_KEY_BYTES} 字节`)
    if (!payload) throw new Error('企业微信 sendChoices 未发送：正文为空')

    const numbered = `${payload}\n\n${valid.map((button, index) => `${index + 1}. ${truncateText(button.label.trim(), 40)}`).join('\n')}`
    await send(target, numbered)

    const card = {
      card_type: 'button_interaction',
      task_id: cardTaskId(valid[0].token),
      main_title: { title: truncateText(payload, 26) },
      sub_title_text: truncateText(payload, 112),
      button_list: valid.map((button) => ({
        text: truncateText(button.label.trim(), MAX_BUTTON_LABEL),
        style: 1,
        // 平台字段名是 key；按钮点击后该值原样回到 event_key，即引擎的 token。
        key: button.token,
      })),
    }
    try {
      await pushMessage(target, { msgtype: 'template_card', template_card: card }, '发送操作卡片')
    } catch (error) {
      if (error instanceof DeliveryRejected) {
        safeLog('[wecom] 操作卡片被拒收，已降级为文字编号（可回复序号或命令）')
        return
      }
      throw error
    }
  }

  // —— 入站 ——

  /** 同会话串行队列：媒体下载 / 慢 handler 不能打乱消息顺序。 */
  function enqueue (chatId, task) {
    const previous = queues.get(chatId) || Promise.resolve()
    const next = previous.then(() => task()).catch((error) => {
      safeLog(`[wecom] 消息处理失败（已忽略该条）：${describe(error)}`)
    })
    queues.set(chatId, next)
    next.finally(() => {
      if (queues.get(chatId) === next) queues.delete(chatId)
    })
    return next
  }

  /** 媒体失败提示：best-effort 主动推送，失败只记日志，不影响正文。 */
  async function pushHints (chatId, hints) {
    if (hints.length === 0) return
    try {
      await requireClient().sendMessage(chatId, { msgtype: 'markdown', markdown: { content: hints.join('\n') } })
    } catch (error) {
      safeLog(`[wecom] 媒体提示发送失败（忽略）：${describe(error)}`)
    }
  }

  /** 用当前回调帧直接回一句提示（不交给 engine，也就不存在后续回复）。 */
  async function replyHintWithFrame (frame, hint) {
    const sender = client
    if (!sender) return
    try {
      await sender.replyStream(frame, newStreamId('hint'), hint, true)
    } catch {
      safeLog('[wecom] 提示回复失败（已忽略）')
    }
  }

  /** 介质（图片/文件/语音）以外的入站归一化 + 串行投递。 */
  async function handleInboundFrame (frame, lc) {
    if (!lc || lc.stopped) return
    const body = frameBody(frame)
    const chattype = typeof body.chattype === 'string' ? body.chattype : ''
    const fromId = typeof body.from?.userid === 'string' ? body.from.userid : ''
    const chatId = chattype === 'group'
      ? (typeof body.chatid === 'string' ? body.chatid : '')
      : fromId
    if (!chatId || !fromId) {
      safeLog(`[wecom] 忽略一帧（缺少会话/发送者，chattype=${chattype || '-'}）`)
      return
    }
    if (chattype !== 'single' && chattype !== 'group') {
      safeLog(`[wecom] 忽略一帧（未知 chattype=${chattype}）`)
      return
    }
    const msgtype = typeof body.msgtype === 'string' ? body.msgtype : ''
    const messageId = wecomMessageId(body.msgid)
    // 去重：重连后平台可能重投同一 msgid
    if (messageId) {
      if (seenIds.has(messageId)) return
      seenIds.add(messageId)
      if (seenIds.size > SEEN_LIMIT) seenIds.delete(seenIds.values().next().value)
    }

    await enqueue(chatId, async () => {
      if (lc.stopped) return
      let text = messageText(body)
      const hints = []
      const media = []
      if (SUPPORTED_MSGTYPES.has(msgtype)) {
        if (msgtype === 'image' || msgtype === 'mixed' || msgtype === 'file') {
          const resolved = await resolveMedia(body)
          media.push(...resolved.media)
          hints.push(...resolved.hints)
        } else if (msgtype === 'voice' && !text) {
          // 语音没有转写文本：交给 engine 的「不支持媒体」提示，而不是静默丢
          media.push({ kind: 'voice-text' })
        }
      } else {
        hints.push(HINT_UNSUPPORTED)
      }
      if (lc.stopped) return

      // 没有任何可交给 engine 的内容：只回提示，不占用待回复帧
      if (!text && media.length === 0) {
        if (hints.length > 0) await replyHintWithFrame(frame, hints.join('\n'))
        return
      }
      // 有正文/可用媒体：媒体失败用主动推送提示（不占用回调帧；后续正文仍走被动回复）
      if (hints.length > 0) await pushHints(chatId, hints)
      if (lc.stopped) return

      rememberFrame(chatId, frame)
      if (typeof handler !== 'function') return
      const msg = {
        chatId,
        ...(fromId ? { userId: fromId } : {}),
        text,
        kind: chattype === 'group' ? 'group' : 'dm',
        // 群聊只在 @ 机器人时才推送回调帧，无需也无法再解析 mention
        addressed: true,
        ...(messageId ? { messageId } : {}),
        ...(media.length > 0 ? { media } : {}),
        context: { msgtype, chattype },
      }
      try {
        await handler(msg)
      } catch (error) {
        safeLog(`[wecom] 处理消息失败（已忽略该条）：${describe(error)}`)
      }
    })
  }

  /**
   * 模板卡片按钮回调：归一化成 text=''、actionToken=event_key 的 ImMessage。
   * 卡片更新只能在事件后 5 秒窗口内做，超时不重试，只记日志降级。
   */
  function handleCardEvent (frame, lc) {
    if (!lc || lc.stopped) return
    const body = frameBody(frame)
    const event = body?.event && typeof body.event === 'object'
      ? (body.event.template_card_event && typeof body.event.template_card_event === 'object' ? body.event.template_card_event : body.event)
      : undefined
    const eventKey = typeof event?.event_key === 'string' ? event.event_key : ''
    const taskId = typeof event?.task_id === 'string' ? event.task_id : ''
    const fromId = typeof body?.from?.userid === 'string' ? body.from.userid : ''
    const group = body?.chattype === 'group'
    const chatId = group ? (typeof body.chatid === 'string' ? body.chatid : '') : fromId
    if (!chatId || !fromId || !eventKey) {
      safeLog('[wecom] 忽略一帧卡片事件（缺少会话/操作者/event_key）')
      return
    }
    const messageId = wecomMessageId(body.msgid)
    // 先尝试更新原卡片（窗口只有 5s），失败/超时只记日志、不重试、不阻塞业务处理
    updateCardWithinWindow(frame, taskId).catch(() => {})
    if (typeof handler !== 'function') return
    const msg = {
      chatId,
      userId: fromId,
      text: '',
      kind: group ? 'group' : 'dm',
      addressed: true,
      ...(messageId ? { messageId } : {}),
      actionToken: eventKey,
      context: { msgtype: 'event', event: 'template_card_event', ...(taskId ? { taskId } : {}) },
    }
    Promise.resolve(handler(msg)).catch((error) => {
      safeLog(`[wecom] 按钮操作失败（已忽略）：${describe(error)}`)
    })
  }

  /** 卡片更新：5 秒窗口内完成，超时/失败都不重试。 */
  async function updateCardWithinWindow (frame, taskId) {
    const sender = client
    if (!sender || typeof sender.updateTemplateCard !== 'function') {
      safeLog('[wecom] 卡片更新能力不可用，已降级为不更新')
      return
    }
    const card = {
      card_type: 'text_notice',
      ...(taskId ? { task_id: cardTaskId(taskId) } : {}),
      main_title: { title: HINT_THINKING },
    }
    try {
      await withTimeout(sender.updateTemplateCard(frame, card), CARD_UPDATE_WINDOW_MS, 'card-update-timeout')
    } catch {
      safeLog('[wecom] 卡片更新失败或超出 5 秒窗口（不重试，已降级）')
    }
  }

  // —— 生命周期 ——

  /** 鉴权类错误判定：只用来给出静态结论，不会把平台原文写进错误/日志。 */
  function isAuthFailure (error) {
    const detail = `${error?.code ?? ''} ${error?.message ?? ''}`
    return /WS_AUTH_FAILURE|auth|unauthorized|invalid|secret|credential|认证|鉴权/i.test(detail)
  }

  async function doStart () {
    state = 'starting'
    lastError = ''
    statusText = '正在连接'
    const lc = { stopped: false }
    lifecycle = lc
    let ws = null
    try {
      const sdk = await loadSdk()
      if (lc.stopped) { state = 'stopped'; return }
      sdkLogger = makeSdkLogger()
      const wsUrl = typeof config?.wsUrl === 'string' ? config.wsUrl.trim() : ''
      if (wsUrl && !/^(https?|wss?):\/\//i.test(wsUrl)) throw new Error('企业微信 wsUrl 必须是 http(s) 或 ws(s) 地址')
      const next = new sdk.WSClient({
        botId,
        secret,
        ...(wsUrl ? { wsUrl } : {}),
        // 鉴权失败不无限重试：启动时给出明确结论，而不是后台循环尝试到天荒地老
        maxAuthFailureAttempts: 1,
        logger: sdkLogger,
      })
      ws = next
      client = next

      const ready = new Promise((resolve, reject) => {
        let done = false
        const finish = (error) => {
          if (done) return
          done = true
          clearTimeout(timer)
          if (error) reject(error)
          else resolve()
        }
        const timer = setTimeout(() => finish(new Error('企业微信长连接超时（请检查网络与机器人配置）')), HANDSHAKE_TIMEOUT_MS)
        timer.unref?.()

        next.on('connected', () => {
          if (lc.stopped) return
          statusText = '正在认证'
        })
        next.on('authenticated', () => {
          if (lc.stopped) return
          statusText = '长连接已建立'
          finish()
        })
        next.on('disconnected', () => {
          if (lc.stopped) return
          statusText = '已断开'
          safeLog('[wecom] 长连接断开（SDK 将自动重连）')
        })
        next.on('reconnecting', () => {
          if (lc.stopped) return
          statusText = '重连中'
          safeLog('[wecom] 正在重连长连接')
        })
        next.on('error', (error) => {
          if (lc.stopped) return
          if (state === 'starting' && isAuthFailure(error)) {
            statusText = '鉴权失败'
            finish(new Error('企业微信鉴权失败，请检查 Bot ID / Secret'))
            return
          }
          lastError = describe(error) || '长连接异常'
          if (state === 'running') statusText = '长连接异常'
          safeLog(`[wecom] 长连接异常（详情已脱敏）：${lastError}`)
        })
        next.on('message', (frame) => {
          if (lc.stopped) return
          handleInboundFrame(frame, lc).catch((error) => {
            safeLog(`[wecom] 入站处理异常（已忽略该帧）：${describe(error)}`)
          })
        })
        next.on('event.template_card_event', (frame) => {
          if (lc.stopped) return
          try {
            handleCardEvent(frame, lc)
          } catch (error) {
            safeLog(`[wecom] 卡片事件处理异常（已忽略）：${describe(error)}`)
          }
        })
      })

      next.connect()
      await ready
      if (lc.stopped) {
        try { next.disconnect() } catch { /* 已断开：忽略 */ }
        if (client === next) client = null
        if (lifecycle === lc) lifecycle = null
        state = 'stopped'
        return
      }
      state = 'running'
      statusText = '长连接已建立'
      safeLog('[wecom] 长连接已建立')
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
      statusText = `错误：${lastError || '连接失败'}`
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
    if (current) current.stopped = true
    const pendingStart = startTask
    if (pendingStart) await pendingStart.catch(() => {})
    const late = lifecycle
    if (late) late.stopped = true
    const sender = client
    client = null
    if (sender) {
      try { sender.disconnect() } catch { /* 已断开：忽略 */ }
    }
    pendingFrames.clear()
    queues.clear()
    seenIds.clear()
    lifecycle = null
    statusText = '已停止'
    if (state !== 'idle') state = 'stopped'
  }

  // —— 诊断 ——

  function classifyProbeError (error) {
    if (error?.code === 'aborted' || error?.aborted === true) return { status: 'unverified', reason: 'aborted' }
    if (error?.code === 'probe-timeout' || /timeout/i.test(String(error?.message ?? ''))) return { status: 'unverified', reason: 'timeout' }
    const status = readErrorStatus(error)
    const errcode = Number(error?.errcode ?? error?.code)
    if (status === 429 || errcode === 45009) return { status: 'unverified', reason: 'rate-limited' }
    if (errcode === 40001 || errcode === 40014 || errcode === 60001 || status === 401) return { status: 'failed', reason: 'unauthorized' }
    if (status === 403) return { status: 'failed', reason: 'forbidden' }
    if (status >= 500) return { status: 'unverified', reason: 'network-error' }
    return { status: 'failed', reason: 'rejected' }
  }

  /**
   * 只读诊断：凭据 / 长连接本地状态 / 现有连接 ping 回执。
   * 不建新连接、不发消息；ping 复用公开 reply(cmd:'ping') 通道（SDK 心跳）。
   */
  async function probe (signal) {
    const checks = []
    const credentialsStart = Date.now()
    checks.push({ id: 'credentials', status: 'passed', durationMs: Date.now() - credentialsStart })

    const connectionStart = Date.now()
    const running = state === 'running' && client !== null
    if (!running) {
      checks.push({
        id: 'connection',
        status: state === 'error' ? 'failed' : 'unverified',
        durationMs: Date.now() - connectionStart,
        reason: state === 'error' ? 'connect-failed' : (state === 'starting' ? 'connecting' : 'not-started'),
      })
      checks.push({ id: 'heartbeat', status: 'unverified', reason: 'not-connected' })
      return checks
    }
    if (client.isConnected === false) {
      // SDK 断开重连中：ping 一定失败，直接给 unverified，不浪费一次请求
      checks.push({ id: 'connection', status: 'unverified', durationMs: Date.now() - connectionStart, reason: 'reconnecting' })
      checks.push({ id: 'heartbeat', status: 'unverified', reason: 'not-connected' })
      return checks
    }
    checks.push({ id: 'connection', status: 'passed', durationMs: Date.now() - connectionStart })

    if (signal?.aborted) {
      checks.push({ id: 'heartbeat', status: 'unverified', reason: 'aborted' })
      return checks
    }
    const heartbeatStart = Date.now()
    const frame = { headers: { req_id: `diagnostic_${randomUUID().replace(/-/g, '')}` } }
    try {
      const result = await withAbort(
        withTimeout(requireClient().reply(frame, {}, 'ping'), PROBE_TIMEOUT_MS, 'probe-timeout'),
        signal,
      )
      const errcode = Number(result?.errcode)
      if (Number.isFinite(errcode) && errcode !== 0) {
        throw Object.assign(new Error('ping rejected'), { errcode })
      }
      checks.push({ id: 'heartbeat', status: 'passed', durationMs: Date.now() - heartbeatStart })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'heartbeat', status: verdict.status, durationMs: Date.now() - heartbeatStart, reason: verdict.reason })
    }
    return checks
  }

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'wecom',
    platform: 'wecom',
    label: typeof label === 'string' && label ? label : meta.label,
    maxMessageLength: meta.maxMessageLength,
    // 回调型通道：回复必须复用回调帧，不能等消息合并窗口
    skipMerge: true,
    start,
    stop,
    status () {
      if (state === 'running') {
        if (client && client.isConnected === false) return '已断开'
        if (lastError) return `长连接已建立（最近错误：${lastError}）`
        return statusText === '重连中' ? '长连接重连中' : '长连接已建立'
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
    sendFile,
    sendChoices,
    canDeliverDeferred () {
      return state === 'running' && Boolean(client) && client.isConnected !== false
    },
    probe,
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
