// dsh-im · Telegram 渠道适配器（M0）
//
// 职责边界：只做「连接 Telegram + 收发消息」——getMe/webhook 校验、长轮询、offset 游标、
// 入站归一化、纯文本发送。准入、会话、队列、投递、审批全在 engine；这里不做业务判断。
//
// 安全约定：config.token 只存在于内存。任何进入日志、错误 message、status 字符串的文本
// 都先过 redact()（bot<token> → bot***），错误 cause 也会被脱敏后再挂上去。
//
// 协议依据：https://core.telegram.org/bots/api
import { join } from 'node:path'

import { DeliveryRejected, assertAdapter } from './contract.js'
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

/** 只保留文件名本身（防路径穿越 / 控制字符），空或 '.'/'..' 视为无文件名。 */
function sanitizeFileName (value) {
  if (typeof value !== 'string') return ''
  const base = value.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120)
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return cleaned
}

/**
 * M0 媒体「只识别不下载」：把 photo/document/voice/... 归一化成 ImMedia 元数据，data 留空
 * （data 缺失 = 未下载，宿主按需再取）。任何字段异常都吞掉：不能因为媒体识别失败丢掉文字。
 */
function collectMedia (message) {
  const media = []
  if (!message || typeof message !== 'object') return media
  try {
    const photos = Array.isArray(message.photo) ? message.photo.filter((item) => item && typeof item === 'object') : []
    if (photos.length > 0) {
      // photo 是同一张图的多档尺寸；M0 不下载，只记录「这是一张图」（无原始文件名，name 留空）
      media.push({ kind: 'image', mediaType: 'image/jpeg' })
    }
    const document = message.document
    if (document && typeof document === 'object') {
      const mediaType = typeof document.mime_type === 'string' && document.mime_type ? document.mime_type : undefined
      const name = sanitizeFileName(document.file_name)
      media.push({
        kind: mediaType && mediaType.toLowerCase().startsWith('image/') ? 'image' : 'file',
        ...(mediaType ? { mediaType } : {}),
        ...(name ? { name } : {}),
      })
    }
    for (const key of ['voice', 'audio', 'video', 'video_note', 'animation']) {
      const item = message[key]
      if (!item || typeof item !== 'object') continue
      const mediaType = typeof item.mime_type === 'string' && item.mime_type ? item.mime_type : undefined
      const name = sanitizeFileName(item.file_name)
      media.push({ kind: 'file', ...(mediaType ? { mediaType } : {}), ...(name ? { name } : {}) })
    }
  } catch {
    // 媒体字段结构异常：保留已识别的部分，绝不因此吞掉整条消息
  }
  return media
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

  // —— 入站 ——

  async function handleUpdate (update) {
    if (!update || typeof update !== 'object') return
    // M0 只消费新消息：edited_message / callback_query / 其它类型一律忽略（offset 仍会推进）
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
    const media = collectMedia(message)
    // 无正文也无媒体 = 加群/置顶/改名等系统消息，没有可交给 engine 的内容
    if (!text && media.length === 0) return

    const threadId = message.message_thread_id
    const msg = {
      chatId: typeof threadId === 'number' && threadId > 0 ? `${chat.id}:${threadId}` : String(chat.id),
      ...(message.from?.id !== undefined && message.from?.id !== null ? { userId: String(message.from.id) } : {}),
      ...(typeof message.from?.username === 'string' && message.from.username
        ? { username: message.from.username }
        : (typeof message.from?.first_name === 'string' && message.from.first_name ? { username: message.from.first_name } : {})),
      text,
      kind: direct ? 'dm' : 'group',
      addressed: direct || isAddressedToBot(message, botId, username),
      ...(message.message_id !== undefined ? { messageId: String(message.message_id) } : {}),
      ...(media.length > 0 ? { media } : {}),
      context: { updateId: update.update_id, chatType },
    }
    if (typeof handler !== 'function') return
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
          // M0 只处理 message；edited_message/callback_query 等不拉取，减少无效流量
          allowed_updates: ['message'],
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

  /** DeliveryRejected（明确拒收，可重试）与普通 Error（送达未知，绝不重发）的分界。 */
  function mapSendError (error) {
    if (!(error instanceof TelegramApiError)) {
      const message = describe(error) || '未知错误'
      return error instanceof Error ? new Error(truncate(`telegram sendMessage 失败（送达未知）：${message}`, MAX_ERROR_LENGTH), { cause: sanitizeCause(error) }) : new Error(message)
    }
    const detail = describe(error)
    const cause = sanitizeCause(error)
    if (error.network) {
      // 连接中断/超时：请求可能已被受理，必须按「送达未知」处理
      return new Error(truncate(`telegram sendMessage 请求未完成（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    if (error.status === 429) {
      const retryAfterMs = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0
      const wait = retryAfterMs > 0 ? `，retry_after=${Math.ceil(retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`telegram sendMessage 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs, ...(cause ? { cause } : {}) })
    }
    if (error.status >= 400 && error.status < 500) {
      // 4xx = 平台明确拒绝、请求未被受理：允许引擎自动重试 / 补发
      return new DeliveryRejected(truncate(`telegram sendMessage 被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    // 5xx：平台可能已受理，属于「送达未知」
    return new Error(truncate(`telegram sendMessage 失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  async function send (chatId, text) {
    let route
    try {
      route = parseTelegramChatId(chatId)
    } catch (error) {
      throw new Error(describe(error))
    }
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
    canDeliverDeferred () {
      return state === 'running'
    },
    probe,
  }
  // 用契约自检一次，缺方法/字段在创建期就炸，而不是跑到一半
  return assertAdapter(adapter)
}
