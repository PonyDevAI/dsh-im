// dsh-im · IM 斜杠命令
//
// 只认「整条消息以 / 开头且命令名在表内」；普通文本里出现 /new 不执行（防注入）。
// 未内置但宿主注册过的命令直接透传 ctx.commands.execute（与 im-connect 一致）。
import { canRunCommands } from './access.js'
import * as M from './messages.js'

const ALIASES = {
  clear: 'new',
  current: 'status',
  sessionlist: 'sessions',
}

const BUILTIN = new Set(['help', 'id', 'status', 'stop', 'new', 'sessions', 'delivery'])

/** 解析 `/name rest`；不是命令返回 undefined。 */
export function parseCommand (text) {
  const match = /^\/([a-z][a-z0-9_-]*)([\s\S]*)$/i.exec(String(text || '').trim())
  if (!match) return undefined
  const name = ALIASES[match[1].toLowerCase()] || match[1].toLowerCase()
  return { name, input: match[2].trim() }
}

export class ChatCommands {
  /**
   * @param {{ ctx: object, router: import('./sessions.js').SessionRouter, journal: object, log: (line: string) => void }} options
   */
  constructor ({ ctx, router, journal, log }) {
    this.ctx = ctx
    this.router = router
    this.journal = journal
    this.log = log || (() => {})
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

  /** @returns {Promise<string|undefined>} undefined = 不是内置命令（调用方继续透传/当普通消息） */
  async execute ({ command, account, kind, chatId, userId, binding }) {
    const { name, input } = command
    const record = binding?.record || this.router.find(account.id, kind, chatId)
    const running = Boolean(binding?.handle?.agent || (record && this.ctx?.agents?.get?.(record.sessionId)))

    switch (name) {
      case 'help':
        return M.helpText({
          commands: [...BUILTIN],
          hostCommands: this.hostCommands(binding).filter((item) => !BUILTIN.has(item)),
          account,
        })
      case 'id':
        return M.idText({ accountId: account.id, kind, chatId, userId, sessionId: record?.sessionId })
      case 'status':
        return M.statusText({ record, account, running, queueCount: this.queueCount(record?.sessionId) })
      case 'stop': {
        if (!record) return M.notices.stopIdle
        const controller = this.service('sessionController')
        if (!controller?.cancel) return '当前 Host 不支持停止任务。'
        try {
          await controller.cancel({ sessionId: record.sessionId })
          return M.notices.stopRequested
        } catch (error) {
          const code = error && typeof error === 'object' ? error.code : ''
          if (code === 'session/not-found') return M.notices.stopIdle
          throw error
        }
      }
      case 'new': {
        const rotated = await this.router.rotate({
          accountId: account.id,
          kind,
          chatId,
          title: '',
          ownerUserId: userId,
        })
        return M.notices.newSession(rotated.sessionId)
      }
      case 'delivery':
        return this.delivery(input)
      case 'sessions':
        return '会话列表将在 M1 提供；当前用 /status 查看当前会话，或到网页「任务 / IM 频道」里切换。'
      default:
        return undefined
    }
  }

  queueCount (sessionId) {
    if (!sessionId) return 0
    try {
      const controller = this.service('sessionController')
      if (typeof controller?.control !== 'function') return 0
      return 0 // control 是 AsyncIterable，M0 不为了一个数字去建立流
    } catch {
      return 0
    }
  }

  /** `/delivery [retry <id>]`：查看/重试补发。 */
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
