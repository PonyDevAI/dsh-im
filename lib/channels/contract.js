// dsh-im · 统一渠道契约
//
// 渠道适配器只负责「连接平台 + 收发消息」，准入、会话、队列、投递、审批全在 engine。
// 新增渠道 = 实现本文件定义的 ChannelAdapter；不要在内核里写平台分支。
//
// - 必选：start/stop/status/setMessageHandler/send/maxMessageLength/id/platform/label
// - 可选：canDeliverDeferred/probe/authorizes/skipMerge/sendChoices/sendFile/typingIntervalMs
// - 缺某能力时由 engine 自动降级（没有按钮 → 文字菜单；不能补发 → 等待新消息）
//
// 所有方法都不允许把平台凭据写进日志。

/**
 * @typedef {'image' | 'file' | 'voice-text'} ImMediaKind
 *
 * @typedef {object} ImMedia
 * @property {ImMediaKind} kind
 * @property {Uint8Array} [data]      已下载字节（与 path 二选一）
 * @property {string} [mediaType]     MIME；宿主仍按魔数复核
 * @property {string} [name]          展示名 / 文件名
 * @property {string} [text]          voice-text 的转写文本
 * @property {string} [path]          已落盘路径（留给特殊渠道）
 *
 * @typedef {object} ImMessage
 * @property {string} chatId          渠道内会话键（私聊 = 对方 id；群聊 = 群 id，必要时带 topic/thread）
 * @property {string} [userId]        操作者 id；审批/提问归属校验用
 * @property {string} [username]      展示名
 * @property {string} text            正文；纯按钮回调时为空串
 * @property {'dm' | 'group'} [kind]  省略按 dm
 * @property {boolean} [addressed]    群聊里是否真的叫到机器人；false = 忽略
 * @property {string} [messageId]     原消息锚点（去重、状态回执）
 * @property {string} [actionToken]   按钮/回调令牌（P1）
 * @property {Record<string, unknown>} [context] 渠道私有上下文
 * @property {ImMedia[]} [media]
 *
 * @typedef {object} ChannelDiagnosticCheck
 * @property {string} id              稳定原因码（credentials/bot/webhook/gateway/...）
 * @property {'passed' | 'failed' | 'unverified'} status
 * @property {number} [durationMs]
 * @property {string} [reason]        静态原因码或经过脱敏的说明；不回平台正文
 *
 * @typedef {object} ChoiceButton
 * @property {string} label
 * @property {string} value
 *
 * @typedef {object} ChannelAdapter
 * @property {string} id                      账号实例 id（<platform>_<hash>）
 * @property {string} platform                平台 id（telegram/feishu/...）
 * @property {string} label                   展示名
 * @property {number} maxMessageLength        引擎按此分片
 * @property {() => Promise<void> | void} start
 * @property {() => Promise<void> | void} stop
 * @property {() => string} status            人类可读、可脱敏的连接状态
 * @property {(handler: (msg: ImMessage) => void | Promise<void>) => void} setMessageHandler
 * @property {(chatId: string, text: string) => Promise<void>} send  失败必须抛错；明确拒收抛 DeliveryRejected
 * @property {() => boolean} [canDeliverDeferred]  当前是否可后台补发
 * @property {(signal: AbortSignal) => Promise<ChannelDiagnosticCheck[]>} [probe]  只读诊断，不建新连接、不发消息
 * @property {(userId: string) => boolean | undefined} [authorizes] 渠道本地白名单三态
 * @property {boolean} [skipMerge]            回调型渠道不能等合并窗口
 * @property {(chatId: string, text: string, buttons: ChoiceButton[]) => Promise<void>} [sendChoices]  P1
 * @property {(chatId: string, file: { name: string, data: Uint8Array }, signal?: AbortSignal) => Promise<void>} [sendFile]  M2
 * @property {(chatId: string, action: 'typing') => Promise<void>} [sendAction]  P1
 * @property {number} [typingIntervalMs]      P1
 */

/**
 * 平台明确拒收（限流、权限不足、参数被拒）。只有这种错误允许引擎自动重试/补发；
 * 其它错误一律视为「送达未知」，绝不自动重发。
 */
export class DeliveryRejected extends Error {
  /** @param {string} message @param {{ cause?: unknown, retryAfterMs?: number }} [options] */
  constructor (message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DeliveryRejected'
    this.code = 'delivery/rejected'
    this.retryAfterMs = Number.isFinite(options.retryAfterMs) ? Number(options.retryAfterMs) : 0
  }
}

/** 渠道当前不可补发（连接断了/停止接收），保留 journal 记录等下次。 */
export class DeliveryUnavailable extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor (message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DeliveryUnavailable'
    this.code = 'delivery/unavailable'
  }
}

/** 发送失败是否「平台明确拒收」（唯一允许自动重试的条件）。 */
export function isDefiniteSendFailure (error) {
  return error instanceof DeliveryRejected
}

/** 单条入站消息最多图片数 / 单图字节上限（与宿主附件限制对齐，超限回提示而不是静默丢）。 */
export const MAX_INPUT_IMAGES = 4
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** 运行前校验渠道对象；缺必选能力直接抛错，避免运行到一半才炸。 */
export function assertAdapter (adapter) {
  const requiredFn = ['start', 'stop', 'status', 'setMessageHandler', 'send']
  for (const key of requiredFn) {
    if (typeof adapter?.[key] !== 'function') throw new Error(`channel adapter 缺少方法 ${key}`)
  }
  if (typeof adapter.id !== 'string' || !adapter.id) throw new Error('channel adapter 缺少 id')
  if (typeof adapter.platform !== 'string' || !adapter.platform) throw new Error('channel adapter 缺少 platform')
  if (!Number.isFinite(adapter.maxMessageLength) || adapter.maxMessageLength <= 0) {
    throw new Error('channel adapter 的 maxMessageLength 必须是正数')
  }
  return adapter
}
