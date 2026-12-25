// dsh-im · 会话映射与路由
//
// 一个聊天 ↔ 一个 DSH 会话的持久化映射：
//   key        = <accountId>:<dm|group>:<chatId>
//   sessionId  = im:<accountId>:<dm|group>:<13位时间戳>:<chatId>
// 换绑/轮换时旧记录降级到 history:<sessionId>，历史不丢；同一聊天始终只有一个活动绑定。
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../store.js'
import { workspaceDirectory } from './workspaces.js'

const SESSION_PREFIX = 'im:'

/** 会话 id 生成（时间戳单调递增，避免同毫秒撞号）。 */
let lastStamp = 0
export function createImSessionId (accountId, kind, chatId, now = Date.now()) {
  const stamp = now <= lastStamp ? lastStamp + 1 : now
  lastStamp = stamp
  return `${SESSION_PREFIX}${accountId}:${kind}:${stamp}:${chatId}`
}

export function isImSessionId (sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith(SESSION_PREFIX)
}

export function sessionKeyOf (accountId, kind, chatId) {
  return `${accountId}:${kind}:${chatId}`
}

/** 从 sessionId 解析账号/平台（客户端会话行图标用；失败返回 undefined）。 */
export function parseImSessionId (sessionId) {
  if (!isImSessionId(sessionId)) return undefined
  const rest = sessionId.slice(SESSION_PREFIX.length)
  const first = rest.indexOf(':')
  const second = rest.indexOf(':', first + 1)
  if (first <= 0 || second <= first) return undefined
  const accountId = rest.slice(0, first)
  const kind = rest.slice(first + 1, second)
  if (kind !== 'dm' && kind !== 'group') return undefined
  return { accountId, platform: accountId.split('_')[0], kind }
}

function emptyState () {
  return { version: 1, active: {}, history: {} }
}

/** sessions.json 持久化。 */
export class SessionStore {
  constructor ({ stateDir, log }) {
    this.file = join(stateDir, 'sessions.json')
    this.log = log || (() => {})
    this.data = emptyState()
  }

  load () {
    ensurePrivateDir(join(this.file, '..'))
    const { value, corrupt } = readJsonFile(this.file, null)
    if (corrupt) this.log('[sessions] sessions.json 损坏，已备份并回退空映射')
    if (!value || typeof value !== 'object') { this.data = emptyState(); return this }
    this.data = {
      version: 1,
      active: value.active && typeof value.active === 'object' ? value.active : {},
      history: value.history && typeof value.history === 'object' ? value.history : {},
    }
    return this
  }

  save () {
    writeJsonAtomic(this.file, this.data)
  }

  get (key) {
    return this.data.active[key]
  }

  getBySessionId (sessionId) {
    return Object.values(this.data.active).find((record) => record.sessionId === sessionId)
  }

  list () {
    return Object.values(this.data.active)
  }

  upsert (key, record) {
    const previous = this.data.active[key]
    if (previous && previous.sessionId !== record.sessionId) {
      this.data.history[`history:${previous.sessionId}`] = previous
    }
    this.data.active[key] = record
    this.save()
    return record
  }

  remove (key) {
    const record = this.data.active[key]
    if (!record) return false
    this.data.history[`history:${record.sessionId}`] = record
    delete this.data.active[key]
    this.save()
    return true
  }

  removeBySessionId (sessionId) {
    const record = this.getBySessionId(sessionId)
    if (!record) return false
    delete this.data.active[sessionKeyOf(record.accountId, record.kind, record.chatId)]
    this.data.history[`history:${sessionId}`] = record
    this.save()
    return true
  }

  update (key, patch) {
    const record = this.data.active[key]
    if (!record) return undefined
    Object.assign(record, patch, { updatedAt: new Date().toISOString() })
    this.save()
    return record
  }

  /** 所有会话记录（活动 + 历史），用于剪枝与诊断。 */
  allRecords () {
    return [...Object.values(this.data.active), ...Object.values(this.data.history)]
  }
}

/**
 * 会话路由：创建/接续/轮换/换绑/静音/解绑。
 * 宿主服务一律通过 ctx.get() 读取，缺失时降级而不是抛错。
 */
export class SessionRouter {
  /**
   * @param {{ ctx: object, store: SessionStore, resolveConfig: (accountId: string) => object, log: (line: string) => void }} options
   */
  constructor ({ ctx, store, resolveConfig, log }) {
    this.ctx = ctx
    this.store = store
    this.resolveConfig = resolveConfig
    this.log = log || (() => {})
  }

  get agents () {
    try { return this.ctx?.agents } catch { return undefined }
  }

  service (name) {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get(name) : undefined } catch { return undefined }
  }

  bindingOf (record) {
    return { ...record, handle: undefined }
  }

  /** 解析/恢复一个已有记录对应的 agent（活句柄优先，其次 resume）。 */
  async resolveHandle (record) {
    const agents = this.agents
    const live = agents?.get?.(record.sessionId)
    if (live) return { agent: live }
    if (!agents?.resume) return undefined
    const config = this.resolveConfig(record.accountId)
    const handle = await agents.resume({
      resumeSessionId: record.sessionId,
      agentOptions: this.agentOptions(config),
      setup: this.presetSetup(record.accountId, record.agentPreset, true),
    })
    await this.attachWorkspace(record.sessionId, record.cwd)
    return handle
  }

  /** 账号默认模型：账号配置优先，空则读宿主默认（assistant 字段）。 */
  agentOptions (config) {
    const provider = config?.assistant?.provider || config?.provider
    const model = config?.assistant?.model || config?.model
    const reasoningEffort = config?.assistant?.reasoningEffort || config?.reasoningEffort
    if (provider && model) return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
    try {
      const selection = this.service('agentDefaultModel')?.currentSelection?.()
      if (selection?.provider && selection?.model) {
        return { provider: selection.provider, model: selection.model }
      }
    } catch { /* 读不到默认模型就让宿主自己决定 */ }
    return {}
  }

  presetSetup (accountId, savedPreset, restoring = false) {
    const config = this.resolveConfig(accountId)
    const preset = savedPreset || config.agentPreset || 'standard'
    const permission = config.permission || ''
    return async (agentCtx, explicitAgent) => {
      const agent = explicitAgent || agentCtx?.agent
      const presets = this.service('agentPresets')
      if (typeof presets?.mount === 'function') await presets.mount(agentCtx, preset)
      if (permission && !restoring) {
        try {
          const permissionPresets = this.service('permissionPresets')
          if (agent?.session && typeof permissionPresets?.set === 'function') permissionPresets.set(agent.session, permission)
        } catch (error) {
          this.log(`[sessions] 无法应用权限 ${permission}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }

  /** 取已有绑定或新建会话。 */
  async getOrCreate ({ accountId, kind, chatId, title, ownerUserId, cwd }) {
    const key = sessionKeyOf(accountId, kind, chatId)
    const existing = this.store.get(key)
    if (existing) {
      try {
        const handle = await this.resolveHandle(existing)
        return { ...this.bindingOf(existing), handle }
      } catch (error) {
        this.log(`[sessions] 恢复 ${existing.sessionId} 失败，将新建会话: ${error instanceof Error ? error.message : String(error)}`)
        this.store.remove(key)
      }
    }
    const config = this.resolveConfig(accountId)
    const targetCwd = cwd || config?.cwd || process.cwd()
    const sessionId = createImSessionId(accountId, kind, chatId)
    const agents = this.agents
    if (!agents?.create) throw new Error('当前 Host 没有 agents 服务，无法创建 IM 会话')
    const create = () => agents.create({
      sessionId,
      meta: {
        cwd: targetCwd,
        ...(config?.agentPreset ? { agentPreset: config.agentPreset } : {}),
      },
      agentOptions: this.agentOptions(config),
      setup: this.presetSetup(accountId, config?.agentPreset),
    })
    const handle = await (typeof agents.withoutInitiator === 'function' ? agents.withoutInitiator(create) : create())
    const record = {
      sessionId,
      accountId,
      kind,
      chatId,
      title: title || chatId,
      titleSource: title ? 'message' : 'pending',
      cwd: targetCwd,
      agentPreset: config?.agentPreset || 'standard',
      ownerUserId: ownerUserId || '',
      muted: false,
      detached: false,
      adopted: false,
      updatedAt: new Date().toISOString(),
    }
    this.store.upsert(key, record)
    try { await this.attachWorkspace(sessionId, record.cwd) } catch { /* 挂不上工作区不阻止对话 */ }
    // 新会话把账号模型写进会话选择，避免网页/后续恢复漂移
    const selection = this.agentOptions(config)
    if (selection.provider && selection.model && handle?.agent?.session?.append) {
      try {
        handle.agent.session.append('model/selection', selection)
      } catch { /* 旧宿主可能没有该事件 */ }
    }
    this.log(`[sessions] 新建 IM 会话 ${sessionId}`)
    return { ...this.bindingOf(record), handle }
  }

  /** 把一条文本注入会话（queue 排队 / steer 插话）。 */
  followup (binding, { requestId, text }, mode = 'queue') {
    const agent = binding.handle?.agent || this.agents?.get?.(binding.sessionId)
    if (!agent?.followup) throw new Error('会话当前没有运行中的 agent')
    const message = {
      id: requestId || randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: requestId || randomUUID() },
    }
    if (mode === 'steer' && typeof agent.steer === 'function') agent.steer(message)
    else agent.followup(message)
  }

  /** 轮换：先建新会话成功，再把旧记录降级到历史。 */
  async rotate ({ accountId, kind, chatId, title, ownerUserId, cwd }) {
    const key = sessionKeyOf(accountId, kind, chatId)
    const old = this.store.get(key)
    const created = await this.getOrCreate({ accountId, kind, chatId, title, ownerUserId, cwd })
    if (old && old.sessionId === created.sessionId) return created
    if (old) this.log(`[sessions] 轮换 ${old.sessionId} → ${created.sessionId}`)
    return created
  }

  /** 把宿主已有会话接续到某个聊天（adopted=true，不套用账号默认配置）。 */
  adopt ({ accountId, kind, chatId, sessionId, title, cwd }) {
    if (!sessionId) throw new Error('缺少 sessionId')
    const key = sessionKeyOf(accountId, kind, chatId)
    const previous = this.store.get(key)
    if (previous && previous.sessionId !== sessionId && !previous.detached) {
      throw new Error('当前聊天已经绑定了另一个会话，先 /unbind 或 /new')
    }
    const record = {
      sessionId,
      accountId,
      kind,
      chatId,
      title: title || sessionId,
      titleSource: 'user',
      cwd: cwd || process.cwd(),
      agentPreset: 'standard',
      ownerUserId: '',
      muted: false,
      detached: false,
      adopted: true,
      updatedAt: new Date().toISOString(),
    }
    this.store.upsert(key, record)
    return record
  }

  async rename (sessionId, title) {
    const record = this.store.getBySessionId(sessionId)
    if (!record) return false
    const key = sessionKeyOf(record.accountId, record.kind, record.chatId)
    this.store.update(key, { title, titleSource: 'user' })
    return true
  }

  async remove (sessionId) {
    return this.store.removeBySessionId(sessionId)
  }

  setMuted (sessionId, muted) {
    const record = this.store.getBySessionId(sessionId)
    if (!record) return false
    this.store.update(sessionKeyOf(record.accountId, record.kind, record.chatId), { muted })
    return true
  }

  setDetached (sessionId) {
    const record = this.store.getBySessionId(sessionId)
    if (!record) return false
    this.store.update(sessionKeyOf(record.accountId, record.kind, record.chatId), { detached: true })
    return true
  }

  find (accountId, kind, chatId) {
    return this.store.get(sessionKeyOf(accountId, kind, chatId))
  }

  /** 若会话标题仍是首条消息兜底文案，用宿主标题覆盖。 */
  syncTitle (sessionId, title) {
    if (!title) return
    const record = this.store.getBySessionId(sessionId)
    if (!record) return
    if (record.titleSource === 'user') return
    this.store.update(sessionKeyOf(record.accountId, record.kind, record.chatId), { title, titleSource: 'host' })
  }

  /** 启动时校验持久化映射：宿主已不存在的会话剪掉（拿不到列表就绝不剪枝）。 */
  async attachMappedSessions () {
    let known
    try {
      const persistence = this.service('sessionPersistence')
      if (persistence?.list) {
        const items = await persistence.list()
        known = new Set(items.map((item) => item?.sessionId || item?.id).filter(Boolean))
      }
    } catch {
      known = undefined
    }
    if (!known) {
      this.log('[sessions] 读不到宿主会话列表，跳过剪枝')
      return
    }
    for (const record of this.store.list()) {
      if (!known.has(record.sessionId)) {
        this.log(`[sessions] 宿主已不存在 ${record.sessionId}，解除映射`)
        this.store.removeBySessionId(record.sessionId)
      }
    }
  }

  /** 把会话挂到工作区，否则网页里点不开。 */
  async attachWorkspace (sessionId, cwd) {
    let registry
    let workspaces = []
    try {
      registry = this.service('workspaceRegistry')
      workspaces = registry?.list?.() || []
    } catch {
      workspaces = []
    }
    if (!workspaces.length) {
      this.log(`[sessions] 当前没有工作区，网页可能点不开 ${sessionId}`)
      return false
    }
    const preferred = cwd || process.cwd()
    const ordered = [...workspaces].sort((left, right) => (workspaceDirectory(registry, left) === preferred ? 0 : 1) - (workspaceDirectory(registry, right) === preferred ? 0 : 1))
    for (const workspace of ordered) {
      if (typeof workspace.attachSession !== 'function') continue
      try {
        await workspace.attachSession(sessionId)
        return true
      } catch { /* 试下一个 */ }
    }
    return false
  }
}
