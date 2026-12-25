// dsh-im · IM 斜杠命令
//
// 只认「整条消息以 / 开头且命令名在表内」；普通文本里出现 /new 不执行（防注入）。
// 未内置但宿主注册过的命令直接透传 ctx.commands.execute（与 im-connect 一致）。
// 命令结果可以是字符串，或 { text, choices }（choices 由引擎决定发按钮还是降级编号）。
import { canRunCommands } from './access.js'
import * as M from './messages.js'
import { workspaceDirectory } from './workspaces.js'

const ALIASES = {
  clear: 'new',
  current: 'status',
  sessionlist: 'sessions',
  workspacelist: 'workspaces',
  models: 'models',
  model: 'model',
  preset: 'presets',
  presetlist: 'presets',
}

const BUILTIN = new Set([
  'help', 'id', 'status', 'stop', 'new', 'sessions', 'session',
  'workspaces', 'workspace', 'models', 'model', 'reasoning',
  'menu', 'delivery', 'history', 'export', 'rename', 'fork', 'mute', 'unmute', 'unbind',
])

/** 解析 `/name rest`；不是命令返回 undefined。 */
export function parseCommand (text) {
  const match = /^\/([a-z][a-z0-9_-]*)([\s\S]*)$/i.exec(String(text || '').trim())
  if (!match) return undefined
  const name = ALIASES[match[1].toLowerCase()] || match[1].toLowerCase()
  return { name, input: match[2].trim() }
}

function messageOf (error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot***').slice(0, 300)
}

/** 可接续的普通会话：排除 subagent / side 附属会话（rewind 是替代原会话的普通顶层会话）。 */
function isSelectableSession (row) {
  return !row || !row.origin || row.origin === 'rewind'
}

export class ChatCommands {
  /**
   * @param {{ ctx: object, router: object, journal: object, log: (line: string) => void }} options
   */
  constructor ({ ctx, router, journal, log, hooks = {} }) {
    this.ctx = ctx
    this.router = router
    this.journal = journal
    this.log = log || (() => {})
    this.hooks = hooks
  }

  service (name) {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get(name) : undefined } catch { return undefined }
  }

  hostCommands (binding) {
    const commands = this.service('commands')
    const agent = binding?.handle?.agent || this.ctx?.agents?.get?.(binding?.sessionId)
    if (!commands?.list || !agent) return []
    try {
      return commands.list(agent).map((item) => item?.name).filter((name) => typeof name === 'string' && name)
    } catch {
      return []
    }
  }

  canRun (account, kind) {
    return canRunCommands({ commandPermissions: account?.commandPermissions, kind })
  }

  currentRecord (account, kind, chatId) {
    return this.router.find(account.id, kind, chatId)
  }

  /** 当前会话的模型选择：优先读宿主会话历史里的 model/selection，回退 catalog 默认。 */
  currentSelection (sessionId) {
    try {
      const agent = this.ctx?.agents?.get?.(sessionId)
      const events = agent?.session?.events
      if (Array.isArray(events)) {
        const found = [...events].reverse().find((event) => event?.type === 'model/selection')
        if (found?.data?.provider && found?.data?.model) return found.data
      }
    } catch { /* 读不到就走默认 */ }
    return undefined
  }

  async catalog () {
    const controller = this.service('sessionController')
    if (typeof controller?.modelCatalog !== 'function') return undefined
    try { return await controller.modelCatalog() } catch (error) {
      this.log(`[commands] 读模型目录失败: ${messageOf(error)}`)
      return undefined
    }
  }

  /** @returns {Promise<string|{text:string, choices?:Array<{label:string,value:string}>}|undefined>} */
  async execute ({ command, account, kind, chatId, userId, binding }) {
    const { name, input } = command
    const record = binding?.record || this.currentRecord(account, kind, chatId)
    const sessionId = record?.sessionId
    const running = Boolean(binding?.handle?.agent || (sessionId && this.ctx?.agents?.get?.(sessionId)))

    switch (name) {
      case 'help':
        return M.helpText({
          commands: [...BUILTIN],
          hostCommands: this.hostCommands(binding).filter((item) => !BUILTIN.has(item)),
          account,
        })
      case 'id':
        return M.idText({ accountId: account.id, kind, chatId, userId, sessionId })
      case 'status':
        return M.statusText({ record, account, running })
      case 'stop':
        return this.stop(record)
      case 'new': {
        const rotated = await this.router.rotate({ accountId: account.id, kind, chatId, title: '', ownerUserId: userId })
        return M.notices.newSession(rotated.sessionId)
      }
      case 'sessions':
        return this.sessions()
      case 'session':
        return this.sessionSwitch({ input, account, kind, chatId, userId, current: record })
      case 'workspaces':
        return this.workspaces()
      case 'workspace':
        return this.workspaceSwitch({ input, account, kind, chatId, userId })
      case 'models':
        return this.models()
      case 'model':
        return this.modelSwitch({ input, record })
      case 'reasoning':
        return this.reasoning({ input, record })
      case 'menu':
        return this.menu({ account, kind, chatId, record })
      case 'history':
        return this.history(record)
      case 'export':
        if (typeof this.hooks.exportSession !== 'function') return M.notices.fileUnsupported
        return await this.hooks.exportSession({ account, kind, chatId, record })
      case 'rename':
        return this.rename({ input, record })
      case 'fork':
        return this.fork({ record })
      case 'mute':
      case 'unmute':
        return this.setMuted({ name, record })
      case 'unbind':
        return this.unbind({ record })
      case 'delivery':
        return this.delivery(input)
      default:
        return undefined
    }
  }

  async stop (record) {
    if (!record) return M.notices.stopIdle
    const controller = this.service('sessionController')
    if (!controller?.cancel) return '当前 Host 不支持停止任务。'
    try {
      await controller.cancel({ sessionId: record.sessionId })
      return M.notices.stopRequested
    } catch (error) {
      if (error?.code === 'session/not-found') return M.notices.stopIdle
      throw error
    }
  }

  async sessions () {
    const controller = this.service('sessionController')
    if (typeof controller?.list !== 'function') return M.notices.serviceMissing('sessionController')
    let items = []
    try {
      const result = await controller.list({})
      items = (Array.isArray(result?.items) ? result.items : []).filter(isSelectableSession)
    } catch (error) {
      return M.notices.commandFailed(messageOf(error))
    }
    if (!items.length) return M.notices.noSessions
    return M.sessionsList(items.slice(0, 10))
  }

  async sessionSwitch ({ input, account, kind, chatId, userId, current }) {
    if (!input) return M.notices.usage('/session <序号|会话ID>')
    const controller = this.service('sessionController')
    if (typeof controller?.list !== 'function') return M.notices.serviceMissing('sessionController')
    let items = []
    try {
      const result = await controller.list({})
      items = (Array.isArray(result?.items) ? result.items : []).filter(isSelectableSession)
    } catch (error) {
      return M.notices.commandFailed(messageOf(error))
    }
    const index = /^\d+$/.test(input) ? Number(input) - 1 : -1
    const target = index >= 0 ? items[index] : items.find((item) => item.sessionId === input)
    if (!target?.sessionId) return M.notices.sessionNotFound(input)
    if (current?.sessionId === target.sessionId) return M.notices.sessionAlreadyBound
    const occupied = this.router.store.getBySessionId(target.sessionId)
    if (occupied && !(occupied.accountId === account.id && occupied.kind === kind && occupied.chatId === chatId)) {
      return M.notices.sessionInUse(target.sessionId)
    }
    try {
      this.router.adopt({
        accountId: account.id,
        kind,
        chatId,
        sessionId: target.sessionId,
        title: target.projections?.values?.title || target.title,
        cwd: target.cwd,
      })
      await this.router.attachWorkspace?.(target.sessionId, target.cwd)
    } catch (error) {
      return M.notices.commandFailed(messageOf(error))
    }
    return M.notices.sessionSwitched(target.sessionId, target.projections?.values?.title || target.title)
  }

  workspaces () {
    const registry = this.service('workspaceRegistry')
    if (typeof registry?.list !== 'function') return M.notices.serviceMissing('workspaceRegistry')
    let items = []
    try { items = registry.list() || [] } catch (error) { return M.notices.commandFailed(messageOf(error)) }
    if (!items.length) return M.notices.noWorkspaces
    return M.workspacesList(items.map((item) => ({ title: item.title, path: workspaceDirectory(registry, item) })))
  }

  async workspaceSwitch ({ input, account, kind, chatId, userId }) {
    if (!input) return M.notices.usage('/workspace <序号|路径>')
    const registry = this.service('workspaceRegistry')
    if (typeof registry?.list !== 'function') return M.notices.serviceMissing('workspaceRegistry')
    let items = []
    try { items = registry.list() || [] } catch (error) { return M.notices.commandFailed(messageOf(error)) }
    const index = /^\d+$/.test(input) ? Number(input) - 1 : -1
    const dirs = items.map((item) => workspaceDirectory(registry, item))
    const targetPath = index >= 0
      ? dirs[index]
      : dirs.find((path) => path && (path === input || path.endsWith('/' + input)))
    if (!targetPath) return M.notices.workspaceNotFound(input)
    const rotated = await this.router.rotate({
      accountId: account.id,
      kind,
      chatId,
      title: '',
      ownerUserId: userId,
      cwd: targetPath,
    })
    return M.notices.workspaceSwitched(targetPath, rotated.sessionId)
  }

  async models () {
    const catalog = await this.catalog()
    if (!catalog) return M.notices.serviceMissing('sessionController')
    const flat = []
    for (const group of catalog.groups || []) {
      for (const model of group.models || []) flat.push({ provider: group.id, providerName: group.name, model })
    }
    if (!flat.length) return M.notices.noModels
    return M.modelsList(flat.slice(0, 15), catalog.default)
  }

  async modelSwitch ({ input, record }) {
    if (!input) return M.notices.usage('/model <序号|provider/model>')
    if (!record?.sessionId) return M.notices.needSession
    const catalog = await this.catalog()
    if (!catalog) return M.notices.serviceMissing('sessionController')
    const flat = []
    for (const group of catalog.groups || []) {
      for (const model of group.models || []) flat.push({ provider: group.id, modelId: model.id, model })
    }
    const index = /^\d+$/.test(input) ? Number(input) - 1 : -1
    let target
    if (index >= 0) target = flat[index]
    else {
      const [provider, model] = input.split('/')
      target = provider && model ? { provider, modelId: model } : undefined
    }
    if (!target?.provider || !target?.modelId) return M.notices.modelNotFound(input)
    const controller = this.service('sessionController')
    if (typeof controller?.selectModel !== 'function') return M.notices.serviceMissing('sessionController')
    try {
      await controller.selectModel({ sessionId: record.sessionId, provider: target.provider, model: target.modelId })
    } catch (error) {
      return M.notices.commandFailed(messageOf(error))
    }
    return M.notices.modelSwitched(target.provider, target.modelId)
  }

  async reasoning ({ input, record }) {
    if (!record?.sessionId) return M.notices.needSession
    const catalog = await this.catalog()
    if (!catalog) return M.notices.serviceMissing('sessionController')
    const current = this.currentSelection(record.sessionId) || catalog.default
    if (!input) {
      const flat = []
      for (const group of catalog.groups || []) {
        for (const model of group.models || []) flat.push({ provider: group.id, model })
      }
      const hit = flat.find((item) => item.provider === current?.provider && item.model.id === current?.model)
      return M.reasoningStatus({ current, model: hit?.model })
    }
    const efforts = new Set()
    for (const group of catalog.groups || []) {
      for (const model of group.models || []) {
        for (const effort of model.reasoning?.efforts || []) efforts.add(effort.id)
      }
    }
    const value = input.trim()
    if (!efforts.has(value)) return M.notices.reasoningUnknown(value, [...efforts])
    const controller = this.service('sessionController')
    if (typeof controller?.selectModel !== 'function') return M.notices.serviceMissing('sessionController')
    try {
      await controller.selectModel({
        sessionId: record.sessionId,
        provider: current.provider,
        model: current.model,
        reasoningEffort: value,
      })
    } catch (error) {
      return M.notices.commandFailed(messageOf(error))
    }
    return M.notices.reasoningSwitched(value)
  }

  menu ({ account, kind, chatId, record }) {
    const options = [
      { label: '会话列表', value: '/sessions' },
      { label: '工作区', value: '/workspaces' },
      { label: '模型', value: '/models' },
      { label: '状态', value: '/status' },
      { label: '新会话', value: '/new' },
      { label: '停止任务', value: '/stop' },
    ]
    const lines = [
      'IM 操作菜单：',
      '',
      ...options.map((item, index) => `${index + 1}. ${item.label}`),
      '',
      '点按钮或回复序号；发普通文字继续聊天。',
    ]
    if (record?.sessionId) lines.splice(1, 0, `当前会话：${record.sessionId}`)
    return { text: lines.join('\n'), choices: options }
  }

  async rename ({ input, record }) {
    if (!record?.sessionId) return M.notices.needSession
    const title = String(input || '').trim()
    if (!title) return M.notices.usage('/rename <新标题>')
    const controller = this.service('sessionController')
    if (typeof controller?.rename === 'function') {
      try { await controller.rename({ sessionId: record.sessionId, title }) } catch (error) {
        return M.notices.commandFailed(messageOf(error))
      }
    }
    await this.router.rename(record.sessionId, title)
    try { await this.hooks?.onRenamed?.(record.sessionId, title) } catch { /* 话题同步失败不影响命令结果 */ }
    return M.notices.renamed(title)
  }

  async fork ({ record }) {
    if (!record?.sessionId) return M.notices.needSession
    const controller = this.service('sessionController')
    if (typeof controller?.fork !== 'function') return M.notices.serviceMissing('sessionController')
    let forked
    try {
      forked = await controller.fork({ sessionId: record.sessionId })
    } catch (error) {
      return M.notices.commandFailed(messageOf(error))
    }
    if (!forked?.sessionId) return M.notices.commandFailed('宿主没有返回新会话')
    try {
      this.router.adopt({
        accountId: record.accountId,
        kind: record.kind,
        chatId: record.chatId,
        sessionId: forked.sessionId,
        title: `${record.title || '会话'}（分叉）`,
        cwd: record.cwd,
      })
    } catch (error) {
      return M.notices.commandFailed(messageOf(error))
    }
    return M.notices.forked(forked.sessionId)
  }

  setMuted ({ name, record }) {
    if (!record?.sessionId) return M.notices.needSession
    const muted = name === 'mute'
    const okValue = this.router.setMuted(record.sessionId, muted)
    if (!okValue) return M.notices.sessionNotFound(record.sessionId)
    return muted ? M.notices.muted : M.notices.unmuted
  }

  unbind ({ record }) {
    if (!record?.sessionId) return M.notices.needSession
    const okValue = this.router.setDetached(record.sessionId)
    if (!okValue) return M.notices.sessionNotFound(record.sessionId)
    return M.notices.unbound
  }

  history (record) {
    if (!record?.sessionId) return M.notices.needSession
    let events = []
    try {
      const agent = this.ctx?.agents?.get?.(record.sessionId)
      events = Array.isArray(agent?.session?.events) ? agent.session.events : []
    } catch { events = [] }
    const rows = []
    for (const event of events) {
      const data = event?.data
      if (event?.type !== 'user/message' && event?.type !== 'assistant/message') continue
      const content = Array.isArray(data?.message?.content) ? data.message.content : []
      const text = content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim()
      if (!text) continue
      const who = event.type === 'user/message' ? '用户' : '助手'
      rows.push(`${who}：${text.replace(/\s+/g, ' ').slice(0, 160)}`)
    }
    if (!rows.length) return M.notices.historyEmpty
    return M.notices.historyList(rows.slice(-10))
  }

  delivery (input) {
    const retry = /^retry\s+(\S+)$/i.exec(input)
    if (retry) {
      const entry = this.journal.get(retry[1])
      if (!entry) return `没有找到投递记录 ${retry[1]}。`
      entry.state = 'ready'
      entry.updatedAt = Date.now()
      this.journal.save()
      return M.notices.deliveryRetried(retry[1])
    }
    const rows = Object.values(this.journal.data.entries)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 10)
      .map((entry) => `${entry.requestId.slice(0, 8)} · ${entry.state} · ${entry.offset}/${entry.parts?.length || 0} 片 · ${new Date(entry.updatedAt || 0).toLocaleString('zh-CN')}`)
    if (!rows.length) return M.notices.deliveryEmpty
    return M.notices.deliveryList(rows)
  }

  /** 透传宿主命令；不是宿主命令返回 undefined。 */
  async passthrough (text, binding) {
    const commands = this.service('commands')
    const agent = binding?.handle?.agent || this.ctx?.agents?.get?.(binding?.sessionId)
    if (!commands?.execute || !agent || !commands?.list) return undefined
    const parsed = parseCommand(text)
    if (!parsed) return undefined
    const names = this.hostCommands(binding)
    if (!names.includes(parsed.name)) return undefined
    const result = await commands.execute(agent, String(text).trim(), [], new AbortController().signal)
    const textOut = result?.result?.text
    if (result?.result?.kind === 'error') throw new Error(textOut || '宿主命令执行失败')
    return textOut || '已执行。'
  }
}
