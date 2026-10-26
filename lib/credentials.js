// dsh-im · 凭据桥
//
// 优先用宿主 ctx.credentials（凭据只在 Host 内存/宿主保险库里）；宿主没有该服务时
// 退回 $DSH_HOME/im/secrets.json（0600，仅当前用户，UI 明示风险）。
//
// 约定：secret 字段在 accounts.json 里只存 `<field>Ref`，值为 `dsh-im/<accountId>/<field>`；
// 非 secret 字段（appId、botId 等）留在 config 里。
import { join } from 'node:path'
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from './store.js'

const PREFIX = 'dsh-im'

/** 普通对象判断（避免把数组/日期当配置）。 */
function isPlainObject (value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function credentialRef (accountId, field) {
  return `${PREFIX}/${accountId}/${field}`
}

/** 宿主凭据服务：resolve/set/unset/describe 都可能是同步或异步，统一 await。 */
export class CredentialBridge {
  /**
   * @param {{ ctx: object, stateDir: string, log: (line: string) => void }} options
   */
  constructor ({ ctx, stateDir, log }) {
    this.ctx = ctx
    this.stateDir = stateDir
    this.log = log || (() => {})
    this.file = join(stateDir, 'secrets.json')
    this.fallback = null
  }

  get service () {
    try {
      return typeof this.ctx?.get === 'function' ? this.ctx.get('credentials') : undefined
    } catch {
      return undefined
    }
  }

  get usesHostService () {
    const service = this.service
    return Boolean(service && typeof service.set === 'function' && typeof service.resolve === 'function')
  }

  loadFallback () {
    if (this.fallback) return this.fallback
    ensurePrivateDir(this.stateDir)
    const { value } = readJsonFile(this.file, null)
    this.fallback = isPlainObject(value) && isPlainObject(value.secrets) ? value : { version: 1, secrets: {} }
    return this.fallback
  }

  saveFallback () {
    if (!this.fallback) return
    ensurePrivateDir(this.stateDir)
    writeJsonAtomic(this.file, this.fallback)
  }

  /** 写入一个 secret；空值 = 删除。 */
  async set (accountId, field, value) {
    const ref = credentialRef(accountId, field)
    const service = this.service
    if (this.usesHostService) {
      if (value) await service.set(ref, value)
      else if (typeof service.unset === 'function') await service.unset(ref)
      return ref
    }
    const state = this.loadFallback()
    if (value) state.secrets[ref] = value
    else delete state.secrets[ref]
    this.saveFallback()
    return ref
  }

  /** 读取 secret；不存在返回 undefined。 */
  async get (accountId, field) {
    const ref = credentialRef(accountId, field)
    const service = this.service
    if (this.usesHostService) {
      try {
        const value = await service.resolve(ref)
        return typeof value === 'string' && value ? value : undefined
      } catch {
        return undefined
      }
    }
    const state = this.loadFallback()
    const value = state.secrets[ref]
    return typeof value === 'string' && value ? value : undefined
  }

  async unset (accountId, field) {
    const ref = credentialRef(accountId, field)
    const service = this.service
    if (this.usesHostService) {
      try { if (typeof service.unset === 'function') await service.unset(ref) } catch { /* ignore */ }
      return
    }
    const state = this.loadFallback()
    if (ref in state.secrets) {
      delete state.secrets[ref]
      this.saveFallback()
    }
  }

  /** 删除账号时清掉它所有 secret（宿主服务按字段逐个 unset；文件兜底整键清理）。 */
  async clearAccount (accountId, fields = []) {
    for (const field of fields) await this.unset(accountId, field)
    const service = this.service
    if (!this.usesHostService) return
    // 宿主服务没有「按前缀删」接口，只能靠已知字段；未知字段留待用户手动清。
  }

  /**
   * 把账号配置解析成「可直接交给适配器」的明文配置（仅内存）。
   * secret 字段优先取凭据库；没有 ref 时容忍旧数据里的明文（并提示迁移）。
   */
  async resolveConfig (accountId, fields = [], config = {}) {
    const out = {}
    for (const [key, value] of Object.entries(config)) {
      if (typeof value !== 'string') continue
      if (key.endsWith('Ref')) continue
      out[key] = value
    }
    for (const field of fields) {
      if (!field?.secret) continue
      const stored = await this.get(accountId, field.key)
      if (stored) {
        out[field.key] = stored
      } else if (out[field.key]) {
        // 旧数据里的明文：搬到凭据库并从 config 抹掉（由 manager 完成后落盘）
        this.log(`[credentials] ${accountId} 的 ${field.key} 仍是明文，正在迁移到凭据库`)
      }
    }
    return out
  }
}
