// dsh-im · 账号生命周期
//
// 负责：账号配置 ↔ 凭据库 ↔ 渠道适配器 ↔ 引擎注册；管理面动作（启停/重连/诊断/删除）。
// 启动失败只写 lastError，不让 host boot 挂掉。
import { getChannelMeta, listChannelMeta, createChannel } from './channels/registry.js'
import { defaultSettings, accountIdOf } from './accounts.js'
import { checkForUpdate, readCurrentVersion } from './update-check.js'
import { workspaceDirectory } from './engine/workspaces.js'

const CATALOG_TTL_MS = 15_000

const START_TIMEOUT_MS = 30_000
const DIAGNOSE_TIMEOUT_MS = 12_000

function withTimeout (promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms).unref?.()),
  ])
}

function messageOf (error) {
  return error instanceof Error ? error.message : String(error)
}

export class ChannelManager {
  /**
   * @param {{ ctx: object, stateDir: string, accounts: import('./accounts.js').AccountsStore, credentials: import('./credentials.js').CredentialBridge, router: import('./engine/sessions.js').SessionRouter, engine: import('./engine/engine.js').ImEngine, log: object }} options
   */
  constructor ({ ctx, stateDir, accounts, credentials, router, engine, log }) {
    this.ctx = ctx
    this.stateDir = stateDir
    this.accounts = accounts
    this.credentials = credentials
    this.router = router
    this.engine = engine
    this.log = log
    /** @type {object | undefined} 扫码 onboarding（由 index 异步装配） */
    this.pairing = undefined
    /** @type {{ at: number, data: object } | undefined} */
    this.catalogCache = undefined
    this.version = readCurrentVersion()
  }

  service (name) {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get(name) : undefined } catch { return undefined }
  }

  /** 设置页需要的宿主目录：模型 / 工作区 / 权限 / 预设（15s 缓存，失败降级空数组）。 */
  async catalog (force = false) {
    const now = Date.now()
    if (!force && this.catalogCache && now - this.catalogCache.at < CATALOG_TTL_MS) return this.catalogCache.data
    const providers = []
    try {
      const controller = this.service('sessionController')
      const catalog = typeof controller?.modelCatalog === 'function' ? await controller.modelCatalog() : undefined
      for (const group of catalog?.groups || []) {
        providers.push({
          id: group.id,
          name: group.name || group.id,
          models: (group.models || []).map((model) => ({ id: model.id, name: model.name || model.id })),
        })
      }
    } catch { /* 模型目录不可用时返回空 */ }
    const workspaces = []
    try {
      const registry = this.service('workspaceRegistry')
      for (const item of registry?.list?.() || []) {
        const path = workspaceDirectory(registry, item)
        if (path) workspaces.push({ path, title: item.title || '' })
      }
    } catch { /* 工作区不可用时返回空 */ }
    const permissions = []
    try {
      const presets = this.service('permissionPresets')
      for (const name of presets?.names || []) {
        let label = name
        try { label = presets.optionOf(name)?.name || name } catch { /* 用原值 */ }
        permissions.push({ value: name, name: label })
      }
    } catch { /* 权限预设不可用时返回空 */ }
    const agentPresets = []
    try {
      const presets = this.service('agentPresets')
      const list = typeof presets?.list === 'function' ? await presets.list() : []
      for (const item of list || []) {
        const id = item?.id || item?.name
        if (id) agentPresets.push({ id, name: item.name || id })
      }
    } catch { /* Agent 预设不可用时返回空 */ }
    const data = { providers, workspaces, permissions, agentPresets }
    this.catalogCache = { at: now, data }
    return data
  }

  async checkUpdate (force = false) {
    const result = await checkForUpdate({ force })
    return { ...result, current: this.version || result.current }
  }

  /** 扫码模块是可选装配：缺文件/依赖时 qr.* 返回 503，不影响其他渠道。 */
  attachPairing (pairing) {
    this.pairing = pairing
  }

  qrPlatform (platform) {
    const meta = getChannelMeta(platform)
    if (!meta) throw new Error(`未知平台: ${platform}`)
    if (meta.kind !== 'qr' && meta.kind !== 'qr-or-credentials') throw new Error(`平台 ${meta.label} 不支持扫码绑定`)
    return meta
  }

  async startQr (platform, settings = {}) {
    this.qrPlatform(platform)
    if (!this.pairing) throw new Error('扫码模块未就绪（缺少可选依赖或插件版本不完整）')
    return await this.pairing.start(platform, settings)
  }

  qrStatus (platform) {
    this.qrPlatform(platform)
    if (!this.pairing) throw new Error('扫码模块未就绪（缺少可选依赖或插件版本不完整）')
    return this.pairing.status(platform)
  }

  qrRefresh (platform) {
    this.qrPlatform(platform)
    if (!this.pairing) throw new Error('扫码模块未就绪（缺少可选依赖或插件版本不完整）')
    return this.pairing.refresh(platform)
  }

  qrCancel (platform) {
    this.qrPlatform(platform)
    if (!this.pairing) throw new Error('扫码模块未就绪（缺少可选依赖或插件版本不完整）')
    return this.pairing.cancel(platform)
  }

  /** 扫码成功后由 PairingHub 回调：落凭据、建账号、启动适配器。 */
  async createAccountFromQr (platform, { credentials = {}, settings = {}, ownerOpenId = '', label = '' } = {}) {
    const meta = getChannelMeta(platform)
    if (!meta) throw new Error(`未知平台: ${platform}`)
    const plain = {}
    const resolvedConfig = {}
    for (const field of meta.fields || []) {
      const value = typeof credentials[field.key] === 'string' ? credentials[field.key].trim() : ''
      if (!value) continue
      plain[field.key] = value
      if (!field.secret) resolvedConfig[field.key] = value
    }
    const accountId = accountIdOf(platform, plain)
    const { account, merged } = this.accounts.create({
      platform,
      config: resolvedConfig,
      settings,
      label: label || '',
      id: accountId,
    })
    const secretRefs = {}
    for (const field of meta.fields || []) {
      if (!field.secret) continue
      const value = plain[field.key]
      if (value) secretRefs[`${field.key}Ref`] = await this.credentials.set(account.id, field.key, value)
    }
    this.accounts.update(account.id, { config: { ...account.config, ...secretRefs } })
    if (ownerOpenId) this.accounts.addAllowed(account.id, ownerOpenId)
    await this.startOne(account.id).catch((error) => {
      this.accounts.update(account.id, { lastError: messageOf(error) })
    })
    return { account: this.accounts.get(account.id), merged }
  }

  // ---------------------------------------------------------------- 启动/停止

  async start () {
    for (const account of this.accounts.list()) {
      if (!account.enabled || !account.receiveEnabled) continue
      try {
        await this.startOne(account.id)
      } catch (error) {
        this.log.warn(`[manager] 账号 ${account.id} 启动失败：${messageOf(error)}`)
      }
    }
    this.log.info(`[manager] 渠道启动完成：${this.engine.adapters.size} 在线`)
  }

  metaOf (account) {
    return getChannelMeta(account.platform) || { fields: [] }
  }

  /** 资源化配置（secret 从凭据库取，仅在内存中）。 */
  async resolvedConfig (account) {
    const meta = this.metaOf(account)
    return this.credentials.resolveConfig(account.id, meta.fields || [], account.config || {})
  }

  async startOne (accountId) {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('账号不存在')
    if (this.engine.adapter(accountId)) return account
    const meta = this.metaOf(account)
    const config = await this.resolvedConfig(account)
    const missing = (meta.fields || [])
      .filter((field) => field.optional !== true && field.key !== 'allowedUserId')
      .filter((field) => !config[field.key])
    if (missing.length) throw new Error(`缺少凭据字段：${missing.map((field) => field.key).join(', ')}`)
    const adapter = await createChannel(account.platform, {
      accountId,
      label: account.label,
      config,
      cursorDir: this.accounts.accountDir(accountId),
      log: (line) => this.log.info(line),
    })
    await withTimeout(Promise.resolve(adapter.start()), START_TIMEOUT_MS, '渠道启动')
    this.engine.registerAdapter(accountId, adapter)
    this.accounts.update(accountId, { lastError: '' })
    this.log.info(`[manager] ${accountId} 已启动：${adapter.status()}`)
    return this.accounts.get(accountId)
  }

  async stopOne (accountId) {
    const adapter = this.engine.adapter(accountId)
    if (adapter) {
      try { await withTimeout(Promise.resolve(adapter.stop()), START_TIMEOUT_MS, '渠道停止') } catch (error) {
        this.log.warn(`[manager] ${accountId} 停止失败：${messageOf(error)}`)
      }
    }
    this.engine.unregisterAdapter(accountId)
  }

  async stopAll () {
    for (const accountId of [...this.engine.adapters.keys()]) {
      await this.stopOne(accountId).catch(() => {})
    }
  }

  // ---------------------------------------------------------------- 账号动作

  async createAccount ({ platform, config = {}, settings = {}, label = '' }) {
    const meta = getChannelMeta(platform)
    if (!meta) throw new Error(`未知平台: ${platform}`)
    if (!meta.implemented) throw new Error(`平台 ${meta.label} 尚未实现`)
    const plain = {}
    const resolvedConfig = {}
    for (const field of meta.fields || []) {
      const value = typeof config[field.key] === 'string' ? config[field.key].trim() : ''
      if (!value) continue
      plain[field.key] = value
      if (!field.secret) resolvedConfig[field.key] = value
    }
    // 身份字段（secret 也算）参与 accountId 派生：同一 token 重复添加会命中同一账号
    const accountId = accountIdOf(platform, plain)
    const secretRefs = {}
    const { account, merged } = this.accounts.create({ platform, config: resolvedConfig, settings, label, id: accountId })
    for (const field of meta.fields || []) {
      if (!field.secret) continue
      const value = plain[field.key]
      if (value) {
        const ref = await this.credentials.set(account.id, field.key, value)
        secretRefs[`${field.key}Ref`] = ref
      }
    }
    // 清掉 pending 临时字段 + 写 ref
    const nextConfig = { ...account.config, ...secretRefs }
    for (const key of Object.keys(nextConfig)) {
      if (key.endsWith('__pending')) delete nextConfig[key]
    }
    this.accounts.update(account.id, { config: nextConfig })
    if (account.receiveEnabled !== false) {
      await this.startOne(account.id).catch((error) => {
        this.accounts.update(account.id, { lastError: messageOf(error) })
      })
    }
    return { account: this.accounts.get(account.id), merged }
  }

  async updateSettings (accountId, settings) {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('账号不存在')
    this.accounts.update(accountId, { settings })
    return this.accounts.get(accountId)
  }

  async setLabel (accountId, label) {
    this.accounts.update(accountId, { label })
    const adapter = this.engine.adapter(accountId)
    if (adapter) adapter.label = label
    return this.accounts.get(accountId)
  }

  async setReceive (accountId, receiveEnabled) {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('账号不存在')
    this.accounts.update(accountId, { receiveEnabled })
    if (receiveEnabled) {
      await this.startOne(accountId).catch((error) => this.accounts.update(accountId, { lastError: messageOf(error) }))
    } else {
      await this.stopOne(accountId)
    }
    return this.accounts.get(accountId)
  }

  async reconnect (accountId) {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('账号不存在')
    await this.stopOne(accountId)
    this.accounts.update(accountId, { enabled: true, receiveEnabled: true, lastError: '' })
    await this.startOne(accountId).catch((error) => this.accounts.update(accountId, { lastError: messageOf(error) }))
    return this.accounts.get(accountId)
  }

  async remove (accountId) {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('账号不存在')
    await this.stopOne(accountId)
    const meta = this.metaOf(account)
    await this.credentials.clearAccount(accountId, (meta.fields || []).map((field) => field.key))
    this.accounts.remove(accountId)
    return true
  }

  async diagnose (accountId) {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error('账号不存在')
    const meta = this.metaOf(account)
    let adapter = this.engine.adapter(accountId)
    let temporary = false
    if (!adapter) {
      const config = await this.resolvedConfig(account)
      adapter = await createChannel(account.platform, {
        accountId,
        label: account.label,
        config,
        cursorDir: this.accounts.accountDir(accountId),
        log: (line) => this.log.info(line),
      })
      temporary = true
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DIAGNOSE_TIMEOUT_MS)
    let checks = []
    try {
      checks = typeof adapter.probe === 'function' ? await adapter.probe(controller.signal) : [{ id: 'probe', status: 'unverified', reason: '该渠道暂不支持诊断' }]
    } finally {
      clearTimeout(timer)
      if (temporary) await Promise.resolve(adapter.stop?.()).catch(() => {})
    }
    const failed = checks.find((check) => check.status === 'failed')
    this.accounts.update(accountId, {
      lastCheckedAt: new Date().toISOString(),
      lastError: failed ? (failed.reason || '诊断失败') : '',
    })
    return { checks, checkedAt: new Date().toISOString() }
  }

  approveUser (accountId, userId) {
    this.accounts.addAllowed(accountId, userId)
    return this.accounts.pendingList()
  }

  denyUser (accountId, userId) {
    this.accounts.removePending(accountId, userId)
    return this.accounts.pendingList()
  }

  // ---------------------------------------------------------------- 视图

  accountView (account) {
    const adapter = this.engine.adapter(account.id)
    const base = this.accounts.view(account)
    return {
      ...base,
      online: Boolean(adapter),
      status: adapter ? adapter.status() : (account.lastError || '未启动'),
    }
  }

  platformsView () {
    return listChannelMeta().map((meta) => {
      const accounts = this.accounts.byPlatform(meta.platform)
      return {
        platform: meta.platform,
        label: meta.label,
        description: meta.description,
        kind: meta.kind,
        implemented: meta.implemented,
        maxMessageLength: meta.maxMessageLength,
        fields: meta.fields,
        capabilities: meta.capabilities,
        accountCount: accounts.length,
        onlineCount: accounts.filter((account) => this.engine.adapter(account.id)).length,
      }
    })
  }

  async state () {
    const accounts = this.accounts.list().map((account) => this.accountView(account))
    const catalog = await this.catalog().catch(() => ({ providers: [], workspaces: [], permissions: [], agentPresets: [] }))
    return {
      contractVersion: 1,
      version: this.version,
      platforms: this.platformsView(),
      accounts,
      pending: this.accounts.pendingList(),
      sessions: this.engine.sessionsView(),
      defaults: { ...defaultSettings(), ...this.accounts.state.defaults },
      catalog,
    }
  }

  async dispose () {
    await this.stopAll()
    try { this.pairing?.dispose?.() } catch { /* 扫码清理失败不影响停用 */ }
    this.engine.dispose()
  }
}
