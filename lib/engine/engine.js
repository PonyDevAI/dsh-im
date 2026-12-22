// dsh-im · 引擎
//
// 入站：去重 → 准入 → 按钮回调/交互答复 → 命令/菜单序号 → 图片直投 → 合并窗口 → 注入会话
// 出站：订阅宿主事件 → 提取 assistant 文本 → 分片投递（三态 + journal）
// 交互：approval/request、user-questions/request 两个 waterfall，只接管已绑定 IM 的会话；
//       适配器有 sendChoices 时发按钮，否则降级文字序号。
import { randomUUID } from 'node:crypto'
import { DeliveryUnavailable } from '../channels/contract.js'
import { decideAccess, decidePrivateAccess, canAnswerInteraction } from './access.js'
import { KeyedSerialQueue, MergeWindow } from './queue.js'
import { ChatCommands, parseCommand } from './commands.js'
import { ApprovalBroker } from './approvals.js'
import { QuestionBroker } from './questions.js'
import { splitText } from './delivery.js'
import { ChoiceStore, parseMenuIndex } from './choices.js'
import { hasMedia, buildPromptContent, mediaFailureText } from './media.js'
import { FileDelivery } from './files.js'
import { RateLimiter } from './limits.js'
import * as M from './messages.js'
import { assistantText } from './assistant-text.js'
import { splitSegments, randomSegmentDelay, DEFAULT_SEGMENT_MARKER } from './segments.js'

const RECOVERY_INTERVAL_MS = 30_000
const PROMPT_TIMEOUT_MS = 60_000

export class ImEngine {
  /**
   * @param {{ ctx: object, accounts: import('../accounts.js').AccountsStore, router: import('./sessions.js').SessionRouter, journal: import('./delivery.js').DeliveryJournal, deliverer: import('./delivery.js').Deliverer, seen: import('./seen.js').SeenStore, config: { mergeTimeoutSecs: number }, log: (line: string) => void }} options
   */
  constructor ({ ctx, accounts, router, journal, deliverer, seen, config, log }) {
    this.ctx = ctx
    this.accounts = accounts
    this.router = router
    this.journal = journal
    this.deliverer = deliverer
    this.seen = seen
    this.config = config
    this.log = log || (() => {})
    /** @type {Map<string, import('../channels/contract.js').ChannelAdapter>} */
    this.adapters = new Map()
    this.approvals = new ApprovalBroker({ log: this.log })
    this.questions = new QuestionBroker({ log: this.log })
    this.choices = new ChoiceStore({ log: this.log })
    this.queue = new KeyedSerialQueue()
    this.interactions = new KeyedSerialQueue()
    this.commands = new ChatCommands({
      ctx,
      router,
      journal,
      log: this.log,
      hooks: { exportSession: (args) => this.exportSession(args), onRenamed: (sessionId, title) => this.syncTopicTitle(sessionId, title) },
    })
    this.limiter = new RateLimiter({
      perMinute: config?.rateLimitPerMinute || 30,
      dailyCap: config?.dailyInjectCap || 300,
      log: this.log,
    })
    this.fileDelivery = new FileDelivery({ host: ctx, log: this.log })
    /** @type {Map<string, object[]>} session/event 环形缓冲（回传本回合文件用） */
    this.eventBuffers = new Map()
    this.merge = new MergeWindow({
      timeoutMs: (config?.mergeTimeoutSecs || 3) * 1000,
      onFlush: (key, items) => this.injectMerged(key, items),
      log: this.log,
    })
    /** 会话 → 最近一条用户消息锚点（状态表情/typing 用） */
    this.anchors = new Map()
    this.disposers = []
    this.recoveryTimer = null
    this.disposed = false
  }

  // ---------------------------------------------------------------- 渠道生命周期

  registerAdapter (accountId, adapter) {
    this.adapters.set(accountId, adapter)
    adapter.setMessageHandler((msg) => {
      void this.onAdapterMessage(accountId, msg)
    })
  }

  unregisterAdapter (accountId) {
    this.cancelAccount(accountId)
    this.adapters.delete(accountId)
  }

  adapter (accountId) {
    return this.adapters.get(accountId)
  }

  isOnline (accountId) {
    return this.adapters.has(accountId)
  }

  /** 账号停用/改配置：取消进行中的交互、拦截补发、清合并缓冲与按钮令牌。 */
  cancelAccount (accountId) {
    try { this.journal.block(accountId) } catch { /* 日志写入失败不影响停用 */ }
    for (const record of this.router.store.list()) {
      if (record.accountId !== accountId) continue
      this.approvals.cancel(record.sessionId)
      this.questions.cancel(record.sessionId)
      this.choices.clearSession(record.sessionId)
      this.anchors.delete(record.sessionId)
      this.merge.cancel(`${accountId}\u0000${record.kind}\u0000${record.chatId}`)
      this.fileDelivery.clearSession(record.sessionId)
      this.eventBuffers.delete(record.sessionId)
    }
  }

  // ---------------------------------------------------------------- 启动/销毁

  start () {
    const on = this.ctx?.on
    if (typeof on === 'function') {
      const subscribe = (name, handler, options = {}) => {
        try {
          const dispose = on(name, handler, { global: true, ...options })
          if (typeof dispose === 'function') this.disposers.push(dispose)
        } catch (error) {
          this.log(`[engine] 订阅事件 ${name} 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      subscribe('session/event', (session, event) => { void this.onSessionEvent(session, event) })
      subscribe('session/disposed', (session) => this.onSessionDisposed(session))
      subscribe('api-session/removed', (sessionId) => this.onSessionRemoved(sessionId))
      subscribe('approval/request', (request, next) => this.enqueueInteraction(request, () => this.onApproval(request, next)), { prepend: true })
      subscribe('user-questions/request', (request, next) => this.enqueueInteraction(request, () => this.onQuestions(request, next)), { prepend: true })
    } else {
      this.log('[engine] 宿主没有 ctx.on，审批/提问接管与自动回复不可用')
    }
    this.recoveryTimer = setInterval(() => { void this.recoverDeliveries() }, RECOVERY_INTERVAL_MS)
    if (typeof this.recoveryTimer.unref === 'function') this.recoveryTimer.unref()
  }

  async recoverDeliveries () {
    try {
      await this.deliverer.recover({
        adapterFor: (accountId) => this.adapters.get(accountId),
        isOnline: (accountId) => this.adapters.has(accountId),
        // 补发前校验绑定没被换到别的聊天/账号，否则标 blocked 等人工处理
        isValid: (entry) => {
          const record = this.router.store.getBySessionId(entry.sessionId)
          return Boolean(record && record.accountId === entry.accountId && record.chatId === entry.chatId && !record.detached)
        },
      })
    } catch (error) {
      this.log(`[engine] 补发巡检失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  dispose () {
    this.disposed = true
    if (this.recoveryTimer) clearInterval(this.recoveryTimer)
    this.recoveryTimer = null
    this.merge.dispose()
    this.approvals.dispose()
    this.questions.dispose()
    this.choices.dispose()
    this.anchors.clear()
    this.limiter.reset()
    this.eventBuffers.clear()
    for (const dispose of this.disposers.splice(0)) {
      try { dispose() } catch { /* ignore */ }
    }
    this.adapters.clear()
  }

  // ---------------------------------------------------------------- 入站

  async onAdapterMessage (accountId, msg) {
    const account = this.accounts.get(accountId)
    if (!account) return
    const key = `${accountId}\u0000${msg.chatId}`
    try {
      await this.queue.run(key, () => this.handleInbound(account, msg))
    } catch (error) {
      this.log(`[engine] 处理入站失败 ${accountId}/${msg.chatId}: ${error instanceof Error ? error.message : String(error)}`)
      await this.reply(accountId, msg.chatId, M.notices.genericError).catch(() => {})
    }
  }

  async handleInbound (account, msg) {
    if (this.disposed) return
    if (!account.receiveEnabled) return
    const adapter = this.adapters.get(account.id)
    if (!adapter) return

    // 1) 去重：先写后处理。messageId 在部分平台是「每聊天唯一」，必须带上 chatId；
    //    按钮回调会复用同一条 bot 消息 id，因此 actionToken 参与去重键。
    const seenKey = msg.actionToken
      ? `${account.id}:${msg.chatId}:cb:${msg.actionToken}`
      : msg.messageId
        ? `${account.id}:${msg.chatId}:${msg.messageId}`
        : (msg.context?.updateId ? `${account.id}:update:${msg.context.updateId}` : '')
    if (seenKey && this.seen.add(seenKey)) return

    // 2) 群聊准入：未 @ / 禁用群聊 / 「仅已批准用户」不通过 → 静默忽略
    const kind = msg.kind === 'group' ? 'group' : 'dm'
    const allowedIds = this.accounts.listAllowed(account.id)
    const groupUserAllowed = Boolean(msg.userId && allowedIds.includes(msg.userId))
    if (decideAccess({ kind, addressed: msg.addressed, groupAccess: account.groupAccess, userAllowed: groupUserAllowed }).action === 'ignore') return

    // 3) 私聊准入
    if (kind === 'dm') {
      const access = decidePrivateAccess({
        userId: msg.userId,
        privateAccess: account.privateAccess,
        allowed: this.accounts.listAllowed(account.id),
        channelAuthorizes: typeof adapter.authorizes === 'function' ? (userId) => adapter.authorizes(userId) : undefined,
      })
      if (access !== 'allow') {
        const first = this.accounts.addPending(account.id, msg.userId || '', msg.username)
        if (first) {
          this.log(`[access] ${account.id} 新增待批准用户 ${msg.userId || '(no id)'}`)
          await this.reply(account.id, msg.chatId, M.notices.notAuthorized(true)).catch(() => {})
        }
        return
      }
    }

    const record = this.router.find(account.id, kind, msg.chatId)
    const sessionId = record?.sessionId

    // 4) 按钮回调：token → 审批/提问/命令
    if (msg.actionToken) {
      await this.handleChoice({ account, kind, msg, sessionId })
      return
    }

    // 5) 交互答复（文字）
    if (sessionId && (this.approvals.has(sessionId) || this.questions.has(sessionId))) {
      const handled = await this.answerInteraction({ account, kind, msg, sessionId })
      if (handled) return
    }

    // 6) 菜单序号降级：记录里最后一次选项列表，回数字即回填对应命令
    let commandText = msg.text
    const menuKey = record?.sessionId || this.menuKey(account.id, kind, msg.chatId)
    const menuIndex = parseMenuIndex(msg.text)
    if (menuIndex !== undefined) {
      const menu = this.choices.menu(menuKey)
      const choice = menu?.choices?.[menuIndex]
      if (choice?.value) commandText = choice.value
    }

    // 7) 命令
    const command = parseCommand(commandText)
    if (command) {
      if (!this.commands.canRun(account, kind)) {
        await this.reply(account.id, msg.chatId, M.notices.commandDisabled)
        return
      }
      const binding = record ? { ...record, handle: { agent: this.ctx?.agents?.get?.(sessionId) } } : undefined
      const builtin = await this.commands.execute({ command, account, kind, chatId: msg.chatId, userId: msg.userId, binding })
      if (builtin !== undefined) {
        await this.sendCommandResult({ account, kind, chatId: msg.chatId, sessionId, result: builtin })
        return
      }
      const passed = await this.commands.passthrough(msg.text, binding).catch((error) => {
        this.log(`[engine] 宿主命令失败：${error instanceof Error ? error.message : String(error)}`)
        return M.notices.genericError
      })
      if (passed !== undefined) {
        await this.reply(account.id, msg.chatId, passed)
        return
      }
      await this.reply(account.id, msg.chatId, M.notices.unknownCommand(command.name))
      return
    }

    // 8) 限流：命令/交互旁路不占用每分钟额度；任务类消息才限
    const minute = this.limiter.allowMessage(account.id, msg.chatId)
    if (!minute.ok) {
      if (minute.notify) await this.reply(account.id, msg.chatId, M.notices.rateLimited).catch(() => {})
      return
    }

    // 9) 图片/文件：绕开合并窗口，走 Chat 的 prompt 媒体准入
    if (hasMedia(msg)) {
      await this.injectMedia({ account, kind, msg })
      return
    }

    // 10) 其它媒体：只提示，不静默丢
    if (msg.media?.length) {
      await this.reply(account.id, msg.chatId, M.notices.mediaUnsupported)
      return
    }

    // 11) 合并窗口
    const text = String(msg.text || '').trim()
    if (!text) return
    this.merge.ingest(`${account.id}\u0000${kind}\u0000${msg.chatId}`, {
      text,
      userId: msg.userId || '',
      messageId: msg.messageId || '',
      username: msg.username || '',
    })
  }

  /** 按钮回调：一次性 token → 审批/提问答复，或回填命令。 */
  async handleChoice ({ account, kind, msg, sessionId }) {
    const entry = this.choices.resolve(msg.actionToken)
    if (!entry) {
      await this.reply(account.id, msg.chatId, M.notices.staleChoice)
      return
    }
    const adapter = this.adapters.get(account.id)
    if (!adapter) return
    if (entry.kind === 'approval') {
      const text = entry.verdict === 'approved' ? '批准' : '拒绝'
      const result = this.approvals.answer({ sessionId: entry.sessionId, userId: msg.userId, text })
      if (result === 'wrong-user') await this.reply(account.id, msg.chatId, M.notices.wrongUserInteraction)
      else if (result === 'not-ready') await this.reply(account.id, msg.chatId, M.notices.interactionNotReady)
      else if (result === 'not-pending') await this.reply(account.id, msg.chatId, M.notices.staleChoice)
      return
    }
    if (entry.kind === 'question') {
      const result = this.questions.answer({ sessionId: entry.sessionId, userId: msg.userId, text: entry.answer })
      await this.afterQuestionAnswer({ account, kind, msg, sessionId, result })
      return
    }
    if (entry.kind === 'command' && entry.value) {
      const command = parseCommand(entry.value)
      if (!command) return
      const binding = sessionId ? { ...this.router.store.getBySessionId(sessionId), handle: { agent: this.ctx?.agents?.get?.(sessionId) } } : undefined
      const builtin = await this.commands.execute({ command, account, kind, chatId: msg.chatId, userId: msg.userId, binding })
      if (builtin !== undefined) {
        await this.sendCommandResult({ account, kind, chatId: msg.chatId, sessionId, result: builtin })
        return
      }
      await this.reply(account.id, msg.chatId, M.notices.unknownCommand(command.name))
    }
  }

  /** 处理审批/提问的文字答复；返回 true 表示这条消息已被消费。 */
  async answerInteraction ({ account, kind, msg, sessionId }) {
    const adapter = this.adapters.get(account.id)
    if (!adapter) return false
    if (!canAnswerInteraction({ kind, actorUserId: this.router.store.getBySessionId(sessionId)?.ownerUserId, messageUserId: msg.userId })) {
      await this.reply(account.id, msg.chatId, M.notices.wrongUserInteraction)
      return true
    }
    const text = String(msg.text || '').trim()
    if (this.approvals.has(sessionId)) {
      const result = this.approvals.answer({ sessionId, userId: msg.userId, text })
      if (result === 'not-ready') await this.reply(account.id, msg.chatId, M.notices.interactionNotReady)
      else if (result === 'invalid') await this.reply(account.id, msg.chatId, M.notices.approvalInvalid)
      else if (result === 'wrong-user') await this.reply(account.id, msg.chatId, M.notices.wrongUserInteraction)
      return true
    }
    if (this.questions.has(sessionId)) {
      const result = this.questions.answer({ sessionId, userId: msg.userId, text })
      await this.afterQuestionAnswer({ account, kind, msg, sessionId, result })
      return true
    }
    return false
  }

  async afterQuestionAnswer ({ account, kind, msg, sessionId, result }) {
    if (result.status === 'answered') {
      await this.sendQuestion({ account, chatId: msg.chatId, sessionId, question: result.question, index: result.index, total: result.total }).catch(async () => {
        await this.reply(account.id, msg.chatId, M.notices.questionInvalid).catch(() => {})
      })
    } else if (result.status === 'not-ready') {
      await this.reply(account.id, msg.chatId, M.notices.interactionNotReady)
    } else if (result.status === 'invalid') {
      await this.reply(account.id, msg.chatId, M.notices.questionInvalid)
    } else if (result.status === 'wrong-user') {
      await this.reply(account.id, msg.chatId, M.notices.wrongUserInteraction)
    }
  }

  /** 发一道题（有选项且渠道支持按钮时发按钮）。 */
  async sendQuestion ({ account, chatId, sessionId, question, index = 0, total = 1 }) {
    if (!question) return false
    const prompt = M.questionPrompt({
      index: (index || 0) + 1,
      total: total || 1,
      question: question.question,
      detail: question.detail,
      options: question.options,
      multiSelect: question.multiSelect,
    })
    const options = Array.isArray(question.options) ? question.options.slice(0, 10) : []
    if (options.length && sessionId) {
      const buttons = options.map((option) => ({
        label: String(option.label || '').slice(0, 30),
        value: String(option.label || ''),
      }))
      return await this.sendInteraction({ accountId: account.id, chatId, sessionId, text: prompt, buttons, kind: 'question' })
    }
    return await this.reply(account.id, chatId, prompt)
  }

  /** 发一条带按钮的交互消息（审批/提问/命令菜单）；失败降级纯文本。 */
  async sendInteraction ({ accountId, chatId, sessionId, text, buttons, kind }) {
    const adapter = this.adapters.get(accountId)
    if (!adapter) return false
    const writings = buttons?.length && typeof adapter.sendChoices === 'function'
    if (writings) {
      const choices = buttons.map((button) => ({
        label: button.label,
        token: this.choices.create({ kind, sessionId, chatId, accountId, answer: button.value, verdict: button.value }),
      }))
      try {
        await adapter.sendChoices(chatId, text, choices)
        return true
      } catch (error) {
        this.log(`[engine] 按钮发送失败，降级文字: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return await this.reply(accountId, chatId, text)
  }

  /** 菜单降级用的键：有会话用 sessionId，没有会话时用聊天键（/menu 可在无会话时用）。 */
  menuKey (accountId, kind, chatId) {
    return `chat:${accountId}:${kind}:${chatId}`
  }

  /** 命令结果：字符串直接回；{text,choices} 有按钮能力就发按钮，否则编号 + 记住菜单。 */
  async sendCommandResult ({ account, kind, chatId, sessionId, result }) {
    if (typeof result === 'string') {
      await this.reply(account.id, chatId, result)
      return
    }
    if (!result || typeof result.text !== 'string') return
    const choices = Array.isArray(result.choices) ? result.choices.filter((item) => item?.label && item?.value).slice(0, 10) : []
    if (!choices.length) {
      await this.reply(account.id, chatId, result.text)
      return
    }
    this.choices.setMenu(sessionId || this.menuKey(account.id, kind, chatId), choices)
    const adapter = this.adapters.get(account.id)
    if (adapter && typeof adapter.sendChoices === 'function') {
      const buttons = choices.map((choice) => ({
        label: String(choice.label).slice(0, 30),
        token: this.choices.create({ kind: 'command', sessionId, chatId, accountId: account.id, value: choice.value }),
      }))
      try {
        await adapter.sendChoices(chatId, result.text, buttons)
        return
      } catch (error) {
        this.log(`[engine] 命令按钮发送失败，降级文字: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await this.reply(account.id, chatId, M.choicePrompt({ text: result.text, choices: choices.map((choice) => choice.label) }))
  }

  /** 空闲超时（分钟>0）后，下次来消息先解绑旧会话、新开一条（旧会话仍保留可 /sessions 接回）。 */
  rotateIdleSession (account, kind, chatId) {
    const minutes = Math.max(0, Number(account && account.sessionIdleMinutes) || 0)
    if (!(minutes > 0)) return false
    const record = this.router.find(account.id, kind, chatId)
    if (!record) return false
    const last = Date.parse(record.updatedAt || '')
    if (!Number.isFinite(last)) return false
    if (Date.now() - last < minutes * 60_000) return false
    this.router.store.removeBySessionId(record.sessionId)
    this.log(`[engine] 空闲 ${minutes} 分钟，为 ${account.id}/${kind} 开新会话（旧会话 ${record.sessionId} 保留）`)
    return true
  }

  /** 合并窗口 flush：建/取会话并注入。 */
  async injectMerged (key, items) {
    if (this.disposed || !items?.length) return
    const [accountId, kind, chatId] = key.split('\u0000')
    const account = this.accounts.get(accountId)
    const adapter = this.adapters.get(accountId)
    if (!account || !adapter || !account.receiveEnabled) return
    // 群聊带发送者身份（有 username 的渠道）：多人的消息进同一个会话时模型能分清谁说了什么
    const labelOf = (item) => {
      const name = String(item.username || '').replace(/[\r\n\[\]【】]+/g, ' ').trim().slice(0, 40)
      return kind === 'group' && name ? `[${name}] ` : ''
    }
    const text = items.map((item) => `${labelOf(item)}${item.text}`).join('\n')
    const last = items[items.length - 1]
    const title = items[0].text.replace(/\s+/g, ' ').trim().slice(0, 40)
    const quota = this.limiter.takeInject(accountId)
    if (!quota.ok) {
      await this.reply(accountId, chatId, M.notices.dailyQuota(quota.limit)).catch(() => {})
      return
    }
    try {
      const bound = this.router.find(accountId, kind, chatId)
      if (bound && this.isArchivedSession(bound.sessionId)) {
        this.log(`[engine] 会话 ${bound.sessionId} 已归档/被回退替代，未提交消息`)
        await this.reply(accountId, chatId, M.notices.sessionArchived).catch(() => {})
        return
      }
      this.rotateIdleSession(account, kind, chatId)
      const binding = await this.router.getOrCreate({ accountId, kind, chatId, title, ownerUserId: last.userId })
      this.router.store.update(`${accountId}:${kind}:${chatId}`, last.userId ? { ownerUserId: last.userId } : {})
      this.markBusy({ accountId, chatId, sessionId: binding.sessionId, messageId: last.messageId })
      const requestId = randomUUID()
      this.router.followup(binding, { requestId, text }, account.sendMode === 'steer' ? 'steer' : 'queue')
      this.log(`[engine] 已注入 ${binding.sessionId}（${text.length} 字）`)
    } catch (error) {
      this.log(`[engine] 注入失败 ${accountId}/${chatId}: ${error instanceof Error ? error.message : String(error)}`)
      await this.reply(accountId, chatId, M.notices.genericError).catch(() => {})
    }
  }

  /** 图片/文件消息：直接走 sessionController.prompt（与 Web Chat 同一媒体准入）。 */
  async injectMedia ({ account, kind, msg }) {
    const controller = this.getService('sessionController')
    if (typeof controller?.prompt !== 'function') {
      await this.reply(account.id, msg.chatId, M.notices.mediaUnsupported)
      return
    }
    const quota = this.limiter.takeInject(account.id)
    if (!quota.ok) {
      await this.reply(account.id, msg.chatId, M.notices.dailyQuota(quota.limit)).catch(() => {})
      return
    }
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), PROMPT_TIMEOUT_MS)
    try {
      const title = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '附件'
      const bound = this.router.find(account.id, kind, msg.chatId)
      if (bound && this.isArchivedSession(bound.sessionId)) {
        this.log(`[engine] 会话 ${bound.sessionId} 已归档/被回退替代，未提交媒体`)
        await this.reply(account.id, msg.chatId, M.notices.sessionArchived).catch(() => {})
        return
      }
      this.rotateIdleSession(account, kind, msg.chatId)
      const binding = await this.router.getOrCreate({ accountId: account.id, kind, chatId: msg.chatId, title, ownerUserId: msg.userId })
      this.router.store.update(`${account.id}:${kind}:${msg.chatId}`, msg.userId ? { ownerUserId: msg.userId } : {})
      const content = await buildPromptContent({
        text: msg.text,
        media: msg.media,
        uploadService: this.getService('fileUploads'),
        sessionId: binding.sessionId,
        signal: abort.signal,
      })
      this.markBusy({ accountId: account.id, chatId: msg.chatId, sessionId: binding.sessionId, messageId: msg.messageId })
      await controller.prompt({
        requestId: randomUUID(),
        sessionId: binding.sessionId,
        mode: account.sendMode === 'steer' ? 'steer' : 'queue',
        content,
      }, abort.signal)
      const images = content.filter((part) => part.type === 'image').length
      const files = content.filter((part) => part.type === 'file').length
      this.log(`[engine] 已注入媒体 ${binding.sessionId}（图片 ${images}，文件 ${files}）`)
    } catch (error) {
      this.log(`[engine] 媒体注入失败 ${account.id}/${msg.chatId}: ${error instanceof Error ? error.message : String(error)}`)
      await this.reply(account.id, msg.chatId, mediaFailureText(error)).catch(() => {})
    } finally {
      clearTimeout(timer)
    }
  }

  /** 导出当前会话 ZIP 并发回聊天（复用宿主已授权的 /api/session.export 路由）。 */
  async exportSession ({ account, kind, chatId, record }) {
    if (!record?.sessionId) return M.notices.needSession
    const adapter = this.adapters.get(account.id)
    if (!adapter || typeof adapter.sendFile !== 'function') return M.notices.fileUnsupported
    const connection = this.getService('connection')
    const handler = typeof connection?.createSharedFetchHandler === 'function' ? connection.createSharedFetchHandler('/api') : undefined
    if (!handler?.fetch) return M.notices.exportFallback
    try {
      const url = new URL('http://dsh.invalid/api/session.export')
      url.searchParams.set('sessionId', record.sessionId)
      url.searchParams.set('includeDescendants', 'false')
      const response = await handler.fetch(new Request(url, { signal: AbortSignal.timeout(120_000) }))
      const contentType = response.headers.get('content-type')?.toLowerCase() || ''
      if (!response.ok || !contentType.startsWith('application/zip') || !response.body) return M.notices.exportFallback
      const reader = response.body.getReader()
      const chunks = []
      let size = 0
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > 32 * 1024 * 1024) {
          void reader.cancel().catch(() => {})
          return M.notices.exportTooLarge
        }
        chunks.push(part.value)
      }
      if (!size) return M.notices.exportFallback
      const name = `session-${record.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100)}.zip`
      await adapter.sendFile(chatId, { name, data: Buffer.concat(chunks, size) }, AbortSignal.timeout(120_000))
      return M.notices.exportDone
    } catch (error) {
      this.log(`[engine] 导出失败 ${record.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return M.notices.exportFallback
    }
  }

  // ---------------------------------------------------------------- 状态反馈

  markBusy ({ accountId, chatId, sessionId, messageId }) {
    if (!sessionId) return
    this.anchors.set(sessionId, { accountId, chatId, messageId })
    const adapter = this.adapters.get(accountId)
    if (!adapter) return
    if (typeof adapter.sendAction === 'function') {
      Promise.resolve(adapter.sendAction(chatId, 'typing')).catch(() => {})
    }
    if (messageId && typeof adapter.addStatusReaction === 'function') {
      Promise.resolve(adapter.addStatusReaction({ chatId, messageId }, 'processing')).catch(() => {})
    }
  }

  markSettled (sessionId, state) {
    const anchor = this.anchors.get(sessionId)
    if (!anchor) return
    this.anchors.delete(sessionId)
    const adapter = this.adapters.get(anchor.accountId)
    if (!adapter || !anchor.messageId || typeof adapter.addStatusReaction !== 'function') return
    Promise.resolve(adapter.addStatusReaction({ chatId: anchor.chatId, messageId: anchor.messageId }, state)).catch(() => {})
  }

  // ---------------------------------------------------------------- 出站事件

  async onSessionEvent (session, event) {
    if (this.disposed || !event || typeof event !== 'object') return
    const sessionId = session?.id || event?.data?.sessionId
    if (!sessionId) return
    const buffer = this.eventBuffers.get(sessionId) || []
    buffer.push(event)
    if (buffer.length > 800) buffer.splice(0, buffer.length - 800)
    this.eventBuffers.set(sessionId, buffer)
    if (event.type === 'session/title') {
      const title = event.data?.title
      if (typeof title === 'string' && title.trim()) {
        this.router.syncTitle(sessionId, title.trim())
        void this.syncTopicTitle(sessionId, title.trim())
      }
      return
    }
    if (event.type === 'turn/end') {
      const reason = event.data?.reason?.kind
      if (reason === 'error') {
        this.markSettled(sessionId, 'error')
        await this.deliverToSession(sessionId, '任务执行失败，请到网页查看会话详情。', { kind: 'error' })
      } else if (reason === 'max-tokens') {
        this.markSettled(sessionId, 'success')
        await this.deliverToSession(sessionId, M.notices.maxTokens)
      } else {
        this.markSettled(sessionId, 'success')
      }
      return
    }
    if (event.type !== 'assistant/message') return
    const record = this.router.store.getBySessionId(sessionId)
    if (!record || record.muted || record.detached) return
    if (event.data?.surfaceOp && event.data.surfaceOp !== 'append') return
    const message = event.data?.message
    if (message?.role !== 'assistant') return
    const account = this.accounts.get(record.accountId)
    // 只发送最终回复：带工具调用的消息若只是过渡叙述（「正在检查…」）则抑制正文，保留最终答复
    const text = assistantText(message?.content, Boolean(account && account.skipInterimText))
    if (text) await this.deliverToSession(sessionId, text)
    await this.deliverReplyFiles(sessionId, session, event)
  }

  /** 本回合内写入/明确 present 的文件回传（在正文之后）。 */
  async deliverReplyFiles (sessionId, session, closing) {
    const record = this.router.store.getBySessionId(sessionId)
    if (!record) return
    const adapter = this.adapters.get(record.accountId)
    if (!adapter || typeof adapter.sendFile !== 'function') return
    const events = Array.isArray(session?.events) && session.events.length ? session.events : (this.eventBuffers.get(sessionId) || [])
    try {
      await this.fileDelivery.deliver({
        session: { ...(session || {}), id: sessionId, events },
        closing,
        adapter,
        chatId: record.chatId,
      })
    } catch (error) {
      this.log(`[files] 回传异常 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async deliverToSession (sessionId, text, options = {}) {
    const record = this.router.store.getBySessionId(sessionId)
    if (!record) return false
    const adapter = this.adapters.get(record.accountId)
    if (!adapter) return false
    if (options.kind === 'error' && record.muted) return false
    const requestId = randomUUID()
    const account = this.accounts.get(record.accountId)
    // 分段回复：按独占一行的 `<<<MSG>>>` 切成多条短消息逐条发（间隔随机）
    const segments = account && account.segmentReply ? splitSegments(String(text || ''), DEFAULT_SEGMENT_MARKER) : [String(text || '')]
    const minMs = Math.max(0, Number(account && account.segmentDelayMinSecs) || 0) * 1000
    const maxMs = Math.max(minMs, (Number(account && account.segmentDelayMaxSecs) || 0) * 1000)
    try {
      let last = { outcome: 'sent', sentParts: 0 }
      for (let i = 0; i < segments.length; i++) {
        if (i > 0) {
          const wait = randomSegmentDelay(minMs, maxMs)
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
          if (this.disposed) return false
        }
        const segRequestId = i === 0 ? requestId : `${requestId}-seg${i}`
        const result = await this.deliverer.deliver({
          adapter,
          chatId: record.chatId,
          text: segments[i],
          requestId: segRequestId,
          accountId: record.accountId,
          sessionId,
        })
        last = result
        if (result.outcome !== 'sent') break
      }
      if (last.outcome !== 'sent') {
        this.markSettled(sessionId, 'error')
        this.log(`[engine] 投递 ${sessionId} 结果 ${last.outcome}（${last.sentParts} 片已发）`)
      }
      return last.outcome === 'sent'
    } catch (error) {
      if (error instanceof DeliveryUnavailable) {
        this.journal.finish(requestId, 'blocked')
        return false
      }
      this.log(`[engine] 投递异常 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** 简单通知：分片直发，不写 journal（用于提示类短文本）。 */
  async reply (accountId, chatId, text) {
    const adapter = this.adapters.get(accountId)
    if (!adapter) return false
    const parts = splitText(String(text || ''), adapter.maxMessageLength)
    for (const part of parts) {
      try {
        await adapter.send(chatId, part)
      } catch (error) {
        this.log(`[engine] 通知发送失败 ${accountId}: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    }
    return true
  }

  // ---------------------------------------------------------------- 交互接管

  getService (name) {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get(name) : undefined } catch { return undefined }
  }

  /** 会话标题变化 → 有话题的渠道（目前 Telegram 论坛话题）同步改名。 */
  async syncTopicTitle (sessionId, title) {
    try {
      const record = this.router.store.getBySessionId(sessionId)
      if (!record || !title) return
      const adapter = this.adapters.get(record.accountId)
      if (!adapter || typeof adapter.setTopicTitle !== 'function') return
      await adapter.setTopicTitle(record.chatId, title)
    } catch (error) {
      this.log(`[engine] 同步话题标题失败 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 宿主归档集合（含被「回退」替代的源会话）：workspaceRegistry.archivedSessionIds。 */
  isArchivedSession (sessionId) {
    try {
      const registry = this.getService('workspaceRegistry')
      const ids = registry && registry.archivedSessionIds
      return Array.isArray(ids) && ids.some((id) => String(id) === sessionId)
    } catch {
      return false
    }
  }

  enqueueInteraction (request, task) {
    const sessionId = sessionIdOfAgent(request?.agent)
    if (!sessionId) return task()
    return this.interactions.run(sessionId, task)
  }

  /** 宿主 approval/request：仅当该会话已绑定 IM 时接管；有按钮渠道发按钮。 */
  async onApproval (request, next) {
    const sessionId = sessionIdOfAgent(request?.agent)
    if (!sessionId) return next()
    const record = this.router.store.getBySessionId(sessionId)
    const adapter = record ? this.adapters.get(record.accountId) : undefined
    if (!record || !adapter) return next()
    const prompt = M.approvalPrompt({ toolName: request.toolName, reason: request.reason })
    const { token, wait } = this.approvals.begin({
      sessionId,
      accountId: record.accountId,
      chatId: record.chatId,
      actorUserId: record.ownerUserId,
      promptText: prompt,
    })
    const sent = await this.sendInteraction({
      accountId: record.accountId,
      chatId: record.chatId,
      sessionId,
      text: prompt,
      kind: 'approval',
      buttons: [
        { label: '批准', value: 'approved' },
        { label: '拒绝', value: 'rejected' },
      ],
    })
    if (!sent) {
      this.approvals.cancel(sessionId)
      this.log('[approval] 提示发送失败，交回网页处理')
      return next()
    }
    this.approvals.activate(sessionId, token)
    return await wait
  }

  /** 宿主 user-questions/request：逐题串行，题面发到 IM（有选项则发按钮）。 */
  async onQuestions (request, next) {
    const sessionId = sessionIdOfAgent(request?.agent)
    const record = sessionId ? this.router.store.getBySessionId(sessionId) : undefined
    const adapter = record ? this.adapters.get(record.accountId) : undefined
    if (!record || !adapter || !request?.questions?.length) return next()
    const { token, wait } = this.questions.begin({
      sessionId,
      accountId: record.accountId,
      chatId: record.chatId,
      actorUserId: record.ownerUserId,
      questions: request.questions,
    })
    this.lastQuestionSession = sessionId
    const sent = await this.sendQuestion({
      account: { id: record.accountId },
      chatId: record.chatId,
      sessionId,
      question: request.questions[0],
      index: 0,
      total: request.questions.length,
    }).catch(() => false)
    if (!sent) {
      this.questions.cancel(sessionId)
      this.log('[question] 题面发送失败，交回网页处理')
      return next()
    }
    // 带倒计时的提问（限时确认等）：送达 IM 后暂缓宿主超时，给用户时间回复
    try {
      const timeoutId = request?.timeout?.id
      const service = this.getService('userQuestions')
      if (timeoutId && request.agent && typeof service?.holdTimeout === 'function') {
        const held = service.holdTimeout(request.agent, timeoutId)
        if (held === false) this.log(`[question] holdTimeout 返回 false（${timeoutId}）`)
      }
    } catch (error) {
      this.log(`[question] holdTimeout 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    // 宿主超时/取消：原聊天里给一句明确提示，不让用户对着已失效的问题继续答
    let onAbort = null
    if (request?.signal && typeof request.signal.addEventListener === 'function') {
      onAbort = () => {
        try { this.questions.cancel(sessionId) } catch {}
        const text = request.timeout?.id ? M.notices.questionTimedOut : M.notices.questionCancelled
        void this.reply(record.accountId, record.chatId, text).catch(() => {})
      }
      try { request.signal.addEventListener('abort', onAbort, { once: true }) } catch {}
    }
    this.questions.activate(sessionId, token)
    try {
      return await wait
    } finally {
      if (onAbort) { try { request.signal.removeEventListener('abort', onAbort) } catch {} }
    }
  }

  // ---------------------------------------------------------------- 会话清理

  onSessionDisposed (session) {
    const sessionId = session?.id
    if (!sessionId) return
    this.approvals.cancel(sessionId)
    this.questions.cancel(sessionId)
    this.choices.clearSession(sessionId)
    this.anchors.delete(sessionId)
  }

  onSessionRemoved (sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    this.approvals.cancel(sessionId)
    this.questions.cancel(sessionId)
    this.choices.clearSession(sessionId)
    this.anchors.delete(sessionId)
    this.router.store.removeBySessionId(sessionId)
  }

  // ---------------------------------------------------------------- 给管理面用的视图

  sessionsView () {
    return this.router.store.list()
      .map((record) => ({
        sessionId: record.sessionId,
        accountId: record.accountId,
        kind: record.kind,
        chatId: record.chatId,
        title: record.title,
        updatedAt: record.updatedAt,
        muted: Boolean(record.muted),
        detached: Boolean(record.detached),
      }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  }
}

function sessionIdOfAgent (agent) {
  return agent?.session?.id || agent?.id || ''
}
