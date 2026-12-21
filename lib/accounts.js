// dsh-im · 账号配置模型（accounts.json）
//
// 只存非密文：密文字段由 config.<field>Ref 指向凭据库（lib/credentials.js）。
// 一个平台可以有多个账号；账号 id = <platform>_<sha256(platform\0identity)[:12]>。
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from './store.js'
import { CHANNEL_META, getChannelMeta } from './channels/registry.js'

/** 账号级默认设置（全局 defaults 同构）。 */
export function defaultSettings () {
  return {
    provider: '',
    model: '',
    reasoningEffort: '',
    cwd: '',
    permission: '',
    agentPreset: 'standard',
    commandPermissions: { dm: { enabled: true }, group: { enabled: true } },
    privateAccess: 'approved',
    groupAccess: 'all',
    sendMode: 'queue',
    skipInterimText: false,
    segmentReply: false,
    segmentDelayMinSecs: 1,
    segmentDelayMaxSecs: 2,
    sessionIdleMinutes: 0,
  }
}

const SEND_MODES = new Set(['queue', 'steer'])
const PRIVATE_ACCESS = new Set(['approved', 'all'])
const GROUP_ACCESS = new Set(['all', 'approved', 'disabled'])
function clampInt (value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function str (value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

/** 归一化账号设置；非法值回退默认，不抛错（设置页可能传来旧字段）。 */
export function normalizeSettings (input = {}, base = defaultSettings()) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const next = { ...base }
  if ('provider' in source) next.provider = str(source.provider)
  if ('model' in source) next.model = str(source.model)
  if ('reasoningEffort' in source) next.reasoningEffort = str(source.reasoningEffort)
  if ('cwd' in source) next.cwd = str(source.cwd)
  if ('permission' in source) next.permission = str(source.permission)
  if ('agentPreset' in source) next.agentPreset = str(source.agentPreset) || 'standard'
  if ('sendMode' in source) next.sendMode = SEND_MODES.has(source.sendMode) ? source.sendMode : 'queue'
  if ('privateAccess' in source) next.privateAccess = PRIVATE_ACCESS.has(source.privateAccess) ? source.privateAccess : 'approved'
  if ('groupAccess' in source) next.groupAccess = GROUP_ACCESS.has(source.groupAccess) ? source.groupAccess : 'all'
  if ('skipInterimText' in source) next.skipInterimText = source.skipInterimText === true
  if ('segmentReply' in source) next.segmentReply = source.segmentReply === true
  if ('segmentDelayMinSecs' in source) next.segmentDelayMinSecs = clampInt(source.segmentDelayMinSecs, 0, 60, 1)
  if ('segmentDelayMaxSecs' in source) next.segmentDelayMaxSecs = clampInt(source.segmentDelayMaxSecs, 0, 60, 2)
  if ('sessionIdleMinutes' in source) next.sessionIdleMinutes = clampInt(source.sessionIdleMinutes, 0, 1440, 0)
  if (source.commandPermissions && typeof source.commandPermissions === 'object') {
    const cp = source.commandPermissions
    next.commandPermissions = {
      dm: { enabled: cp.dm?.enabled !== false },
      group: { enabled: cp.group?.enabled !== false },
    }
  }
  return next
}

/** 平台身份键：用于稳定派生账号 id（同 token 重复添加会命中同一账号）。 */
function identityOf (platform, config) {
  const order = ['token', 'appId', 'appSecret', 'clientId', 'botId', 'botToken', 'allowedUserId']
  for (const key of order) {
    const value = str(config?.[key])
    if (value) return value
  }
  return ''
}

/** 稳定账号 id；没有可用身份时用随机后缀（避免多个空配置互相覆盖）。 */
export function accountIdOf (platform, config) {
  const identity = identityOf(platform, config)
  if (!identity) return `${platform}_${randomBytes(6).toString('hex')}`
  const hash = createHash('sha256').update(`${platform}\0${identity}`).digest('hex').slice(0, 12)
  return `${platform}_${hash}`
}

function emptyState () {
  return {
    version: 1,
    defaults: defaultSettings(),
    accounts: {},
    allowlist: {},
    pending: {},
  }
}

function normalizePermissions (value) {
  return normalizeSettings({ commandPermissions: value }).commandPermissions
}

/** 账号配置仓库：加载、增删改、白名单/待批准、持久化。 */
export class AccountsStore {
  /**
   * @param {{ stateDir: string, log?: (line: string) => void }} options
   */
  constructor ({ stateDir, log }) {
    this.stateDir = stateDir
    this.file = join(stateDir, 'accounts.json')
    this.log = log || (() => {})
    this.state = emptyState()
  }

  load () {
    ensurePrivateDir(this.stateDir)
    const { value, corrupt } = readJsonFile(this.file, null)
    if (corrupt) this.log('[accounts] accounts.json 损坏，已备份并回退空配置')
    const base = emptyState()
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      base.defaults = normalizeSettings(value.defaults || {}, defaultSettings())
      const accounts = value.accounts && typeof value.accounts === 'object' ? value.accounts : {}
      for (const [id, raw] of Object.entries(accounts)) {
        if (!raw || typeof raw !== 'object') continue
        const platform = str(raw.platform)
        if (!getChannelMeta(platform)) continue
        base.accounts[id] = this.normalizeAccount(id, platform, raw)
      }
      if (value.allowlist && typeof value.allowlist === 'object') {
        for (const [id, users] of Object.entries(value.allowlist)) {
          if (Array.isArray(users)) base.allowlist[id] = users.map((u) => str(u)).filter(Boolean).slice(0, 500)
        }
      }
      if (value.pending && typeof value.pending === 'object') {
        for (const [id, items] of Object.entries(value.pending)) {
          if (!Array.isArray(items)) continue
          const list = items
            .filter((item) => item && typeof item === 'object' && str(item.userId))
            .map((item) => ({ userId: str(item.userId), username: str(item.username), time: Number(item.time) || Date.now() }))
          if (list.length) base.pending[id] = list.slice(0, 200)
        }
      }
    }
    this.state = base
    return this
  }

  normalizeAccount (id, platform, raw) {
    const settings = normalizeSettings(raw, defaultSettings())
    return {
      id,
      platform,
      label: str(raw.label) || getChannelMeta(platform)?.label || platform,
      enabled: raw.enabled !== false,
      receiveEnabled: raw.receiveEnabled !== false,
      config: raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config)
        ? Object.fromEntries(Object.entries(raw.config).map(([k, v]) => [k, str(v)]))
        : {},
      assistant: { provider: settings.provider, model: settings.model, reasoningEffort: settings.reasoningEffort },
      agentPreset: settings.agentPreset,
      cwd: settings.cwd,
      permission: settings.permission,
      commandPermissions: normalizePermissions(raw.commandPermissions || settings.commandPermissions),
      privateAccess: settings.privateAccess,
      groupAccess: settings.groupAccess,
      sendMode: settings.sendMode,
      skipInterimText: settings.skipInterimText === true,
      segmentReply: settings.segmentReply === true,
      segmentDelayMinSecs: settings.segmentDelayMinSecs,
      segmentDelayMaxSecs: settings.segmentDelayMaxSecs,
      sessionIdleMinutes: settings.sessionIdleMinutes,
      lastError: str(raw.lastError),
      lastCheckedAt: str(raw.lastCheckedAt),
      createdAt: str(raw.createdAt) || new Date().toISOString(),
    }
  }

  save () {
    writeJsonAtomic(this.file, this.state)
  }

  list () {
    return Object.values(this.state.accounts)
  }

  get (id) {
    return this.state.accounts[id]
  }

  /** 平台下所有账号 */
  byPlatform (platform) {
    return this.list().filter((account) => account.platform === platform)
  }

  /** 生成设置页用的账号视图（不含任何密文，只列已配置字段名）。 */
  view (account) {
    const meta = getChannelMeta(account.platform)
    const configuredKeys = (meta?.fields || [])
      .map((field) => field.key)
      .filter((key) => {
        const ref = account.config[`${key}Ref`]
        return Boolean(ref) || Boolean(account.config[key])
      })
    return {
      id: account.id,
      platform: account.platform,
      label: account.label,
      enabled: account.enabled,
      receiveEnabled: account.receiveEnabled,
      configuredKeys,
      assistant: { ...account.assistant },
      agentPreset: account.agentPreset,
      cwd: account.cwd,
      permission: account.permission,
      commandPermissions: account.commandPermissions,
      privateAccess: account.privateAccess,
      groupAccess: account.groupAccess,
      sendMode: account.sendMode,
      skipInterimText: account.skipInterimText === true,
      segmentReply: account.segmentReply === true,
      segmentDelayMinSecs: account.segmentDelayMinSecs,
      segmentDelayMaxSecs: account.segmentDelayMaxSecs,
      sessionIdleMinutes: account.sessionIdleMinutes,
      lastError: account.lastError,
      lastCheckedAt: account.lastCheckedAt,
      createdAt: account.createdAt,
    }
  }

  /** 新建账号；返回 { account, merged:boolean }（同身份重复添加返回已有账号）。 */
  create ({ platform, config = {}, settings = {}, label = '', id: explicitId = '' }) {
    const meta = getChannelMeta(platform)
    if (!meta) throw new Error(`未知平台: ${platform}`)
    const id = explicitId || accountIdOf(platform, config)
    if (this.state.accounts[id]) {
      this.update(id, { settings, config, label: str(settings.label) })
      return { account: this.state.accounts[id], merged: true }
    }
    const merged = normalizeSettings({ ...this.state.defaults, ...settings }, defaultSettings())
    const account = this.normalizeAccount(id, platform, {
      ...merged,
      config,
      enabled: true,
      receiveEnabled: true,
      label: str(label) || `${meta.label} · ${this.list().filter((a) => a.platform === platform).length + 1}`,
      createdAt: new Date().toISOString(),
    })
    this.state.accounts[id] = account
    this.save()
    return { account, merged: false }
  }

  /** 改设置/备注/凭据引用；返回最新账号。 */
  update (id, patch = {}) {
    const account = this.state.accounts[id]
    if (!account) throw new Error('账号不存在')
    if (patch.settings !== undefined || patch.label !== undefined) {
      const settings = normalizeSettings({ ...account, ...(patch.settings || {}) }, defaultSettings())
      account.assistant = { provider: settings.provider, model: settings.model, reasoningEffort: settings.reasoningEffort }
      account.agentPreset = settings.agentPreset
      account.cwd = settings.cwd
      account.permission = settings.permission
      account.commandPermissions = settings.commandPermissions
      account.privateAccess = settings.privateAccess
      account.groupAccess = settings.groupAccess
      account.sendMode = settings.sendMode
      account.skipInterimText = settings.skipInterimText === true
      account.segmentReply = settings.segmentReply === true
      account.segmentDelayMinSecs = settings.segmentDelayMinSecs
      account.segmentDelayMaxSecs = settings.segmentDelayMaxSecs
      account.sessionIdleMinutes = settings.sessionIdleMinutes
    }
    if (patch.label !== undefined) account.label = str(patch.label) || account.label
    if (patch.config && typeof patch.config === 'object') {
      account.config = Object.fromEntries(Object.entries(patch.config).map(([k, v]) => [k, str(v)]))
    }
    if (patch.lastError !== undefined) account.lastError = str(patch.lastError)
    if (patch.lastCheckedAt !== undefined) account.lastCheckedAt = str(patch.lastCheckedAt)
    if (patch.receiveEnabled !== undefined) account.receiveEnabled = patch.receiveEnabled !== false
    if (patch.enabled !== undefined) account.enabled = patch.enabled !== false
    this.save()
    return account
  }

  remove (id) {
    if (!this.state.accounts[id]) return false
    delete this.state.accounts[id]
    delete this.state.allowlist[id]
    delete this.state.pending[id]
    this.save()
    return true
  }

  setDefaults (patch = {}) {
    this.state.defaults = normalizeSettings({ ...this.state.defaults, ...patch }, defaultSettings())
    this.save()
    return this.state.defaults
  }

  // ---- 私聊准入 ----

  isAllowed (id, userId) {
    if (!userId) return false
    return (this.state.allowlist[id] || []).includes(userId)
  }

  addAllowed (id, userId) {
    if (!userId) return
    const list = this.state.allowlist[id] || (this.state.allowlist[id] = [])
    if (!list.includes(userId)) {
      list.push(userId)
      if (list.length > 500) list.splice(0, list.length - 500)
      this.save()
    }
    this.removePending(id, userId)
  }

  removeAllowed (id, userId) {
    const list = this.state.allowlist[id]
    if (!list) return
    this.state.allowlist[id] = list.filter((item) => item !== userId)
    this.save()
  }

  listAllowed (id) {
    return [...(this.state.allowlist[id] || [])]
  }

  addPending (id, userId, username) {
    if (!userId || this.isAllowed(id, userId)) return false
    const list = this.state.pending[id] || (this.state.pending[id] = [])
    if (list.some((item) => item.userId === userId)) return false
    list.push({ userId, username: str(username), time: Date.now() })
    if (list.length > 200) list.splice(0, list.length - 200)
    this.save()
    return true
  }

  removePending (id, userId) {
    const list = this.state.pending[id]
    if (!list) return
    this.state.pending[id] = list.filter((item) => item.userId !== userId)
    this.save()
  }

  pendingList () {
    const rows = []
    for (const [accountId, list] of Object.entries(this.state.pending)) {
      for (const item of list) rows.push({ accountId, ...item })
    }
    return rows.sort((a, b) => a.time - b.time)
  }

  accountDir (id) {
    return join(this.stateDir, 'accounts', id)
  }
}

export { CHANNEL_META }
