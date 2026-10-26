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
import { hasImageMedia, mediaPromptContent, mediaFailureText } from './media.js'
import * as M from './messages.js'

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
    this.commands = new ChatCommands({ ctx, router, journal, log: this.log })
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

    // 2) 群聊未 @ → 忽略
    const kind = msg.kind === 'group' ? 'group' : 'dm'
    if (decideAccess({ kind, addressed: msg.addressed }).action === 'ignore') return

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

    // 8) 图片：绕开合并窗口，走 Chat 的 prompt 图片准入
    if (hasImageMedia(msg)) {
      await this.injectMedia({ account, kind, msg })
      return
    }

    // 9) 其它媒体：M0/M1 只提示，不静默丢
    if (msg.media?.length) {
      await this.reply(account.id, msg.chatId, M.notices.mediaUnsupported)
      return
    }

    // 10) 合并窗口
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

  /** 合并窗口 flush：建/取会话并注入。 */
  async injectMerged (key, items) {
    if (this.disposed || !items?.length) return
    const [accountId, kind, chatId] = key.split('\u0000')
    const account = this.accounts.get(accountId)
    const adapter = this.adapters.get(accountId)
    if (!account || !adapter || !account.receiveEnabled) return
    const text = items.map((item) => item.text).join('\n')
    const last = items[items.length - 1]
    const title = items[0].text.replace(/\s+/g, ' ').trim().slice(0, 40)
    try {
      const binding = await this.router.getOrCreate({ accountId, kind, chatId, title, ownerUserId: last.userId })
      if (last.userId) this.router.store.update(`${accountId}:${kind}:${chatId}`, { ownerUserId: last.userId })
      this.markBusy({ accountId, chatId, sessionId: binding.sessionId, messageId: last.messageId })
      const requestId = randomUUID()
      this.router.followup(binding, { requestId, text }, account.sendMode === 'steer' ? 'steer' : 'queue')
      this.log(`[engine] 已注入 ${binding.sessionId}（${text.length} 字）`)
    } catch (error) {
      this.log(`[engine] 注入失败 ${accountId}/${chatId}: ${error instanceof Error ? error.message : String(error)}`)
      await this.reply(accountId, chatId, M.notices.genericError).catch(() => {})
    }
  }

  /** 图片消息：直接走 sessionController.prompt（与 Web Chat 同一图片准入）。 */
  async injectMedia ({ account, kind, msg }) {
    const controller = this.getService('sessionController')
    if (typeof controller?.prompt !== 'function') {
      await this.reply(account.id, msg.chatId, '当前 Host 不支持图片输入，请升级 DSH 后重试。')
      return
    }
    let content
    try {
      content = mediaPromptContent({ text: msg.text, media: msg.media })
    } catch (error) {
      await this.reply(account.id, msg.chatId, mediaFailureText(error))
      return
    }
    try {
      const title = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '图片'
      const binding = await this.router.getOrCreate({ accountId: account.id, kind, chatId: msg.chatId, title, ownerUserId: msg.userId })
      if (msg.userId) this.router.store.update(`${account.id}:${kind}:${msg.chatId}`, { ownerUserId: msg.userId })
      this.markBusy({ accountId: account.id, chatId: msg.chatId, sessionId: binding.sessionId, messageId: msg.messageId })
      const controllerAbort = new AbortController()
      const timer = setTimeout(() => controllerAbort.abort(), PROMPT_TIMEOUT_MS)
      try {
        await controller.prompt({
          requestId: randomUUID(),
          sessionId: binding.sessionId,
          mode: account.sendMode === 'steer' ? 'steer' : 'queue',
          content,
        }, controllerAbort.signal)
      } finally {
        clearTimeout(timer)
      }
      this.log(`[engine] 已注入图片 ${binding.sessionId}（${content.filter((part) => part.type === 'image').length} 张）`)
    } catch (error) {
      this.log(`[engine] 图片注入失败 ${account.id}/${msg.chatId}: ${error instanceof Error ? error.message : String(error)}`)
      await this.reply(account.id, msg.chatId, mediaFailureText(error)).catch(() => {})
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
    if (event.type === 'session/title') {
      const title = event.data?.title
      if (typeof title === 'string' && title.trim()) this.router.syncTitle(sessionId, title.trim())
      return
    }
    if (event.type === 'turn/end') {
      if (event.data?.reason?.kind === 'error') {
        this.markSettled(sessionId, 'error')
        await this.deliverToSession(sessionId, '任务执行失败，请到网页查看会话详情。', { kind: 'error' })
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
    const text = extractText(message?.content)
    if (!text) return
    await this.deliverToSession(sessionId, text)
  }

  async deliverToSession (sessionId, text, options = {}) {
    const record = this.router.store.getBySessionId(sessionId)
    if (!record) return false
    const adapter = this.adapters.get(record.accountId)
    if (!adapter) return false
    if (options.kind === 'error' && record.muted) return false
    const requestId = randomUUID()
    try {
      const result = await this.deliverer.deliver({
        adapter,
        chatId: record.chatId,
        text,
        requestId,
        accountId: record.accountId,
        sessionId,
      })
      if (result.outcome !== 'sent') {
        this.markSettled(sessionId, 'error')
        this.log(`[engine] 投递 ${sessionId} 结果 ${result.outcome}（${result.sentParts} 片已发）`)
      }
      return result.outcome === 'sent'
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
    this.questions.activate(sessionId, token)
    return await wait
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

function extractText (content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()
}
