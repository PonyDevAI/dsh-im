// dsh-im · 引擎
//
// 入站：去重 → 准入 → 交互答复 → 命令 → 合并窗口 → 注入会话
// 出站：订阅宿主事件 → 提取 assistant 文本 → 分片投递（三态 + journal）
// 交互：approval/request、user-questions/request 两个 waterfall，只接管已绑定 IM 的会话
import { randomUUID } from 'node:crypto'
import { DeliveryUnavailable } from '../channels/contract.js'
import { decideAccess, decidePrivateAccess, canAnswerInteraction } from './access.js'
import { KeyedSerialQueue, MergeWindow } from './queue.js'
import { ChatCommands, parseCommand } from './commands.js'
import { ApprovalBroker } from './approvals.js'
import { QuestionBroker } from './questions.js'
import { splitText } from './delivery.js'
import * as M from './messages.js'

const RECOVERY_INTERVAL_MS = 30_000
const REPLY_DELIVERY_TIMEOUT_MS = 30_000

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
    this.queue = new KeyedSerialQueue()
    this.interactions = new KeyedSerialQueue()
    this.commands = new ChatCommands({ ctx, router, journal, log: this.log })
    this.merge = new MergeWindow({
      timeoutMs: (config?.mergeTimeoutSecs || 3) * 1000,
      onFlush: (key, items) => this.injectMerged(key, items),
      log: this.log,
    })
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

  /** 账号停用/改配置：取消进行中的交互、拦截补发、清合并缓冲。 */
  cancelAccount (accountId) {
    try { this.journal.block(accountId) } catch { /* 日志写入失败不影响停用 */ }
    for (const record of this.router.store.list()) {
      if (record.accountId !== accountId) continue
      this.approvals.cancel(record.sessionId)
      this.questions.cancel(record.sessionId)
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

    // 1) 去重：先写后处理。messageId 在部分平台是「每聊天唯一」，必须带上 chatId。
    const seenKey = msg.messageId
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

    // 4) 交互答复优先（审批/提问）
    if (sessionId && (this.approvals.has(sessionId) || this.questions.has(sessionId))) {
      const handled = await this.answerInteraction({ account, kind, msg, sessionId })
      if (handled) return
    }

    // 5) 命令
    const command = parseCommand(msg.text)
    if (command) {
      if (!this.commands.canRun(account, kind)) {
        await this.reply(account.id, msg.chatId, M.notices.commandDisabled)
        return
      }
      const binding = record ? { ...record, handle: { agent: this.ctx?.agents?.get?.(sessionId) } } : undefined
      const builtin = await this.commands.execute({ command, account, kind, chatId: msg.chatId, userId: msg.userId, binding })
      if (builtin !== undefined) {
        await this.reply(account.id, msg.chatId, builtin)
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

    // 6) 媒体（M0 只提示；不静默丢弃）
    if (msg.media?.length) {
      await this.reply(account.id, msg.chatId, M.notices.mediaUnsupported)
      return
    }

    // 7) 合并窗口
    const text = String(msg.text || '').trim()
    if (!text) return
    this.merge.ingest(`${account.id}\u0000${kind}\u0000${msg.chatId}`, {
      text,
      userId: msg.userId || '',
      messageId: msg.messageId || '',
      username: msg.username || '',
    })
  }

  /** 处理审批/提问答复；返回 true 表示这条消息已被消费。 */
  async answerInteraction ({ account, kind, msg, sessionId }) {
    const adapter = this.adapters.get(account.id)
    if (!adapter) return false
    if (!canAnswerInteraction({ kind, actorUserId: this.router.store.getBySessionId(sessionId)?.ownerUserId, messageUserId: msg.userId })) {
      await this.reply(account.id, msg.chatId, '只有发起这条任务的用户可以回答。')
      return true
    }
    const text = String(msg.text || '').trim()
    if (this.approvals.has(sessionId)) {
      const result = this.approvals.answer({ sessionId, userId: msg.userId, text })
      if (result === 'not-ready') await this.reply(account.id, msg.chatId, '提示还在发送，请稍等再回复。')
      else if (result === 'invalid') await this.reply(account.id, msg.chatId, '没看懂：回复「批准」放行一次，或「拒绝」取消。')
      else if (result === 'wrong-user') await this.reply(account.id, msg.chatId, '只有发起这条任务的用户可以批准。')
      return true
    }
    if (this.questions.has(sessionId)) {
      const result = this.questions.answer({ sessionId, userId: msg.userId, text })
      if (result.status === 'answered') {
        await this.reply(account.id, msg.chatId, M.questionPrompt({
          index: (result.index || 0) + 1,
          total: result.total || 1,
          question: result.question?.question || '',
          detail: result.question?.detail,
          options: result.question?.options,
          multiSelect: result.question?.multiSelect,
        }))
      } else if (result.status === 'not-ready') {
        await this.reply(account.id, msg.chatId, '问题还在发送，请稍等再回复。')
      } else if (result.status === 'invalid') {
        await this.reply(account.id, msg.chatId, '没看懂，请按提示回复序号/选项文字，或直接回自定义答案。')
      } else if (result.status === 'wrong-user') {
        await this.reply(account.id, msg.chatId, '只有发起这条任务的用户可以回答。')
      }
      return true
    }
    return false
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
      const binding = await this.router.getOrCreate({
        accountId,
        kind,
        chatId,
        title,
        ownerUserId: last.userId,
      })
      // 记录任务发起者：群里只认他答复审批/提问
      if (last.userId) {
        this.router.store.update(`${accountId}:${kind}:${chatId}`, { ownerUserId: last.userId })
      }
      const requestId = randomUUID()
      this.router.followup(binding, { requestId, text }, account.sendMode === 'steer' ? 'steer' : 'queue')
      this.log(`[engine] 已注入 ${binding.sessionId}（${text.length} 字）`)
    } catch (error) {
      this.log(`[engine] 注入失败 ${accountId}/${chatId}: ${error instanceof Error ? error.message : String(error)}`)
      await this.reply(accountId, chatId, M.notices.genericError).catch(() => {})
    }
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
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      await this.deliverToSession(sessionId, '任务执行失败，请到网页查看会话详情。', { kind: 'error' })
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

  enqueueInteraction (request, task) {
    const sessionId = sessionIdOfAgent(request?.agent)
    if (!sessionId) return task()
    return this.interactions.run(sessionId, task)
  }

  /** 宿主 approval/request：仅当该会话已绑定 IM 时接管。 */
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
    try {
      const parts = splitText(prompt, adapter.maxMessageLength)
      for (const part of parts) await adapter.send(record.chatId, part)
    } catch (error) {
      this.approvals.cancel(sessionId)
      this.log(`[approval] 提示发送失败，交回网页处理：${error instanceof Error ? error.message : String(error)}`)
      return next()
    }
    this.approvals.activate(sessionId, token)
    return await wait
  }

  /** 宿主 user-questions/request：逐题串行，题面发到 IM。 */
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
    const first = request.questions[0]
    const prompt = M.questionPrompt({ index: 1, total: request.questions.length, question: first.question, detail: first.detail, options: first.options, multiSelect: first.multiSelect })
    try {
      const parts = splitText(prompt, adapter.maxMessageLength)
      for (const part of parts) await adapter.send(record.chatId, part)
    } catch (error) {
      this.questions.cancel(sessionId)
      this.log(`[question] 题面发送失败，交回网页处理：${error instanceof Error ? error.message : String(error)}`)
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
  }

  onSessionRemoved (sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    this.approvals.cancel(sessionId)
    this.questions.cancel(sessionId)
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
