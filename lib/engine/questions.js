// dsh-im · 交互提问代理
//
// 与宿主 user-questions/request waterfall 配合：一次请求可能含多题，逐题串行；
// 单选回序号/标签/自由文本，多选支持 `1,3` / `1，3` / `1、3` / 换行，也允许混合自定义答案。
import { randomBytes } from 'node:crypto'

const ANSWER_SEPARATORS = /[,，、\n]+/

function parseIndexes (text, count) {
  const tokens = String(text).split(ANSWER_SEPARATORS).map((token) => token.trim()).filter(Boolean)
  if (!tokens.length) return undefined
  const indexes = []
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return undefined
    const index = Number(token) - 1
    if (index < 0 || index >= count) return undefined
    if (!indexes.includes(index)) indexes.push(index)
  }
  return indexes
}

/** 把用户文本解析成选题 + 自定义答案。 */
export function parseQuestionAnswer (text, item) {
  const options = item?.options || []
  const raw = String(text || '').trim()
  if (!raw) return { status: 'invalid' }
  if (!options.length) return { status: 'ok', selected: [], custom: raw }
  const indexes = parseIndexes(raw, options.length)
  if (indexes) {
    if (!item.multiSelect && indexes.length > 1) return { status: 'invalid' }
    return { status: 'ok', selected: indexes.map((index) => options[index].label), custom: '' }
  }
  const byLabel = options.filter((option) => option.label === raw)
  if (byLabel.length === 1) return { status: 'ok', selected: [byLabel[0].label], custom: '' }
  // 纯数字但越界：当成无效选择，而不是自定义答案（避免 "4" 被误当自由文本）
  if (/^\d+$/.test(raw)) return { status: 'invalid' }
  return { status: 'ok', selected: [], custom: raw }
}

export class QuestionBroker {
  constructor ({ log } = {}) {
    this.log = log || (() => {})
    /** @type {Map<string, object>} */
    this.pending = new Map()
  }

  has (sessionId) {
    return this.pending.has(sessionId)
  }

  current (sessionId) {
    return this.pending.get(sessionId)
  }

  /**
   * 登记一次提问；返回 { token, wait }，wait resolve 为宿主 AskUserQuestionAnswer。
   * @param {{ sessionId: string, accountId: string, chatId: string, actorUserId?: string, questions: object[] }} input
   */
  begin ({ sessionId, accountId, chatId, actorUserId, questions }) {
    this.cancel(sessionId)
    const list = Array.isArray(questions) ? questions.filter((item) => item && typeof item.question === 'string') : []
    let resolve
    let reject
    const wait = new Promise((res, rej) => { resolve = res; reject = rej })
    const entry = {
      token: randomBytes(8).toString('hex'),
      sessionId,
      accountId,
      chatId,
      actorUserId: actorUserId || '',
      questions: list,
      index: 0,
      answers: [],
      activated: false,
      settled: false,
      resolve,
      reject,
    }
    this.pending.set(sessionId, entry)
    return { token: entry.token, wait, question: list[0] }
  }

  activate (sessionId, token) {
    const entry = this.pending.get(sessionId)
    if (!entry || entry.token !== token) return false
    entry.activated = true
    return true
  }

  /**
   * 处理一条答复；answered=true 表示当前题已答（调用方需要发下一题提示）。
   * @returns {{ status: 'answered'|'done'|'not-ready'|'invalid'|'not-pending'|'wrong-user', question?: object, index?: number, total?: number }}
   */
  answer ({ sessionId, userId, text }) {
    const entry = this.pending.get(sessionId)
    if (!entry) return { status: 'not-pending' }
    if (entry.actorUserId && userId && entry.actorUserId !== userId) return { status: 'wrong-user' }
    if (!entry.activated) return { status: 'not-ready' }
    const item = entry.questions[entry.index]
    if (!item) return { status: 'not-pending' }
    const parsed = parseQuestionAnswer(text, item)
    if (parsed.status !== 'ok') return { status: 'invalid' }
    entry.answers.push({ id: item.id, selected: parsed.selected, ...(parsed.custom ? { custom: parsed.custom } : {}) })
    entry.index += 1
    if (entry.index >= entry.questions.length) {
      this.settle(entry)
      return { status: 'done' }
    }
    return { status: 'answered', question: entry.questions[entry.index], index: entry.index, total: entry.questions.length }
  }

  settle (entry) {
    if (entry.settled) return
    entry.settled = true
    this.pending.delete(entry.sessionId)
    this.log(`[question] ${entry.sessionId} 已收集 ${entry.answers.length} 个答案`)
    entry.resolve({ answers: entry.answers })
  }

  /** 宿主取消/会话销毁。 */
  cancel (sessionId) {
    const entry = this.pending.get(sessionId)
    if (!entry) return false
    entry.settled = true
    this.pending.delete(sessionId)
    const error = new Error('用户提问已取消')
    error.code = 'question/cancelled'
    entry.reject(error)
    return true
  }

  dispose () {
    for (const sessionId of [...this.pending.keys()]) this.cancel(sessionId)
  }
}
