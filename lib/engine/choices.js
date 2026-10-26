// dsh-im · 按钮/回调令牌
//
// 适配器只负责把按钮点回传成 ImMessage.actionToken；token → 语义的映射在 Host，
// 不信任平台回调里除 token 以外的任何字段。
// 令牌一次性、5 分钟过期；菜单的「回复序号」降级走 pending menu。
import { randomBytes } from 'node:crypto'

const DEFAULT_TTL_MS = 5 * 60 * 1000
const MAX_ENTRIES = 512

export class ChoiceStore {
  constructor ({ log, ttlMs = DEFAULT_TTL_MS } = {}) {
    this.log = log || (() => {})
    this.ttlMs = ttlMs
    /** @type {Map<string, object>} */
    this.entries = new Map()
    /** @type {Map<string, object>} */
    this.menus = new Map()
  }

  prune (now = Date.now()) {
    for (const [token, entry] of this.entries) {
      if (now - entry.createdAt > this.ttlMs) this.entries.delete(token)
    }
    for (const [sessionId, menu] of this.menus) {
      if (now - menu.createdAt > this.ttlMs) this.menus.delete(sessionId)
    }
    while (this.entries.size > MAX_ENTRIES) {
      const first = this.entries.keys().next().value
      this.entries.delete(first)
    }
  }

  /** 生成一个一次性 token；entry 可带 { sessionId, chatId, accountId, kind, value }。 */
  create (entry) {
    this.prune()
    const token = `c${randomBytes(9).toString('hex')}`
    this.entries.set(token, { ...entry, token, createdAt: Date.now() })
    return token
  }

  /** 取出并删除（一次性）。 */
  resolve (token) {
    if (typeof token !== 'string' || !token) return undefined
    this.prune()
    const entry = this.entries.get(token)
    if (!entry) return undefined
    this.entries.delete(token)
    return entry
  }

  /** 菜单降级：记住「本会话最近一次选项列表」，用户回数字时映射为 value。 */
  setMenu (sessionId, choices) {
    this.prune()
    this.menus.set(sessionId, { choices: choices.slice(0, 20), createdAt: Date.now() })
  }

  menu (sessionId) {
    this.prune()
    return this.menus.get(sessionId)
  }

  clearSession (sessionId) {
    this.menus.delete(sessionId)
    for (const [token, entry] of this.entries) {
      if (entry.sessionId === sessionId) this.entries.delete(token)
    }
  }

  dispose () {
    this.entries.clear()
    this.menus.clear()
  }
}

/** 用户文本是否是菜单序号（1-based）。 */
export function parseMenuIndex (text) {
  const match = /^\s*(\d{1,2})\s*$/.exec(String(text || ''))
  if (!match) return undefined
  return Number(match[1]) - 1
}
