// dsh-im · 飞书 / Lark 渠道适配器（M1 + M2 文件 + M5 渲染）
//
// 职责边界：只做「连接飞书 + 收发消息」——WebSocket 长连接、入站归一化、群 @ 判定、
// 图片 / 文件下载、纯文本 / markdown 卡片 / 文件 / 按钮卡片发送、状态表情、只读诊断。
// send() 会按内容自动选择「纯文本」或「interactive markdown 卡片」（长文/表格/代码），
// 卡片被明确拒收时同一段改发纯文本。准入、会话、队列、投递、审批全在 engine；
// 这里不做业务判断。
//
// 一个文件同时服务飞书与 Lark（config.domain 区分），平台 id 固定 'feishu'，展示名走 label。
//
// 安全约定：config.appSecret 只存在于内存。任何进入日志、错误 message、status 字符串、
// probe 结果的文本都先过 redact()；SDK 自带 logger 被静音（只记一行「详情已隐藏」），
// 避免 axios/SDK 把含 app_secret 的请求配置写进日志。
//
// 协议依据（只读参考实现 @michengai/dsh-im-connect/src/channels/feishu.ts）：
// - 长连接：sdk.WSClient({ appId, appSecret, domain }).start({ eventDispatcher })
// - 事件：sdk.EventDispatcher().register({ 'im.message.receive_v1', 'card.action.trigger' })
// - HTTP：new sdk.Client({...}) 的 im.message.create / im.messageResource.get /
//   im.messageReaction.create / im.file.create，以及 bot info：
//   client.request({ url: '/open-apis/bot/v3/info', method: 'GET' })
import { DeliveryRejected, MAX_IMAGE_BYTES, MAX_INPUT_IMAGES, assertAdapter, normalizeImageMedia } from './contract.js'
import { CHANNEL_META } from './registry.js'

const FEISHU_DOMAIN = 'https://open.feishu.cn'
const LARK_DOMAIN = 'https://open.larksuite.com'

// 普通 API 调用超时。飞书正常 <1s；超时属于「送达未知」，绝不自动重发。
const API_TIMEOUT_MS = 30_000
// 单张图片下载超时；超时按「图片读取失败」回提示，不丢同一条消息里的文字。
const IMAGE_TIMEOUT_MS = 30_000
// 文件下载超时（比图片宽松：20MB 文档在移动网络下可能较慢）。
const FILE_TIMEOUT_MS = 60_000
// 入站文件大小上限（M2）：超过就回提示，不把整个文件拉进内存。
const MAX_FILE_BYTES = 20 * 1024 * 1024
// 出站文件上传上限：飞书 im/file/create 平台限制 30 MB（本地上限提前拦，避免白上传）。
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024
const OUTGOING_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'tif', 'tiff', 'heic'])
function isImageFileName (name) {
  const ext = /\.([a-z0-9]+)$/i.exec(String(name || ''))
  return Boolean(ext && OUTGOING_IMAGE_EXTENSIONS.has(ext[1].toLowerCase()))
}
// WS 握手超时：DNS/代理卡死时让 start() 在有限时间内给出结论，而不是无限挂起。
const HANDSHAKE_TIMEOUT_MS = 15_000
// 错误摘要 / 日志截断：避免把平台长正文写进状态和日志。
const MAX_ERROR_LENGTH = 200
const MAX_LOG_LENGTH = 500
// 卡片按钮上限：飞书卡片按钮过多会挤成一列，engine 侧也最多 10 个。
const MAX_CHOICE_BUTTONS = 10
// plain_text 按钮文案按平台约定截断。
const MAX_BUTTON_LABEL = 60

// 飞书限流：消息接口 230020 / 11232，通用频控 99991400（HTTP 429，旧接口为 400）。
const THROTTLE_CODES = new Set([230020, 11232, 99991400])

// —— 出站渲染（M5）——
// 短纯文本直接发 text；含表格 / 代码围栏 / 超过该长度改用 interactive markdown 卡片。
const CARD_TEXT_THRESHOLD = 800
// 一张卡片最多 5 个 table 元素，超了整个写入会被拒（230099 / ErrCode 11310）。
const CARD_MAX_TABLES = 5
// 单卡正文长度保护（平台卡片内容上限远大于此，取保守值；超出按行拆多张卡）。
const CARD_MAX_TEXT = 20_000

const HINT_IMAGE_FAILED = '图片读取失败或格式不支持，请重新发送图片或改用文字。'
const HINT_TOO_MANY_IMAGES = `单条消息最多接收 ${MAX_INPUT_IMAGES} 张图片，多余的图片已忽略。`
const HINT_FILE_FAILED = '文件读取失败，请重新发送文件或改用文字描述。'
const HINT_FILE_TOO_LARGE = `文件超过 ${MAX_FILE_BYTES / 1024 / 1024} MB 上限，未接收；请压缩后重发或改用文字描述。`

const SUPPORTED_MESSAGE_TYPES = new Set(['text', 'post', 'image', 'file', 'audio', 'media', 'video'])
// 非图片附件：统一走 messageResource.get({ type:'file' }) 下载，media kind 记为 file。
const NON_IMAGE_FILE_TYPES = new Set(['file', 'audio', 'media', 'video'])

/** 平台元数据（registry 是唯一事实源；缺字段时给安全兜底，避免适配器单独跑挂）。 */
function channelMeta (domainKey) {
  const meta = CHANNEL_META?.[domainKey]
  return {
    label: typeof meta?.label === 'string' && meta.label ? meta.label : (domainKey === 'lark' ? 'Lark' : '飞书'),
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

/** content 是 JSON 字符串；解析失败当空对象，绝不因为一条坏消息炸掉事件处理。 */
function parseContent (raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 国际化富文本：{zh_cn:{title,content}} / 直接 {title,content} 两种形态都支持。 */
function pickPost (content) {
  if (!content || typeof content !== 'object') return undefined
  if (Array.isArray(content.content)) return content
  for (const key of ['zh_cn', 'en_us', 'ja_jp']) {
    const candidate = content[key]
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.content)) return candidate
  }
  for (const candidate of Object.values(content)) {
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.content)) return candidate
  }
  return undefined
}

/** 富文本一行内的 span 归并：text 原样、at → @名字（本 bot 的 at 丢弃，给命令解析让路）。 */
function collectPostRow (row, out, botOpenId) {
  if (!row) return
  if (Array.isArray(row)) {
    for (const item of row) collectPostRow(item, out, botOpenId)
    return
  }
  if (typeof row !== 'object') return
  if (row.tag === 'img') {
    if (typeof row.image_key === 'string' && row.image_key) out.images.push(row.image_key)
    return
  }
  if (row.tag === 'at') {
    const openId = typeof row.open_id === 'string' ? row.open_id : (typeof row.user_id === 'string' ? row.user_id : '')
    if (botOpenId && openId === botOpenId) return
    const name = typeof row.user_name === 'string' ? row.user_name : (typeof row.name === 'string' ? row.name : '')
    if (name) out.texts.push(`@${name}`)
    return
  }
  if (typeof row.text === 'string') {
    out.texts.push(row.text)
    return
  }
  // 嵌套结构（如 a 标签里的富文本、代码块）继续递归找 text / img
  for (const value of Object.values(row)) {
    if (value && typeof value === 'object') collectPostRow(value, out, botOpenId)
  }
}

/**
 * 富文本归一化：标题作为首行，每行内部 span 直接拼接（保留原有空格），行间换行。
 * 返回 { text, images }；结构异常时尽量保留已解析内容。
 */
function normalizePost (content, botOpenId) {
  const post = pickPost(content)
  if (!post) return { text: '', images: [] }
  const images = []
  const lines = []
  if (Array.isArray(post.content)) {
    for (const row of post.content) {
      const out = { texts: [], images: [] }
      collectPostRow(row, out, botOpenId)
      if (out.images.length) images.push(...out.images)
      const text = out.texts.join('').trim()
      if (text) lines.push(text)
    }
  }
  const title = typeof post.title === 'string' ? post.title.trim() : ''
  const text = [title, ...lines].filter(Boolean).join('\n')
  return { text, images }
}

/** 去掉正文里对本 bot 的 mention 占位符（@_user_1），其它 mention 换成 @名字。 */
function normalizeMentionText (text, mentions, botOpenId) {
  if (!text || !Array.isArray(mentions)) return text
  let out = text
  for (const mention of mentions) {
    if (!mention || typeof mention !== 'object' || typeof mention.key !== 'string' || !mention.key) continue
    const mentionBot = Boolean(botOpenId && mention.id?.open_id === botOpenId)
    const name = typeof mention.name === 'string' ? mention.name.trim() : ''
    out = out.split(mention.key).join(mentionBot || !name ? '' : `@${name}`)
  }
  const collapsed = out.replace(/[ \t]{2,}/g, ' ').trim()
  return collapsed || out.trim()
}

/** 群消息只有明确 mention 当前机器人本身才算 addressed；@ 其他成员不触发。 */
export function isFeishuBotMentioned (mentions, botOpenId) {
  if (!botOpenId || !Array.isArray(mentions)) return false
  return mentions.some((mention) => mention?.id?.open_id === botOpenId)
}

/* ---------------------------------------------------------------- 出站渲染规划 */

/** Markdown 表格行：以 `|` 开头并且以 `|` 结尾（允许缩进与行尾空白）。 */
function isMarkdownTableLine (line) {
  return /^\s*\|.*\|\s*$/.test(line)
}

/** 是否含表格（要求至少 2 行连续表格行，避免把单个 `|` 误判成表格）。 */
function hasMarkdownTable (text) {
  const lines = String(text ?? '').split('\n')
  let run = 0
  for (const line of lines) {
    if (isMarkdownTableLine(line)) {
      run += 1
      if (run >= 2) return true
    } else {
      run = 0
    }
  }
  return false
}

/** 是否需要走卡片渲染：含表格 / 代码围栏，或超过长度阈值。 */
function shouldRenderAsCard (text) {
  const value = String(text ?? '')
  if (value.length > CARD_TEXT_THRESHOLD) return true
  if (value.includes('```')) return true
  return hasMarkdownTable(value)
}

/** 计算每个表格块的起始行号（连续表格行算一个块）。 */
function tableBlockStarts (lines) {
  const starts = []
  let inTable = false
  lines.forEach((line, index) => {
    const isTable = isMarkdownTableLine(line)
    if (isTable && !inTable) starts.push(index)
    inTable = isTable
  })
  return starts
}

/** 按表格数量拆正文：保证每段最多 maxTables 个 table 元素，且不会把表格切一半。 */
function splitByTableCount (text, maxTables) {
  const lines = String(text ?? '').split('\n')
  const starts = tableBlockStarts(lines)
  if (starts.length <= maxTables) return [String(text ?? '')]
  const parts = []
  let from = 0
  for (let index = maxTables; index < starts.length; index += maxTables) {
    parts.push(lines.slice(from, starts[index]).join('\n'))
    from = starts[index]
  }
  parts.push(lines.slice(from).join('\n'))
  return parts.filter((part) => part.trim() !== '')
}

/** 按长度拆正文（按行切，尽量不在代码围栏中间截断；单行超长才硬切）。 */
function splitByLength (text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value ? [value] : []
  const lines = value.split('\n')
  const parts = []
  let current = ''
  let inFence = false
  const flush = () => {
    if (current) parts.push(current)
    current = ''
  }
  for (const line of lines) {
    const fenceLine = /^\s{0,3}```/.test(line)
    const addition = current ? `\n${line}` : line
    if (current.length + addition.length > limit) {
      if (inFence) {
        // 围栏内到达上限：补一个闭合围栏，下一段重新开围栏，避免代码块被截断
        current += '\n```'
        flush()
        current = `\`\`\`${line ? `\n${line}` : ''}`
      } else if (!current) {
        // 单行本身超长：硬切
        let rest = line
        while (rest.length > limit) {
          parts.push(rest.slice(0, limit))
          rest = rest.slice(limit)
        }
        current = rest
      } else {
        flush()
        current = line
      }
    } else {
      current += addition
    }
    if (fenceLine) inFence = !inFence
  }
  flush()
  return parts
}

/** 规划卡片分段：先按表格数量拆，再按单卡长度拆。 */
function planCardSegments (text) {
  const segments = []
  for (const part of splitByTableCount(text, CARD_MAX_TABLES)) {
    segments.push(...splitByLength(part, CARD_MAX_TEXT))
  }
  return segments
}

/** 从 SDK / axios 抛出的错误里抽出 HTTP 状态、业务码、描述与重试等待（不信任任何文本）。 */
function readFailure (error) {
  const response = error?.response
  const body = response?.data && typeof response.data === 'object' ? response.data : undefined
  const status = Number(response?.status)
  const rawCode = body?.code
  const code = rawCode === 0 || rawCode === '0' ? 0 : (Number.isFinite(Number(rawCode)) ? Number(rawCode) : undefined)
  const text = typeof body?.msg === 'string' && body.msg
    ? body.msg
    : (typeof error?.message === 'string' ? error.message : '')
  const headers = response?.headers
  const retryAfterHeader = typeof headers?.get === 'function' ? headers.get('retry-after') : headers?.['retry-after']
  const retryAfterSeconds = Number(retryAfterHeader)
  return {
    status: Number.isFinite(status) ? status : 0,
    code,
    text,
    retryAfterMs: Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? Math.round(retryAfterSeconds * 1000) : 0,
    network: !response,
    aborted: error?.name === 'AbortError' || error?.code === 'ERR_CANCELED',
    timeout: error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT' || /timeout|timed out/i.test(text),
  }
}

function isThrottleFailure (failure) {
  return failure.status === 429 || THROTTLE_CODES.has(failure.code)
}

/** 统一取出错误里的平台失败信息（业务码抛出的 FeishuApiError 也适用）。 */
function failureOf (error) {
  return error instanceof FeishuApiError ? error.failure : readFailure(error)
}

/** SDK 业务错误：HTTP 200 但 code !== 0（飞书的常规业务失败形态）。 */
class FeishuApiError extends Error {
  constructor (operation, failure) {
    super(`${operation}失败${failure.code !== undefined ? `（code=${failure.code}）` : ''}`)
    this.name = 'FeishuApiError'
    this.operation = operation
    this.failure = failure
  }
}

/** 结果体校验：code 缺省 / 0 视为成功，其它一律抛（由调用方分类）。 */
function assertResultOk (result, operation) {
  if (!result || typeof result !== 'object') return undefined
  const rawCode = result.code
  if (rawCode === undefined || rawCode === null || rawCode === 0 || rawCode === '0') return result
  throw new FeishuApiError(operation, {
    status: 0,
    code: Number.isFinite(Number(rawCode)) ? Number(rawCode) : undefined,
    text: typeof result.msg === 'string' ? result.msg : '',
    retryAfterMs: 0,
    network: false,
  })
}

/** 把轮询/下载到的 chunk 拼成 Uint8Array（contract 要求 Uint8Array）。 */
function concatBytes (chunks, size) {
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** 读取 SDK 的 Readable 流，带大小上限与超时（超限立刻停读，不把大图全拉进内存）。 */
function readStreamBytes (stream, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      reject(new Error('图片资源流不可用'))
      return
    }
    const chunks = []
    let size = 0
    let settled = false
    const finish = (error, data) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) {
        try { stream.destroy?.() } catch { /* 已关闭：忽略 */ }
        reject(error)
      } else {
        resolve(data)
      }
    }
    const timer = setTimeout(() => finish(new Error('图片下载超时')), timeoutMs)
    ;(async () => {
      try {
        for await (const chunk of stream) {
          if (settled) break
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
          size += bytes.length
          if (size > maxBytes) {
            finish(new Error('图片超过大小限制'))
            return
          }
          chunks.push(bytes)
        }
        if (!settled) finish(undefined, concatBytes(chunks, size))
      } catch (error) {
        finish(error)
      }
    })()
  })
}

/** 给 SDK promise 套一个可取消的外壳：signal abort 后立刻放弃等待（不取消底层 HTTP）。 */
function withAbort (promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new Error('飞书 sendFile 已取消'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(new Error('飞书 sendFile 已取消'))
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
 * 创建飞书 / Lark 渠道适配器。
 * @param {{ accountId?: string, label?: string, config?: { appId?: string, appSecret?: string, domain?: 'feishu' | 'lark' },
 *   cursorDir?: string, log?: (line: string) => void, sdk?: object }} options
 * @returns {import('./contract.js').ChannelAdapter}
 */
export function createFeishuChannel (options = {}) {
  const { accountId, label, config, cursorDir: _cursorDir, log, sdk: injectedSdk } = options || {}
  const appId = typeof config?.appId === 'string' ? config.appId.trim() : ''
  const appSecret = typeof config?.appSecret === 'string' ? config.appSecret.trim() : ''
  if (!appId) throw new Error('飞书渠道缺少 config.appId（App ID），无法创建适配器')
  if (!appSecret) throw new Error('飞书渠道缺少 config.appSecret（App Secret），无法创建适配器')

  const domainKey = config?.domain === 'lark' ? 'lark' : 'feishu'
  const domain = domainKey === 'lark' ? LARK_DOMAIN : FEISHU_DOMAIN
  const meta = channelMeta(domainKey)
  const notify = typeof log === 'function' ? log : () => {}

  // —— 状态 ——
  let state = 'idle' // idle | starting | running | stopped | error
  let lifecycle = null // { stopped: boolean }
  let startTask = null
  let handler
  let sdkModule = injectedSdk && typeof injectedSdk === 'object' ? injectedSdk : null
  let sdkPromise = null
  let sdkLogger = null
  let loggerLevel = 1
  let client = null
  let wsClient = null
  let wsConnected = false
  let botOpenId = ''
  let botName = ''
  let lastError = ''
  const chatKinds = new Map() // chatId -> 'dm' | 'group'（卡片回调没带 group 标记时兜底）
  const queues = new Map() // chatId -> Promise（同会话串行，保证消息顺序）

  // —— 脱敏 / 日志 ——

  /** 把 appSecret 与常见 token 形态抹掉；状态、日志、错误 cause 全部走这里。 */
  function redact (text) {
    let out = typeof text === 'string' ? text : String(text ?? '')
    if (appSecret) out = out.split(appSecret).join('***')
    // 防御性兜底：tenant_access_token / app_access_token 形如 t-xxxx / a-xxxx
    out = out.replace(/\b[ta]-[A-Za-z0-9._-]{16,}\b/g, '***')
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

  /** 静音 SDK 日志：只记一行固定提示，绝不把 axios 请求配置（含 app_secret）落到日志。 */
  function makeSdkLogger () {
    const quiet = () => {}
    return {
      fatal: quiet,
      error: () => { safeLog(`[${domainKey}] SDK 请求或连接异常（敏感详情已隐藏）`) },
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
      sdkPromise = import('@larksuiteoapi/node-sdk')
        .then((loaded) => loaded)
        .catch((error) => {
          sdkPromise = null
          throw new Error('请安装可选依赖 @larksuiteoapi/node-sdk（缺少该依赖时飞书 / Lark 渠道不可用：npm i @larksuiteoapi/node-sdk）', { cause: sanitizeCause(error) })
        })
    }
    const loaded = await sdkPromise
    if (!loaded || typeof loaded.Client !== 'function' || typeof loaded.WSClient !== 'function') {
      throw new Error('可选依赖 @larksuiteoapi/node-sdk 版本不完整：缺少 Client / WSClient')
    }
    sdkModule = loaded
    return loaded
  }

  /** 构造 HTTP client；把 defaultHttpInstance 包一层固定超时 + 禁止跟随重定向（避免凭据被带到别处）。 */
  function createClient (sdk) {
    const params = { appId, appSecret, domain, logger: sdkLogger, loggerLevel }
    const base = sdk.defaultHttpInstance
    if (base && typeof base.request === 'function') {
      const httpInstance = Object.create(base)
      httpInstance.request = (requestOptions) => base.request({ ...requestOptions, timeout: API_TIMEOUT_MS, maxRedirects: 0 })
      params.httpInstance = httpInstance
    }
    return new sdk.Client(params)
  }

  function requireClient () {
    if (!client) throw new Error('飞书渠道尚未连接，无法发送消息')
    return client
  }

  function requireSdk () {
    if (!sdkModule) throw new Error('飞书 SDK 尚未加载')
    return sdkModule
  }

  // —— HTTP 只读校验 / 发送失败分类 ——

  /** 显式换一次 tenant_access_token：同时验证 appId + appSecret（失败即凭据不可用）。 */
  async function readTenantToken (target, { signal } = {}) {
    let result
    try {
      result = await target.request({
        url: '/open-apis/auth/v3/tenant_access_token/internal',
        method: 'POST',
        data: { app_id: appId, app_secret: appSecret },
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      throw new FeishuApiError('校验应用凭据', readFailure(error))
    }
    assertResultOk(result, '校验应用凭据')
    const token = typeof result?.tenant_access_token === 'string' ? result.tenant_access_token : ''
    if (!token) {
      throw new FeishuApiError('校验应用凭据', { status: 0, code: undefined, text: '响应缺少 tenant_access_token', retryAfterMs: 0, network: false })
    }
    return token
  }

  /** 机器人身份（open_id / 名字）：群 @ 判定的唯一依据，启动时取一次并缓存。 */
  async function readBotInfo (target, { signal } = {}) {
    let result
    try {
      result = await target.request({ url: '/open-apis/bot/v3/info', method: 'GET', ...(signal ? { signal } : {}) })
    } catch (error) {
      throw new FeishuApiError('读取机器人信息', readFailure(error))
    }
    assertResultOk(result, '读取机器人信息')
    // 飞书 bot info 把 bot 放在顶层（不是 data）；两种都兼容
    const bot = (result?.bot && typeof result.bot === 'object' ? result.bot : undefined) ??
      (result?.data?.bot && typeof result.data.bot === 'object' ? result.data.bot : undefined)
    const openId = typeof bot?.open_id === 'string' ? bot.open_id.trim() : ''
    const name = typeof bot?.app_name === 'string' && bot.app_name ? bot.app_name.trim() : ''
    return { openId, name }
  }

  /** DeliveryRejected（明确拒收，可重试）与普通 Error（送达未知，绝不重发）的分界。 */
  function mapSendError (error) {
    if (error instanceof FeishuApiError) {
      const { failure } = error
      const detail = describe(error)
      const cause = sanitizeCause(error)
      if (isThrottleFailure(failure)) {
        const wait = failure.retryAfterMs > 0 ? `，retry_after=${Math.ceil(failure.retryAfterMs / 1000)}s` : ''
        return new DeliveryRejected(truncate(`飞书 ${detail} 被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs: failure.retryAfterMs, ...(cause ? { cause } : {}) })
      }
      // 业务码非 0 / 4xx = 平台明确拒绝、请求未被受理：允许引擎退避重试
      return new DeliveryRejected(truncate(`飞书 ${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    const failure = readFailure(error)
    const detail = describe(error) || '未知错误'
    const cause = sanitizeCause(error)
    if (isThrottleFailure(failure)) {
      const wait = failure.retryAfterMs > 0 ? `，retry_after=${Math.ceil(failure.retryAfterMs / 1000)}s` : ''
      return new DeliveryRejected(truncate(`飞书发送被限流${wait}`, MAX_ERROR_LENGTH), { retryAfterMs: failure.retryAfterMs, ...(cause ? { cause } : {}) })
    }
    if (failure.status >= 400 && failure.status < 500 && !failure.network) {
      return new DeliveryRejected(truncate(`飞书发送被拒收：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
    }
    // 网络 / 超时 / 5xx / 非 2xx 之外的未知情况：请求可能已被受理 → 送达未知
    return new Error(truncate(`飞书发送失败（送达未知）：${detail}`, MAX_ERROR_LENGTH), cause ? { cause } : undefined)
  }

  function classifyProbeError (error) {
    if (error instanceof FeishuApiError) {
      const { failure } = error
      if (isThrottleFailure(failure)) return { status: 'unverified', reason: 'rate-limited' }
      if (failure.network || failure.status >= 500) return { status: 'unverified', reason: 'network-error' }
      if (failure.status === 401 || failure.code === 10003 || failure.code === 10014) return { status: 'failed', reason: 'unauthorized' }
      if (failure.status === 403) return { status: 'failed', reason: 'forbidden' }
      return { status: 'failed', reason: 'rejected' }
    }
    const failure = readFailure(error)
    if (failure.aborted) return { status: 'unverified', reason: 'aborted' }
    if (failure.timeout) return { status: 'unverified', reason: 'timeout' }
    return { status: 'unverified', reason: 'network-error' }
  }

  // —— 入站 ——

  /** 同会话串行队列：图片下载 / 慢 handler 不能打乱消息顺序。 */
  function enqueue (chatId, task) {
    const previous = queues.get(chatId) || Promise.resolve()
    const next = previous.then(() => task()).catch((error) => {
      safeLog(`[${domainKey}] 消息处理失败（已忽略该条）：${describe(error)}`)
    })
    queues.set(chatId, next)
    next.finally(() => {
      if (queues.get(chatId) === next) queues.delete(chatId)
    })
    return next
  }

  /**
   * 下载消息里的资源（图片 / 文件）：超过 maxBytes 直接失败，不把整个大文件拉进内存。
   * type: 'image' | 'file'（飞书 messageResource.get 的参数）。
   */
  async function downloadResource (messageId, fileKey, type, maxBytes, timeoutMs) {
    const sender = requireClient()
    let resource
    try {
      resource = await sender.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      })
    } catch (error) {
      throw new Error(`资源下载失败：${describe(error)}`)
    }
    // 允许假 SDK 直接返回字节（测试便利）；真实 SDK 返回 { getReadableStream, headers }
    if (resource instanceof Uint8Array) {
      if (resource.length > maxBytes) throw new Error('资源超过大小限制')
      return resource
    }
    if (resource && resource.data instanceof Uint8Array) {
      if (resource.data.length > maxBytes) throw new Error('资源超过大小限制')
      return resource.data
    }
    const headers = resource?.headers
    const contentLength = Number(typeof headers?.get === 'function' ? headers.get('content-length') : headers?.['content-length'])
    if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new Error('资源超过大小限制')
    if (!resource || typeof resource.getReadableStream !== 'function') throw new Error('资源不可读')
    return readStreamBytes(resource.getReadableStream(), maxBytes, timeoutMs)
  }

  /** 媒体读取失败时回一句提示；发送失败只记日志（提示不是正文，不能影响主流程）。 */
  async function sendHint (chatId, text) {
    try {
      await send(chatId, text)
    } catch (error) {
      safeLog(`[${domainKey}] 媒体提示发送失败：${describe(error)}`)
    }
  }

  /**
   * 解析并下载入站消息的媒体。返回 { media, hints }：
   * - 图片：下载 → normalizeImageMedia（PNG/JPEG/GIF/WebP + ≤10MB）
   * - file / audio / media / video：messageResource.get(type:'file') 下载（≤20MB）→
   *   { kind:'file', data, name:basename(file_name || file_key) }
   * - 任何失败都只加一条提示，绝不因此丢掉同一条消息的文字
   */
  async function resolveMedia (message, imageKeys) {
    const media = []
    const hints = []
    const keys = imageKeys.slice(0, MAX_INPUT_IMAGES)
    if (imageKeys.length > MAX_INPUT_IMAGES) hints.push(HINT_TOO_MANY_IMAGES)
    let failed = false
    for (const key of keys) {
      try {
        const data = await downloadResource(message.message_id, key, 'image', MAX_IMAGE_BYTES, IMAGE_TIMEOUT_MS)
        media.push(normalizeImageMedia({ kind: 'image', data }))
      } catch (error) {
        failed = true
        safeLog(`[${domainKey}] 图片读取失败（已跳过）：${describe(error)}`)
      }
    }
    if (failed) hints.push(HINT_IMAGE_FAILED)

    if (NON_IMAGE_FILE_TYPES.has(message.message_type)) {
      const content = parseContent(message.content)
      const fileKey = typeof content.file_key === 'string' ? content.file_key : ''
      const name = sanitizeFileName(content.file_name) || sanitizeFileName(fileKey)
      if (!fileKey) {
        // 内容里没有 file_key：保留可读元数据（不让整条消息无意义地消失）
        media.push({ kind: 'file', ...(name ? { name } : {}) })
      } else {
        try {
          const data = await downloadResource(message.message_id, fileKey, 'file', MAX_FILE_BYTES, FILE_TIMEOUT_MS)
          if (data.length === 0) throw new Error('文件为空')
          media.push({ kind: 'file', data, name: name || 'file.bin' })
        } catch (error) {
          safeLog(`[${domainKey}] 文件读取失败（已跳过）：${describe(error)}`)
          hints.push(/大小限制/.test(describe(error)) ? HINT_FILE_TOO_LARGE : HINT_FILE_FAILED)
        }
      }
    }
    return { media, hints }
  }

  async function handleIncoming (data, lc) {
    if (!lc || lc.stopped) return
    const message = data?.message
    if (!message || typeof message !== 'object') return
    if (message.deleted === true) return
    if (typeof message.message_id !== 'string' || !message.message_id) return
    if (typeof message.chat_id !== 'string' || !message.chat_id) return
    // 机器人自己（或其它应用）发的消息忽略，避免自回环
    if (data?.sender?.sender_type === 'app') return
    if (botOpenId && data?.sender?.sender_id?.open_id === botOpenId) return
    if (!SUPPORTED_MESSAGE_TYPES.has(message.message_type)) return

    const group = message.chat_type === 'group'
    if (!group && message.chat_type !== 'p2p') return
    const kind = group ? 'group' : 'dm'
    const mentions = Array.isArray(message.mentions) ? message.mentions : []
    const addressed = !group || isFeishuBotMentioned(mentions, botOpenId)

    const content = parseContent(message.content)
    let text = ''
    let imageKeys = []
    if (message.message_type === 'text') {
      text = typeof content.text === 'string' ? content.text : ''
      text = normalizeMentionText(text, mentions, botOpenId)
    } else if (message.message_type === 'post') {
      const post = normalizePost(content, botOpenId)
      text = post.text
      imageKeys = post.images
    } else if (message.message_type === 'image') {
      if (typeof content.image_key === 'string' && content.image_key) imageKeys = [content.image_key]
    }

    let media = []
    const hints = []
    if (imageKeys.length > 0 || NON_IMAGE_FILE_TYPES.has(message.message_type)) {
      const resolved = await resolveMedia(message, imageKeys)
      media = resolved.media
      hints.push(...resolved.hints)
    }
    if (!lc || lc.stopped) return

    chatKinds.set(message.chat_id, kind)
    if (hints.length > 0) await sendHint(message.chat_id, hints.join('\n'))
    text = typeof text === 'string' ? text : ''
    if (!text && media.length === 0) return
    if (typeof handler !== 'function') return

    const msg = {
      chatId: message.chat_id,
      ...(typeof data?.sender?.sender_id?.open_id === 'string' && data.sender.sender_id.open_id
        ? { userId: data.sender.sender_id.open_id }
        : {}),
      text,
      kind,
      addressed,
      messageId: message.message_id,
      ...(media.length > 0 ? { media } : {}),
      context: {
        chatType: message.chat_type,
        messageType: message.message_type,
        ...(typeof data?.event_id === 'string' && data.event_id ? { eventId: data.event_id } : {}),
        ...(typeof message.thread_id === 'string' && message.thread_id ? { threadId: message.thread_id } : {}),
      },
    }
    try {
      await handler(msg)
    } catch (error) {
      // 单条隔离：handler 抛错不能打断长连接 / 后续消息
      safeLog(`[${domainKey}] 处理消息失败（已忽略该条）：${describe(error)}`)
    }
  }

  /** 卡片按钮回调 → ImMessage.actionToken；chatId/userId/messageId/kind 尽量还原原消息。 */
  async function handleCardAction (data, lc) {
    if (!lc || lc.stopped || typeof handler !== 'function') return {}
    try {
      const action = data?.action
      const rawValue = action?.value
      const value = rawValue && typeof rawValue === 'object' ? rawValue : undefined
      const token = typeof value?.token === 'string'
        ? value.token
        : (typeof rawValue === 'string' ? rawValue : '')
      const chatId = data?.context?.open_chat_id || data?.open_chat_id
      const messageId = data?.context?.open_message_id || data?.open_message_id
      const userId = data?.operator?.open_id || data?.open_id
      if (!token || typeof chatId !== 'string' || !chatId) return {}
      const group = typeof value?.group === 'boolean' ? value.group : chatKinds.get(chatId) === 'group'
      const msg = {
        chatId,
        text: '',
        kind: group ? 'group' : 'dm',
        addressed: true,
        actionToken: token,
        ...(typeof messageId === 'string' && messageId ? { messageId } : {}),
        ...(typeof userId === 'string' && userId ? { userId } : {}),
        context: { callback: true },
      }
      void Promise.resolve(handler(msg)).catch((error) => {
        safeLog(`[${domainKey}] 按钮回调处理失败：${describe(error)}`)
      })
    } catch (error) {
      safeLog(`[${domainKey}] 按钮回调解析失败：${describe(error)}`)
    }
    return {}
  }

  function createDispatcher (sdk, lc) {
    const dispatcher = new sdk.EventDispatcher({ logger: sdkLogger, loggerLevel })
    dispatcher.register({
      'im.message.receive_v1': (data) => {
        const chatId = typeof data?.message?.chat_id === 'string' ? data.message.chat_id : 'unknown'
        // 不 await：SDK 会串行 await 事件 handler，慢 handler / 大图下载会阻塞后续事件帧。
        // 顺序由 enqueue 的 per-chat 串行队列保证。
        enqueue(chatId, () => handleIncoming(data, lc))
        return {}
      },
      'card.action.trigger': (data) => handleCardAction(data, lc),
    })
    return dispatcher
  }

  // —— 生命周期 ——

  async function doStart () {
    state = 'starting'
    lastError = ''
    wsConnected = false
    const lc = { stopped: false }
    lifecycle = lc
    let ws = null
    try {
      const sdk = await loadSdk()
      sdkLogger = makeSdkLogger()
      loggerLevel = typeof sdk.LoggerLevel?.error === 'number' ? sdk.LoggerLevel.error : 1
      const nextClient = createClient(sdk)
      // 1) 只读校验：tenant_access_token（凭据）+ bot info（身份，群 @ 判定用）
      await readTenantToken(nextClient)
      const bot = await readBotInfo(nextClient)
      if (lc.stopped) {
        state = 'stopped'
        return
      }
      botOpenId = bot.openId
      botName = bot.name
      if (!botOpenId) {
        // bot info 成功但拿不到 open_id：不阻断启动，但群聊 @ 永远判不出来 —— 在 status 里提示
        safeLog(`[${domainKey}] 未能取得机器人 open_id，群聊 @ 将不会响应（请确认应用已开启机器人能力）`)
      }
      client = nextClient
      const dispatcher = createDispatcher(sdk, lc)
      ws = new sdk.WSClient({
        appId,
        appSecret,
        domain,
        logger: sdkLogger,
        loggerLevel,
        handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
        onReady: () => {
          if (lc.stopped) return
          wsConnected = true
          lastError = ''
        },
        onReconnecting: () => {
          if (lc.stopped) return
          wsConnected = false
          safeLog(`[${domainKey}] 长连接断开，正在重连`)
        },
        onReconnected: () => {
          if (lc.stopped) return
          wsConnected = true
          lastError = ''
          safeLog(`[${domainKey}] 长连接已恢复`)
        },
        onError: (error) => {
          if (lc.stopped) return
          wsConnected = false
          lastError = describe(error) || '长连接异常'
          state = 'error'
          safeLog(`[${domainKey}] 长连接异常退出：${lastError}`)
        },
      })
      wsClient = ws
      await ws.start({ eventDispatcher: dispatcher })
      if (lc.stopped) {
        try { ws.close({ force: true }) } catch { /* 已关闭：忽略 */ }
        if (wsClient === ws) wsClient = null
        state = 'stopped'
        return
      }
      // SDK 首次连接失败时 start() 可能直接返回并在后台重连；这里给出确定的启动结论，
      // 避免「status 显示已连接、实际收不到消息」。
      const snapshot = typeof ws.getConnectionStatus === 'function' ? ws.getConnectionStatus() : undefined
      if (snapshot && typeof snapshot.state === 'string' && snapshot.state !== 'connected') {
        try { ws.close({ force: true }) } catch { /* 忽略 */ }
        if (wsClient === ws) wsClient = null
        ws = null
        client = null
        lifecycle = null
        throw new Error(`飞书长连接建立失败（${snapshot.state}）`)
      }
      wsConnected = true
      state = 'running'
      safeLog(`[${domainKey}] 长连接已建立${botName ? `：${botName}` : ''}`)
    } catch (error) {
      if (ws) {
        try { ws.close({ force: true }) } catch { /* 忽略 */ }
      }
      if (wsClient === ws) wsClient = null
      if (lifecycle === lc) lifecycle = null
      client = null
      wsConnected = false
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
    if (current) current.stopped = true
    const pendingStart = startTask
    if (pendingStart) await pendingStart.catch(() => {})
    const late = lifecycle
    if (late) late.stopped = true
    const ws = wsClient
    wsClient = null
    if (ws) {
      try { ws.close({ force: true }) } catch { /* 已关闭：忽略 */ }
    }
    client = null
    lifecycle = null
    wsConnected = false
    if (state !== 'idle') state = 'stopped'
  }

  // —— 出站 ——

  /** 纯文本发送（短文本主路径 + 卡片降级路径共用）。 */
  async function sendTextMessage (sender, target, payload) {
    try {
      const result = await sender.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target, msg_type: 'text', content: JSON.stringify({ text: payload }) },
      })
      assertResultOk(result, '发送消息')
    } catch (error) {
      throw mapSendError(error)
    }
  }

  /** 卡片字号：手机端按大字号渲染，桌面端保持正常（飞书 2.0 卡片的 text_size 引用键）。 */
  const CARD_TEXT_SIZE_KEY = 'cus-0'
  function cardConfig () {
    return {
      wide_screen_mode: true,
      style: { text_size: { [CARD_TEXT_SIZE_KEY]: { default: 'normal', pc: 'normal', mobile: 'large' } } },
    }
  }

  /** interactive markdown 卡片：Schema 2.0（body.elements）——新版飞书才会渲染 Markdown 表格。 */
  async function sendMarkdownCard (sender, target, markdown) {
    const result = await sender.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: target,
        msg_type: 'interactive',
        content: JSON.stringify({
          schema: '2.0',
          config: cardConfig(),
          body: { elements: [{ tag: 'markdown', content: markdown, text_size: CARD_TEXT_SIZE_KEY }] },
        }),
      },
    })
    assertResultOk(result, '发送消息卡片')
  }

  /**
   * 发送正文（M5 渲染策略）：
   * - 短纯文本 → msg_type=text（稳定、省事）；
   * - 含表格 / 代码围栏 / 超长 → interactive markdown 卡片；表格 >5 或超长时拆多张卡；
   * - 某段卡片被平台明确拒收（非限流）→ 该段改发纯文本，不重发卡片；
   * - 限流 / 网络错误沿用 mapSendError（DeliveryRejected / 送达未知）。
   * 日志只记长度与是否降级，不记正文。
   */
  async function send (chatId, text) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('飞书 send 未发送：chatId 为空')
    const payload = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    if (!payload) throw new Error('飞书 send 未发送：正文为空')
    const sender = requireClient()
    if (!shouldRenderAsCard(payload)) {
      await sendTextMessage(sender, target, payload)
      return
    }
    const segments = planCardSegments(payload)
    if (segments.length === 0) {
      await sendTextMessage(sender, target, payload)
      return
    }
    for (const segment of segments) {
      try {
        await sendMarkdownCard(sender, target, segment)
      } catch (error) {
        const normalized = mapSendError(error)
        if (normalized instanceof DeliveryRejected && !isThrottleFailure(failureOf(error))) {
          // 明确拒收：同一条内容改发纯文本，绝不再重发卡片
          safeLog(`[${domainKey}] markdown 卡片被拒收，已降级纯文本（length=${segment.length}）`)
          await sendTextMessage(sender, target, segment)
          continue
        }
        throw normalized
      }
    }
  }

  /** 卡片正文里用 markdown 元素（飞书卡片 1.0 结构，与 im-connect 实测一致）。 */
  function buildChoicesCard (text, choices, group) {
    const elements = [{ tag: 'markdown', content: text }]
    for (const choice of choices) {
      elements.push({
        tag: 'action',
        actions: [{
          tag: 'button',
          text: { tag: 'plain_text', content: String(choice.label).slice(0, MAX_BUTTON_LABEL) },
          type: 'default',
          value: { token: choice.token, group },
        }],
      })
    }
    return { config: { wide_screen_mode: true }, elements }
  }

  /** 卡片被明确拒收时的纯文本降级：正文 + 编号选项（engine 的序号答复可直接用）。 */
  function numberedChoices (text, choices) {
    const lines = [text, '']
    choices.forEach((choice, index) => {
      lines.push(`${index + 1}. ${String(choice.label).slice(0, MAX_BUTTON_LABEL)}`)
    })
    lines.push('', '回复序号选择。')
    return lines.join('\n')
  }

  async function sendChoices (chatId, text, buttons) {
    const choices = Array.isArray(buttons)
      ? buttons.filter((button) => button && typeof button.label === 'string' && typeof button.token === 'string' && button.token).slice(0, MAX_CHOICE_BUTTONS)
      : []
    if (choices.length === 0) return send(chatId, text)
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('飞书 sendChoices 未发送：chatId 为空')
    const sender = requireClient()
    const group = chatKinds.get(target) === 'group'
    try {
      const result = await sender.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: target,
          msg_type: 'interactive',
          content: JSON.stringify(buildChoicesCard(typeof text === 'string' ? text : String(text ?? ''), choices, group)),
        },
      })
      assertResultOk(result, '发送按钮卡片')
    } catch (error) {
      const normalized = mapSendError(error)
      // 限流：再发纯文本只会继续被限流，直接交给引擎退避
      if (normalized instanceof DeliveryRejected && isThrottleFailure(failureOf(error))) throw normalized
      // 卡片被明确拒收（结构/权限/内容过大）：降级纯文本 + 编号，保留可选项
      if (normalized instanceof DeliveryRejected) {
        safeLog(`[${domainKey}] 按钮卡片被拒收，已降级为纯文本：${describe(error)}`)
        await send(target, numberedChoices(typeof text === 'string' ? text : String(text ?? ''), choices))
        return
      }
      // 网络 / 5xx：卡片可能已送达，不能重复发
      throw normalized
    }
  }

  /**
   * 出站文件（M2）：先 `im.file.create` 上传拿 file_key，再发 `msg_type=file` 消息。
   * 失败分类与 send 一致：400/403/429/业务码 → DeliveryRejected；网络/5xx → 普通 Error。
   */
  async function sendFile (chatId, file, signal) {
    const target = typeof chatId === 'string' ? chatId.trim() : ''
    if (!target) throw new Error('飞书 sendFile 未发送：chatId 为空')
    const name = sanitizeFileName(file?.name) || 'file.bin'
    const data = file?.data
    if (!(data instanceof Uint8Array) || data.length === 0) throw new Error('飞书 sendFile 未发送：文件内容为空')
    if (data.length > MAX_UPLOAD_BYTES) {
      throw new Error(`飞书 sendFile 未发送：文件超过上传上限（${MAX_UPLOAD_BYTES / 1024 / 1024} MB）`)
    }
    if (signal?.aborted) throw new Error('飞书 sendFile 已取消')
    const sender = requireClient()
    // 图片优先走 IM 图片消息（内联预览）；上传或发送失败回落到文件消息，不中断交付
    if (isImageFileName(name) && sender.im && sender.im.image && typeof sender.im.image.create === 'function') {
      try {
        const picture = await withAbort(sender.im.image.create({ data: { image_type: 'message', image: Buffer.from(data) } }), signal)
        if (picture && typeof picture === 'object') assertResultOk(picture, '上传图片')
        const imageKey = typeof picture?.image_key === 'string' ? picture.image_key : ''
        if (imageKey) {
          const sentPicture = await withAbort(sender.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: target, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) },
          }), signal)
          assertResultOk(sentPicture, '发送图片消息')
          return
        }
      } catch (error) {
        if (signal?.aborted) throw error
        // 图片消息被拒/不支持：回落到文件消息
      }
    }
    try {
      const uploaded = await withAbort(sender.im.file.create({
        data: { file_type: 'stream', file_name: name, file: Buffer.from(data) },
      }), signal)
      // SDK 正常返回 { file_key }；个别版本把业务码也放在返回体里，先看 code
      if (uploaded && typeof uploaded === 'object') assertResultOk(uploaded, '上传文件')
      const fileKey = typeof uploaded?.file_key === 'string' ? uploaded.file_key : ''
      if (!fileKey) throw new DeliveryRejected('飞书上传文件失败：响应缺少 file_key（未发送文件消息）')
      const result = await withAbort(sender.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: target,
          msg_type: 'file',
          content: JSON.stringify({ file_key: fileKey }),
        },
      }), signal)
      assertResultOk(result, '发送文件消息')
    } catch (error) {
      if (error instanceof DeliveryRejected) throw error
      throw mapSendError(error)
    }
  }

  /**
   * 状态表情（处理中 / 完成 / 失败）。失败只记日志，不影响正文投递；
   * 引擎用 typeof 判断能力，缺这个方法也会自动跳过。
   */
  async function addStatusReaction (message, reactionState) {
    const sender = client
    if (!sender || !message) return
    const messageId = typeof message.messageId === 'string' ? message.messageId : ''
    if (!messageId || reactionState === 'cancelled') return
    const emojiType = reactionState === 'success' || reactionState === 'ended'
      ? 'DONE'
      : (reactionState === 'error' ? 'ERROR' : 'OnIt')
    try {
      const result = await sender.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      })
      assertResultOk(result, '添加状态表情')
    } catch (error) {
      safeLog(`[${domainKey}] 状态表情失败（忽略）：${describe(error)}`)
    }
  }

  // —— 诊断 ——

  /** 只读诊断：显式换 token + bot info；连接项只回本地状态，不建新连接、不发消息。 */
  async function probe (signal) {
    const checks = []
    const pushConnection = () => {
      if (state === 'running' && wsConnected) checks.push({ id: 'long-connection', status: 'passed' })
      else if (state === 'error') checks.push({ id: 'long-connection', status: 'failed', reason: 'connect-failed' })
      else checks.push({ id: 'long-connection', status: 'unverified', reason: state === 'running' ? 'reconnecting' : (state === 'stopped' ? 'stopped' : 'not-started') })
    }

    if (signal?.aborted) {
      checks.push({ id: 'credentials', status: 'unverified', reason: 'aborted' })
      checks.push({ id: 'bot', status: 'unverified', reason: 'aborted' })
      pushConnection()
      return checks
    }

    const credentialsStart = Date.now()
    let sdk
    try {
      sdk = await loadSdk()
    } catch (error) {
      checks.push({ id: 'credentials', status: 'failed', durationMs: Date.now() - credentialsStart, reason: 'sdk-missing' })
      checks.push({ id: 'bot', status: 'unverified', reason: 'sdk-missing' })
      pushConnection()
      return checks
    }
    if (!sdkLogger) sdkLogger = makeSdkLogger()
    if (typeof sdk.LoggerLevel?.error === 'number' && loggerLevel === 1) loggerLevel = sdk.LoggerLevel.error

    // 诊断复用同一 client（tokenManager 会缓存 token）；失败不影响运行中的连接
    let probeClient = client
    if (!probeClient) {
      try {
        probeClient = createClient(sdk)
      } catch (error) {
        checks.push({ id: 'credentials', status: 'failed', durationMs: Date.now() - credentialsStart, reason: 'client-init-failed' })
        checks.push({ id: 'bot', status: 'unverified', reason: 'client-init-failed' })
        pushConnection()
        return checks
      }
    }
    try {
      await readTenantToken(probeClient, { signal })
      checks.push({ id: 'credentials', status: 'passed', durationMs: Date.now() - credentialsStart })
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'credentials', status: verdict.status, durationMs: Date.now() - credentialsStart, reason: verdict.reason })
      checks.push({ id: 'bot', status: 'unverified', reason: 'credentials-unavailable' })
      pushConnection()
      return checks
    }

    const botStart = Date.now()
    try {
      const bot = await readBotInfo(probeClient, { signal })
      if (!bot.openId) {
        checks.push({ id: 'bot', status: 'failed', durationMs: Date.now() - botStart, reason: 'invalid-response' })
      } else {
        // 缓存身份：probe 后再 start 不必重复 bot info；也方便群 @ 判定
        botOpenId = bot.openId
        if (bot.name) botName = bot.name
        checks.push({ id: 'bot', status: 'passed', durationMs: Date.now() - botStart })
      }
    } catch (error) {
      const verdict = classifyProbeError(error)
      checks.push({ id: 'bot', status: verdict.status, durationMs: Date.now() - botStart, reason: verdict.reason })
    }
    pushConnection()
    return checks
  }

  const adapter = {
    id: typeof accountId === 'string' && accountId ? accountId : 'feishu',
    // 平台 id 统一 'feishu'：Lark 由 config.domain 兜在同一份实现里，展示差异走 label。
    platform: 'feishu',
    label: typeof label === 'string' && label ? label : meta.label,
    maxMessageLength: meta.maxMessageLength,
    start,
    stop,
    status () {
      if (state === 'running') {
        if (!wsConnected) return lastError ? `长连接断开：${lastError}` : '长连接重连中'
        if (!botOpenId) return '长连接已建立（未取得机器人 open_id，群聊 @ 不响应）'
        if (lastError) return `长连接已建立（最近错误：${lastError}）`
        return '长连接已建立'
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
