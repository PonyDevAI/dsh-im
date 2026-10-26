// dsh-im · 限流与配额
//
// 两道独立限制：
// - 每聊天每分钟消息数（防刷屏/防误触连环消息）
// - 每账号每日「注入 agent」上限（模型额度保护；命令/交互答复不占额度）
// 超限只回一次提示（同一窗口内后续静默丢弃），不产生请求风暴。
const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export class RateLimiter {
  constructor ({ perMinute = 30, dailyCap = 300, log } = {}) {
    this.perMinute = Math.max(1, Number(perMinute) || 30)
    this.dailyCap = Math.max(1, Number(dailyCap) || 300)
    this.log = log || (() => {})
    /** @type {Map<string, { stamps: number[], notifiedAt: number }>} */
    this.chatWindows = new Map()
    /** @type {{ day: string, counts: Map<string, number> }} */
    this.daily = { day: dayKey(), counts: new Map() }
  }

  /** 每聊天每分钟消息数；返回 { ok:true } 或 { ok:false, reason:'minute', notify:boolean }。 */
  allowMessage (accountId, chatId, now = Date.now()) {
    const key = `${accountId}:${chatId}`
    const entry = this.chatWindows.get(key) || { stamps: [], notifiedAt: 0 }
    entry.stamps = entry.stamps.filter((stamp) => now - stamp < MINUTE_MS)
    if (entry.stamps.length >= this.perMinute) {
      this.chatWindows.set(key, entry)
      const notify = now - entry.notifiedAt > MINUTE_MS
      if (notify) entry.notifiedAt = now
      return { ok: false, reason: 'minute', notify }
    }
    entry.stamps.push(now)
    this.chatWindows.set(key, entry)
    if (this.chatWindows.size > 512) {
      const oldest = this.chatWindows.keys().next().value
      this.chatWindows.delete(oldest)
    }
    return { ok: true }
  }

  rotateDay (now = Date.now()) {
    const key = dayKey(now)
    if (this.daily.day !== key) {
      this.daily = { day: key, counts: new Map() }
      return true
    }
    return false
  }

  /** 每日注入额度；返回 { ok:true, used, limit } 或 { ok:false }. */
  takeInject (accountId, now = Date.now()) {
    this.rotateDay(now)
    const used = this.daily.counts.get(accountId) || 0
    if (used >= this.dailyCap) return { ok: false, reason: 'daily', used, limit: this.dailyCap }
    this.daily.counts.set(accountId, used + 1)
    return { ok: true, used: used + 1, limit: this.dailyCap }
  }

  usage (accountId, now = Date.now()) {
    this.rotateDay(now)
    return { day: this.daily.day, used: this.daily.counts.get(accountId) || 0, limit: this.dailyCap }
  }

  reset () {
    this.chatWindows.clear()
    this.daily = { day: dayKey(), counts: new Map() }
  }
}

function dayKey (now = Date.now()) {
  return new Date(now - (now % DAY_MS)).toISOString().slice(0, 10)
}
