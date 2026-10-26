// dsh-im · 扫码 onboarding 的 PairingHub
//
// 职责（docs/qr-onboarding.md §3）：同一平台同时只允许一个配对尝试，驱动 connector 的
// start/poll 状态机，成功后把凭据交给 onSuccess（由 manager 落库），对外只暴露 PairingView。
//
// 不变量：
// - 视图永远不含 credentials / settings / meta（白名单字段，见 #view）；
// - saving 阶段禁止 cancel：平台侧机器人已建好，本地必须落盘；
// - 所有 timer 都 unref()；dispose() 清理全部定时器与 AbortController；
// - 日志只写 platform + phase + 静态原因码，不写二维码内容 / 设备码 / secret。
import { renderQrDataUrl, isRasterQr } from './render.js'
import { createConnector as createFeishuConnector } from './connectors/feishu.js'
import { createConnector as createDingtalkConnector } from './connectors/dingtalk.js'
import { createConnector as createWecomConnector } from './connectors/wecom.js'
import { createConnector as createWeixinConnector } from './connectors/weixin.js'

/** 对外可见的配对阶段（与 docs/qr-onboarding.md 的 PairingView.phase 严格一致）。 */
export const PAIRING_PHASES = Object.freeze(['idle', 'starting', 'waiting', 'scanned', 'saving', 'success', 'expired', 'failed'])

/** 进行中的阶段：重复 start 直接返回当前视图，不重复发起平台请求。 */
const ACTIVE_PHASES = Object.freeze(['starting', 'waiting', 'scanned', 'saving'])

/** 失败原因只允许这四种静态码（§2：失败只回静态原因码，不回平台正文）。 */
export const FAILURE_CODES = Object.freeze(['network', 'expired', 'unsupported', 'failed'])

/** 轮询间隔安全范围：connector 会返回 ≥2s；下限只用于测试注入，避免忙轮询。 */
const MIN_POLL_MS = 50
const MAX_POLL_MS = 10_000
const DEFAULT_POLL_MS = 3_000
const DEFAULT_TTL_MS = 5 * 60_000
/** 连续轮询失败上限：瞬时网络抖动/长轮询超时不应立刻中断配对，持续失败才置 failed。 */
const MAX_POLL_ERRORS = 3

/**
 * 平台 → connector 工厂。lark 复用飞书 connector（账号域不同）。
 * @type {Readonly<Record<string, Function>>}
 */
export const DEFAULT_CONNECTORS = Object.freeze({
  feishu: createFeishuConnector,
  lark: createFeishuConnector,
  dingtalk: createDingtalkConnector,
  wecom: createWecomConnector,
  weixin: createWeixinConnector,
})

function reason (code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function clampPoll (value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_POLL_MS
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, Math.round(ms)))
}

function normalizeCode (value, fallback = 'failed') {
  return FAILURE_CODES.includes(value) ? value : fallback
}

function platformOf (value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 渲染失败只允许这些静态原因落日志（其它一律 unknown）。 */
const STATIC_RENDER_REASONS = Object.freeze([
  '二维码内容为空，未生成二维码',
  '请安装可选依赖 qrcode（npm i qrcode）后重试扫码绑定',
  '二维码渲染结果无效',
])

function staticRenderReason (error) {
  const message = typeof error?.message === 'string' ? error.message.trim() : ''
  return STATIC_RENDER_REASONS.includes(message) ? message : 'unknown'
}

/** 带 AbortSignal 的 sleep；timer 必须 unref（否则插件卸载会被拖住）。 */
function sleep (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    function cleanup () {
      signal?.removeEventListener('abort', aborted)
    }
    function done () {
      cleanup()
      resolve()
    }
    function aborted () {
      clearTimeout(timer)
      cleanup()
      reject(signal.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', aborted, { once: true })
  })
}

export class PairingHub {
  #sessions = new Map()
  #logger
  #fetchImpl
  #connectors
  #render
  #onSuccess
  #disposed = false

  /**
   * @param {{
   *   log?: ((line: string) => void) | { info?: Function, warn?: Function, error?: Function },
   *   fetchImpl?: Function,
   *   connectors?: Record<string, Function>,
   *   render?: (payload: string) => Promise<string>,
   *   onSuccess?: (platform: string, payload: { credentials: Record<string, string>, settings: object, ownerOpenId: string }) => unknown,
   * }} [options]
   */
  constructor (options = {}) {
    this.#logger = options.log
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.#connectors = { ...DEFAULT_CONNECTORS, ...(options.connectors ?? {}) }
    this.#render = typeof options.render === 'function' ? options.render : renderQrDataUrl
    this.#onSuccess = typeof options.onSuccess === 'function' ? options.onSuccess : undefined
  }

  /** 当前进行中的平台数量（诊断用，不含终态记录）。 */
  get size () {
    let count = 0
    for (const session of this.#sessions.values()) if (ACTIVE_PHASES.includes(session.phase)) count += 1
    return count
  }

  /**
   * 开始（或返回进行中）的配对。
   * @param {string} platform
   * @param {object} [settings]
   * @returns {Promise<{ platform: string, phase: string, qrImage?: string, expiresAt?: number, pollIntervalMs?: number, error?: string, accountId?: string }>}
   */
  async start (platform, settings = {}) {
    const id = this.#requirePlatform(platform)
    if (this.#disposed) throw reason('failed', '扫码模块已卸载')
    const existing = this.#sessions.get(id)
    if (existing && ACTIVE_PHASES.includes(existing.phase)) return this.#view(id)

    this.#teardown(existing)
    const session = {
      platform: id,
      phase: 'starting',
      settings: settings && typeof settings === 'object' ? { ...settings } : {},
      connector: undefined,
      controller: new AbortController(),
      qrImage: undefined,
      expiresAt: undefined,
      pollIntervalMs: undefined,
      error: undefined,
      accountId: undefined,
      expiryTimer: undefined,
    }
    this.#sessions.set(id, session)
    this.#writeLog('info', `${id} starting`)

    try {
      session.connector = this.#createConnector(id, session.settings)
      const begun = await session.connector.start(session.controller.signal)
      if (!this.#isCurrent(session)) return this.#view(id)
      session.qrImage = await this.#resolveQrImage(begun)
      if (!this.#isCurrent(session)) return this.#view(id)
      session.expiresAt = Number.isFinite(begun?.expiresAt) ? Number(begun.expiresAt) : Date.now() + DEFAULT_TTL_MS
      session.pollIntervalMs = clampPoll(begun?.pollIntervalMs)
      session.phase = 'waiting'
      this.#writeLog('info', `${id} waiting`)
      this.#armExpiry(session)
      void this.#pollLoop(session).catch(() => undefined)
      return this.#view(id)
    } catch (error) {
      if (!this.#isCurrent(session)) return this.#view(id)
      this.#fail(session, error)
      return this.#view(id)
    }
  }

  /** 只读视图；顺带把「已到过期时间但轮询还没跑到」的会话置为 expired。 */
  status (platform) {
    const id = this.#requirePlatform(platform)
    const session = this.#sessions.get(id)
    if (session && (session.phase === 'waiting' || session.phase === 'scanned')) {
      if (session.expiresAt && Date.now() >= session.expiresAt) this.#expire(session)
    }
    return this.#view(id)
  }

  /** 重新生成二维码：取消当前尝试并用同一份 settings 重新开始。 */
  async refresh (platform) {
    const id = this.#requirePlatform(platform)
    const session = this.#sessions.get(id)
    if (session?.phase === 'saving') return this.#view(id)
    const settings = session ? { ...session.settings } : {}
    this.#teardown(session)
    this.#writeLog('info', `${id} refresh`)
    return await this.start(id, settings)
  }

  /** 取消配对；saving 阶段拒绝（返回当前视图）。 */
  cancel (platform) {
    const id = this.#requirePlatform(platform)
    const session = this.#sessions.get(id)
    if (!session) return this.#view(id)
    if (session.phase === 'saving') {
      this.#writeLog('info', `${id} saving`)
      return this.#view(id)
    }
    this.#teardown(session)
    this.#writeLog('info', `${id} idle`)
    return this.#view(id)
  }

  /** 插件卸载：清理所有 connector 与定时器。 */
  dispose () {
    this.#disposed = true
    for (const session of this.#sessions.values()) this.#teardown(session)
    this.#sessions.clear()
  }

  /** 只读视图（白名单字段，绝不包含 credentials/settings/meta）。 */
  #view (platform) {
    const session = this.#sessions.get(platform)
    if (!session) return { platform, phase: 'idle' }
    const active = ACTIVE_PHASES.includes(session.phase)
    const view = { platform, phase: session.phase }
    if (session.qrImage) view.qrImage = session.qrImage
    if (session.expiresAt !== undefined) view.expiresAt = session.expiresAt
    if (active && session.pollIntervalMs !== undefined) view.pollIntervalMs = session.pollIntervalMs
    if (session.error) view.error = session.error
    if (session.accountId) view.accountId = session.accountId
    return view
  }

  #requirePlatform (platform) {
    const id = platformOf(platform)
    if (!id || typeof this.#connectors[id] !== 'function') {
      throw reason('unsupported', '该平台不支持扫码绑定')
    }
    return id
  }

  #isCurrent (session) {
    return !this.#disposed && this.#sessions.get(session.platform) === session && !session.controller.signal.aborted
  }

  #createConnector (platform, settings) {
    try {
      return this.#connectors[platform]({ platform, settings, fetchImpl: this.#fetchImpl, log: this.#logger })
    } catch {
      throw reason('failed', '扫码模块初始化失败')
    }
  }

  /** connector 的 qrPayload/qrImage → data URL；内容可能是内联图，也可能需要本地渲染。 */
  async #resolveQrImage (begun) {
    const direct = typeof begun?.qrImage === 'string' && isRasterQr(begun.qrImage) ? begun.qrImage.trim() : ''
    if (direct) return direct
    const payload = [begun?.qrPayload, begun?.qrUrl, begun?.qrImage].find((value) => typeof value === 'string' && value.trim())
    if (!payload) throw reason('failed', '平台没有返回二维码内容')
    // weixin 的 qrcode_img_content 可能就是内联图片：不需要再渲染。
    if (isRasterQr(payload)) return payload.trim()
    try {
      const rendered = await this.#render(payload)
      if (!isRasterQr(rendered)) throw new Error('render-invalid')
      return rendered
    } catch (error) {
      // 渲染失败原因只允许白名单里的静态文案（缺依赖 / 内容为空 / 结果无效）落日志，
      // 其余（含 qrcode 库自己的错误）统一记 unknown，避免把二维码内容带进日志。
      this.#writeLog('warn', `render failed reason=${staticRenderReason(error)}`)
      throw reason('failed', '二维码生成失败')
    }
  }

  #armExpiry (session) {
    this.#clearExpiry(session)
    if (!session.expiresAt) return
    const delay = session.expiresAt - Date.now()
    if (delay <= 0) {
      this.#expire(session)
      return
    }
    session.expiryTimer = setTimeout(() => {
      session.expiryTimer = undefined
      if (!this.#isCurrent(session)) return
      if (session.phase === 'waiting' || session.phase === 'scanned') this.#expire(session)
    }, delay)
    session.expiryTimer.unref?.()
  }

  #clearExpiry (session) {
    if (!session?.expiryTimer) return
    clearTimeout(session.expiryTimer)
    session.expiryTimer = undefined
  }

  /** 过期：清二维码图片，停止轮询；expiresAt 保留给 UI 显示「已过期」。 */
  #expire (session) {
    if (!this.#isCurrent(session)) return
    session.phase = 'expired'
    session.error = 'expired'
    session.qrImage = undefined
    this.#clearExpiry(session)
    this.#cancelConnector(session)
    this.#writeLog('info', `${session.platform} expired`)
  }

  #fail (session, error) {
    const code = normalizeCode(error?.code)
    session.phase = 'failed'
    session.error = code
    session.qrImage = undefined
    session.expiresAt = undefined
    this.#clearExpiry(session)
    this.#cancelConnector(session)
    // 只记静态原因码，不记平台正文 / 二维码内容 / 凭据。
    this.#writeLog('warn', `${session.platform} failed code=${code}`)
  }

  #cancelConnector (session) {
    try {
      session.connector?.cancel?.()
    } catch { /* connector 清理失败不影响状态机 */ }
    session.connector = undefined
  }

  #teardown (session) {
    if (!session) return
    this.#clearExpiry(session)
    try {
      session.controller.abort()
    } catch { /* 已中止 */ }
    this.#cancelConnector(session)
    if (this.#sessions.get(session.platform) === session) this.#sessions.delete(session.platform)
  }

  async #pollLoop (session) {
    let pollErrors = 0
    while (this.#isCurrent(session) && session.phase !== 'saving') {
      if (session.expiresAt && Date.now() >= session.expiresAt) {
        this.#expire(session)
        return
      }
      let polled
      try {
        polled = await session.connector.poll(session.controller.signal)
        pollErrors = 0
      } catch (error) {
        if (!this.#isCurrent(session)) return
        // 平台明确说过期：直接进 expired，不当失败重试。
        if (error?.code === 'expired') {
          this.#expire(session)
          return
        }
        pollErrors += 1
        this.#writeLog('warn', `${session.platform} poll error code=${normalizeCode(error?.code)} attempt=${pollErrors}`)
        if (pollErrors >= MAX_POLL_ERRORS) {
          this.#fail(session, error)
          return
        }
        try {
          await sleep(session.pollIntervalMs ?? DEFAULT_POLL_MS, session.controller.signal)
        } catch {
          return
        }
        continue
      }
      if (!this.#isCurrent(session)) return

      const status = polled?.status
      if (status === 'success') {
        await this.#save(session, polled)
        return
      }
      if (status === 'expired') {
        this.#expire(session)
        return
      }
      if (status === 'failed') {
        this.#fail(session, { code: normalizeCode(polled?.error) })
        return
      }
      if (status === 'scanned') {
        if (session.phase !== 'scanned') this.#writeLog('info', `${session.platform} scanned`)
        session.phase = 'scanned'
      } else if (session.phase !== 'scanned') {
        session.phase = 'waiting'
      }

      // connector 可能在轮询中换码（平台自动续期）：换图并顺延过期时间。
      if (typeof polled?.qrPayload === 'string' || typeof polled?.qrImage === 'string') {
        try {
          const nextImage = await this.#resolveQrImage(polled)
          if (!this.#isCurrent(session)) return
          session.qrImage = nextImage
        } catch (error) {
          if (!this.#isCurrent(session)) return
          this.#fail(session, error)
          return
        }
      }
      if (polled?.pollIntervalMs) session.pollIntervalMs = clampPoll(polled.pollIntervalMs)
      try {
        await sleep(session.pollIntervalMs, session.controller.signal)
      } catch {
        return
      }
    }
  }

  async #save (session, polled) {
    session.phase = 'saving'
    session.qrImage = undefined
    session.expiresAt = undefined
    this.#clearExpiry(session)
    this.#writeLog('info', `${session.platform} saving`)

    const credentials = {}
    const source = polled?.credentials
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'string' && value.trim()) credentials[key] = value.trim()
      }
    }
    const ownerOpenId = typeof polled?.ownerOpenId === 'string' ? polled.ownerOpenId.trim() : ''
    if (Object.keys(credentials).length === 0) {
      this.#fail(session, reason('failed', '平台没有返回凭据'))
      return
    }
    // 没有落库回调时不能进入 success：平台侧机器人已建好，但本地什么都没存。
    if (typeof this.#onSuccess !== 'function') {
      this.#fail(session, reason('failed', '缺少账号落库回调'))
      return
    }

    try {
      const result = await this.#onSuccess?.(session.platform, {
        credentials,
        settings: { ...session.settings },
        ownerOpenId,
      })
      // onSuccess 期间若插件被卸载（teardown），不再改状态。
      if (!this.#isCurrent(session) || session.phase !== 'saving') return
      const accountId = typeof result?.account?.id === 'string'
        ? result.account.id
        : typeof result?.accountId === 'string' ? result.accountId : ''
      session.phase = 'success'
      session.error = undefined
      if (accountId) session.accountId = accountId
      this.#writeLog('info', `${session.platform} success`)
    } catch {
      if (!this.#isCurrent(session)) return
      this.#fail(session, reason('failed', '保存账号失败'))
      return
    }
    this.#cancelConnector(session)
  }

  #writeLog (level, text) {
    try {
      const line = `[qr] ${String(text ?? '').replace(/\s+/g, ' ').slice(0, 160)}`
      const logger = this.#logger
      if (logger && typeof logger === 'object' && typeof logger[level] === 'function') {
        logger[level](line)
        return
      }
      if (typeof logger === 'function') logger(line)
    } catch { /* 日志失败不影响配对 */ }
  }
}

/**
 * 工厂形式（与 `new PairingHub(options)` 等价，供偏好函数式装配的调用方使用）。
 * @param {ConstructorParameters<typeof PairingHub>[0]} [options]
 */
export function createPairingHub (options = {}) {
  return new PairingHub(options)
}
