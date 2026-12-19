// dsh-im · Host 入口
//
// - bundle 插件：apply(ctx, config) 注册 /im 管理面 + 启动已启用的渠道 + 恢复会话映射
// - 状态目录：$DSH_HOME/im（accounts/sessions/deliveries/seen/im.log）
// - 安全：管理面走 connection.admit；secret 走 ctx.credentials；日志脱敏
// - 循环依赖禁令：本文件只做装配，业务在 engine/manager/channels
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from './log.js'
import { AccountsStore } from './accounts.js'
import { CredentialBridge } from './credentials.js'
import { createApiHandler } from './api.js'
import { SessionStore, SessionRouter } from './engine/sessions.js'
import { SeenStore } from './engine/seen.js'
import { DeliveryJournal, Deliverer } from './engine/delivery.js'
import { ImEngine } from './engine/engine.js'
import { ChannelManager } from './manager.js'

export const name = 'dsh-im'

// 必需服务：没有 webServer/agents 时插件不加载（宁可不可用也不要半残）
export const inject = ['webServer', 'agents']

export const DEFAULT_CONFIG = {
  stateDir: '',
  cwd: '',
  mergeTimeoutSecs: 3,
  provider: '',
  model: '',
  agentPreset: 'standard',
  permission: '',
  rateLimitPerMinute: 30,
  dailyInjectCap: 300,
}

/** 配置归一化：非法值回退默认，不抛错（profile patch 可能缺字段）。 */
export function normalizeConfig (rawConfig = {}) {
  const source = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const stateDir = typeof source.stateDir === 'string' ? source.stateDir.trim() : ''
  const cwd = typeof source.cwd === 'string' ? source.cwd.trim() : ''
  const merge = Number(source.mergeTimeoutSecs)
  return {
    stateDir,
    cwd,
    mergeTimeoutSecs: Number.isFinite(merge) ? Math.max(1, Math.min(10, merge)) : 3,
    provider: typeof source.provider === 'string' ? source.provider.trim() : '',
    model: typeof source.model === 'string' ? source.model.trim() : '',
    agentPreset: typeof source.agentPreset === 'string' && source.agentPreset.trim() ? source.agentPreset.trim() : 'standard',
    permission: typeof source.permission === 'string' ? source.permission.trim() : '',
    rateLimitPerMinute: clampInt(source.rateLimitPerMinute, 1, 600, 30),
    dailyInjectCap: clampInt(source.dailyInjectCap, 1, 5000, 300),
  }
}

function clampInt (value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.floor(number)))
}

/** $DSH_HOME 优先；否则 ~/.dsh */
export function resolveHome () {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh')
  return home
}

export function resolveStateDir (configured) {
  const dir = configured && configured.trim() ? configured.trim() : join(resolveHome(), 'im')
  return dir
}

/**
 * @param {object} ctx cordis Context
 * @param {object} rawConfig profile patch 的 config
 */
export function apply (ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const stateDir = resolveStateDir(config.stateDir)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const log = createLogger({ stateDir, ctx })
  const accounts = new AccountsStore({ stateDir, log: log.info }).load()
  const credentials = new CredentialBridge({ ctx, stateDir, log: log.info })
  const seen = new SeenStore({ stateDir, log: log.info }).load()
  const journal = new DeliveryJournal({ stateDir, log: log.info })
  journal.load()
  const deliverer = new Deliverer({ journal, log: log.info })
  const sessionStore = new SessionStore({ stateDir, log: log.info }).load()

  const resolveConfig = (accountId) => {
    const account = accounts.get(accountId)
    return {
      cwd: account?.cwd || config.cwd || process.cwd(),
      provider: account?.assistant?.provider || config.provider,
      model: account?.assistant?.model || config.model,
      reasoningEffort: account?.assistant?.reasoningEffort || '',
      assistant: account?.assistant,
      agentPreset: account?.agentPreset || config.agentPreset,
      permission: account?.permission || config.permission,
      sendMode: account?.sendMode || 'queue',
      mergeTimeoutSecs: config.mergeTimeoutSecs,
    }
  }

  const router = new SessionRouter({ ctx, store: sessionStore, resolveConfig, log: log.info })
  const engine = new ImEngine({ ctx, accounts, router, journal, deliverer, seen, config, log: log.info })
  const manager = new ChannelManager({ ctx, stateDir, accounts, credentials, router, engine, log })
  engine.start()

  // 扫码 onboarding：可选模块，异步装配（缺文件/可选依赖不影响其他渠道；qr.* 返回 503 提示）
  void import('./engine/qr/hub.js')
    .then(({ PairingHub }) => {
      const pairing = new PairingHub({
        log,
        onSuccess: (platform, payload) => manager.createAccountFromQr(platform, payload),
      })
      manager.attachPairing(pairing)
      log.info('[boot] 扫码 onboarding 已就绪')
    })
    .catch((error) => log.info(`[boot] 扫码 onboarding 暂不可用：${error instanceof Error ? error.message : String(error)}`))

  // 启动链：渠道先起，再恢复映射（与 im-connect 一致的顺序）
  ctx.effect(() => {
    const started = Date.now()
    void manager.start()
      .then(() => router.attachMappedSessions())
      .then(() => log.info(`[boot] 启动完成 ${Date.now() - started}ms`))
      .catch((error) => log.error(`[boot] 启动失败：${error instanceof Error ? error.message : String(error)}`))
    return () => { void manager.dispose() }
  }, 'dsh-im: boot')

  // 管理面：/im 前缀 + connection.admit 认证围栏（不用 connection.rpc.handle）
  ctx.inject(['connection', 'webServer'], (scope) => {
    scope.effect(() => {
      const handler = createApiHandler({ manager, connection: scope.connection, log })
      const dispose = scope.webServer.register({ kind: 'prefix', path: '/im', auth: 'required', handler })
      return () => { if (typeof dispose === 'function') dispose() }
    }, 'dsh-im: route')
  })

  log.info(`[boot] dsh-im 就绪，状态目录 ${stateDir}，账号 ${accounts.list().length} 个`)
  return { manager, engine, router, accounts, journal, stateDir }
}

// 给冒烟测试/二次集成使用的纯函数出口（不依赖 ctx）
export { splitText } from './engine/delivery.js'
export { parseCommand } from './engine/commands.js'
export { createImSessionId, isImSessionId, parseImSessionId, sessionKeyOf } from './engine/sessions.js'
export { decideAccess, decidePrivateAccess, canAnswerInteraction, canRunCommands } from './engine/access.js'
export { parseApprovalVerdict } from './engine/approvals.js'
export { parseQuestionAnswer } from './engine/questions.js'
export { listChannelMeta, getChannelMeta } from './channels/registry.js'
export { DeliveryRejected, isDefiniteSendFailure } from './channels/contract.js'
