// dsh-im · 工具审批代理
//
// 与宿主 approval/request waterfall 配合：
//   wait() 挂起 → 把提示发到 IM → 送达成功后才 activate()
//   → 用户回复关键词 → resolve('allowed-once' | 'rejected')
// 超时按「取消」处理（不是拒绝）；未就绪时的答复会被拒绝，避免抢答丢答案。
import { randomBytes } from 'node:crypto'

export const APPROVAL_WAIT_MS = 5 * 60 * 1000

const APPROVE_WORDS = new Set(['批准', '同意', '允许', '可以', 'yes', 'y', 'allow', 'approve', 'ok'])
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '不可以', 'no', 'n', 'reject', 'deny'])

/** 解析答复关键词；无法判断返回 undefined。 */
export function parseApprovalVerdict (text) {
  const value = String(text || '').trim().toLowerCase().replace(/[。.!！\s]+$/g, '')
  if (APPROVE_WORDS.has(value)) return 'approved'
  if (REJECT_WORDS.has(value)) return 'rejected'
  return undefined
}

export class ApprovalBroker {
  constructor ({ log, waitMs = APPROVAL_WAIT_MS } = {}) {
    this.log = log || (() => {})
    this.waitMs = waitMs
    /** @type {Map<string, object>} */
    this.pending = new Map()
  }

  has (sessionId) {
    return this.pending.has(sessionId)
  }

  /**
   * 登记一次审批等待，返回 { token, wait }；wait resolve 为宿主 ApprovalOutcome。
   * @param {{ sessionId: string, accountId: string, chatId: string, actorUserId?: string, promptText: string }} input
   */
  begin ({ sessionId, accountId, chatId, actorUserId, promptText }) {
    this.cancel(sessionId)
    const token = randomBytes(8).toString('hex')
    let resolve
    let reject
    const wait = new Promise((res, rej) => { resolve = res; reject = rej })
    const entry = {
      token,
      sessionId,
      accountId,
      chatId,
      actorUserId: actorUserId || '',
      promptText,
      activated: false,
      settled: false,
      timer: null,
      resolve,
      reject,
    }
    entry.timer = setTimeout(() => {
      if (entry.settled) return
      this.settle(entry, 'cancelled', 'timeout')
    }, this.waitMs)
    if (typeof entry.timer.unref === 'function') entry.timer.unref()
    this.pending.set(sessionId, entry)
    return { token, wait }
  }

  /** 提示送达成功后调用；token 必须匹配（防旧提示批新审批）。 */
  activate (sessionId, token) {
    const entry = this.pending.get(sessionId)
    if (!entry || entry.token !== token) return false
    entry.activated = true
    return true
  }

  /**
   * 处理一条聊天消息作为审批答复。
   * @returns {'approved'|'rejected'|'not-ready'|'invalid'|'not-pending'|'wrong-user'}
   */
  answer ({ sessionId, userId, text }) {
    const entry = this.pending.get(sessionId)
    if (!entry) return 'not-pending'
    if (entry.actorUserId && userId && entry.actorUserId !== userId) return 'wrong-user'
    if (!entry.activated) return 'not-ready'
    const verdict = parseApprovalVerdict(text)
    if (!verdict) return 'invalid'
    this.settle(entry, verdict === 'approved' ? 'allowed-once' : 'rejected', 'user')
    return verdict
  }

  settle (entry, outcome, reason) {
    if (entry.settled) return
    entry.settled = true
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(entry.sessionId)
    this.log(`[approval] ${entry.sessionId} → ${outcome}（${reason}）`)
    entry.resolve(outcome)
  }

  /** 会话销毁/插件卸载/账号停用：按取消结束，不把错误抛给宿主。 */
  cancel (sessionId) {
    const entry = this.pending.get(sessionId)
    if (!entry) return false
    this.settle(entry, 'cancelled', 'cancelled')
    return true
  }

  dispose () {
    for (const sessionId of [...this.pending.keys()]) this.cancel(sessionId)
  }
}
