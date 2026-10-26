// dsh-im · 出站投递：分片 + 三态 + 交付 journal
//
// 核心不变量（来自 im-connect 的实战结论）：
// - 只有 DeliveryRejected（平台明确拒收）才允许自动重试/补发；
// - 其它错误一律「送达未知」，绝不自动重发（否则用户会收到两条）；
// - journal 记录 parts/offset/state，断线/重启后从断点续发，不重跑任务。
import { join } from 'node:path'
import { DeliveryRejected, DeliveryUnavailable, isDefiniteSendFailure } from '../channels/contract.js'
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../store.js'

const SEND_RETRY_DELAYS_MS = [0, 1000, 3000, 8000, 20000]
const SEND_RETRY_BUDGET_MS = 30_000
const JOURNAL_TTL_MS = 7 * 24 * 60 * 60 * 1000
const JOURNAL_LIMIT = 1000

/**
 * 按渠道长度切分文本；尽量保持 Markdown 结构：
 * - 围栏代码块整体优先，超长则补开始/结束标记
 * - 表格整块优先，超长则重复表头
 * - 纯文本按换行 → 句末标点 → 硬切
 * 只有纯文本片加 `(i/n)` 前缀（表格/围栏加了会破坏结构）。
 * @param {string} text
 * @param {number} limit
 * @returns {string[]}
 */
export function splitText (text, limit) {
  const source = String(text ?? '')
  const max = Math.max(200, Math.floor(Number(limit) || 4000))
  if (source.length <= max) return [source]
  const lines = source.split('\n')
  const blocks = []
  let current = []
  let fence = false
  const flush = () => { if (current.length) { blocks.push(current.join('\n')); current = [] } }
  for (const line of lines) {
    const isFence = line.trimStart().startsWith('```')
    const isTable = /^\s*\|/.test(line)
    if (fence) {
      current.push(line)
      if (isFence) { fence = false; flush() }
      continue
    }
    if (isFence) { flush(); current.push(line); fence = true; continue }
    if (isTable) { flush(); current.push(line); continue }
    current.push(line)
  }
  flush()
  // 合并相邻表格块（上面的 flush 会把每行表格拆块）
  const merged = []
  for (const block of blocks) {
    const prev = merged[merged.length - 1]
    if (prev && /^\s*\|/.test(prev.split('\n')[0] || '') && /^\s*\|/.test(block.split('\n')[0] || '')) {
      merged[merged.length - 1] = `${prev}\n${block}`
    } else {
      merged.push(block)
    }
  }
  const parts = []
  for (const block of merged) {
    if (block.length <= max) { parts.push(block); continue }
    if (block.trimStart().startsWith('```')) { parts.push(...splitFence(block, max)); continue }
    if (/^\s*\|/.test(block)) { parts.push(...splitTable(block, max)); continue }
    parts.push(...splitProse(block, max))
  }
  if (parts.length <= 1) return parts
  const width = `(${parts.length}/${parts.length}) `.length
  return parts.map((part, index) => {
    const isStructured = part.trimStart().startsWith('```') || /^\s*\|/.test(part)
    return isStructured ? part : `(${index + 1}/${parts.length}) `.padEnd(width, ' ').trimEnd() + ' ' + part
  })
}

function splitFence (block, max) {
  const lines = block.split('\n')
  const open = lines[0]
  const lang = open.replace(/^```/, '').trim()
  const close = '```'
  const inner = lines.slice(1, lines[lines.length - 1].trim() === close ? -1 : undefined).join('\n')
  const overhead = open.length + close.length + 2
  const budget = Math.max(100, max - overhead)
  const chunks = []
  let buffer = ''
  for (const line of inner.split('\n')) {
    if ((buffer + '\n' + line).length > budget && buffer) { chunks.push(buffer); buffer = '' }
    if (line.length > budget) {
      for (let i = 0; i < line.length; i += budget) chunks.push(line.slice(i, i + budget))
      continue
    }
    buffer = buffer ? `${buffer}\n${line}` : line
  }
  if (buffer) chunks.push(buffer)
  return chunks.map((chunk) => `${lang ? '```' + lang : '```'}\n${chunk}\n${close}`)
}

function splitTable (block, max) {
  const lines = block.split('\n')
  const header = lines.slice(0, 2)
  const rows = lines.slice(2)
  const overhead = header.join('\n').length + 1
  const budget = Math.max(100, max - overhead)
  const chunks = []
  let buffer = []
  let size = 0
  for (const row of rows) {
    if (size + row.length + 1 > budget && buffer.length) {
      chunks.push([...header, ...buffer].join('\n'))
      buffer = []
      size = 0
    }
    buffer.push(row)
    size += row.length + 1
  }
  if (buffer.length) chunks.push([...header, ...buffer].join('\n'))
  return chunks.length ? chunks : [block]
}

function splitProse (block, max) {
  const chunks = []
  let rest = block
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = Math.max(rest.lastIndexOf('。', max), rest.lastIndexOf('！', max), rest.lastIndexOf('？', max), rest.lastIndexOf('. ', max))
    if (cut < max * 0.5) cut = max
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) chunks.push(rest)
  return chunks
}

function emptyJournal () {
  return { version: 1, entries: {} }
}

/**
 * 交付日志：每个 requestId 一条，记录分片与 offset 与三态。
 * state: waiting（已提交未发送）| sending | ready（待补发）| sent | unknown | rejected | blocked
 */
export class DeliveryJournal {
  constructor ({ stateDir, log }) {
    this.file = join(stateDir, 'deliveries.json')
    this.log = log || (() => {})
    this.data = emptyJournal()
  }

  load () {
    ensurePrivateDir(join(this.file, '..'))
    const { value, corrupt } = readJsonFile(this.file, null)
    if (corrupt) this.log('[delivery] deliveries.json 损坏，已备份并回退空日志')
    if (value && typeof value === 'object' && value.entries && typeof value.entries === 'object') {
      this.data = { version: 1, entries: {} }
      for (const [id, entry] of Object.entries(value.entries)) {
        if (!entry || typeof entry !== 'object') continue
        // 上次进程退出时还在 sending 的，一律降级为 unknown（可能已发出）
        const state = entry.state === 'sending' ? 'unknown' : entry.state
        this.data.entries[id] = { ...entry, state }
      }
    }
    this.prune()
    return this.data
  }

  save () {
    writeJsonAtomic(this.file, this.data)
  }

  prune (now = Date.now()) {
    const entries = Object.entries(this.data.entries)
    let changed = false
    for (const [id, entry] of entries) {
      const age = now - (Number(entry.updatedAt) || 0)
      const terminal = ['sent', 'rejected', 'blocked', 'unknown'].includes(entry.state)
      const expired = age > JOURNAL_TTL_MS
      const overflow = entries.length > JOURNAL_LIMIT && terminal
      if (expired || overflow) {
        delete this.data.entries[id]
        changed = true
      }
    }
    if (changed) this.save()
  }

  begin ({ requestId, accountId, chatId, sessionId, parts }) {
    const now = Date.now()
    this.data.entries[requestId] = {
      requestId,
      accountId,
      chatId,
      sessionId,
      parts,
      offset: 0,
      state: parts.length ? 'waiting' : 'sent',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    }
    this.prune()
    this.save()
    return this.data.entries[requestId]
  }

  get (requestId) {
    return this.data.entries[requestId]
  }

  /** 记录「第 index 片已送达」并推进 offset。 */
  markDelivered (requestId, index) {
    const entry = this.data.entries[requestId]
    if (!entry) return
    entry.offset = Math.max(entry.offset || 0, index + 1)
    entry.attempts = (entry.attempts || 0) + 1
    entry.updatedAt = Date.now()
    entry.state = entry.offset >= entry.parts.length ? 'sent' : 'sending'
    this.save()
  }

  finish (requestId, state) {
    const entry = this.data.entries[requestId]
    if (!entry) return
    entry.state = state
    entry.updatedAt = Date.now()
    this.save()
  }

  ready () {
    return Object.values(this.data.entries).filter((entry) => entry.state === 'waiting' || entry.state === 'ready')
  }

  block (accountId) {
    let changed = false
    for (const entry of Object.values(this.data.entries)) {
      if (entry.accountId === accountId && (entry.state === 'waiting' || entry.state === 'ready' || entry.state === 'sending')) {
        entry.state = 'blocked'
        entry.updatedAt = Date.now()
        changed = true
      }
    }
    if (changed) this.save()
  }
}

/** 逐片发送并维护 journal；返回三态结果。 */
export class Deliverer {
  constructor ({ journal, log, retryDelaysMs = SEND_RETRY_DELAYS_MS, budgetMs = SEND_RETRY_BUDGET_MS }) {
    this.journal = journal
    this.log = log || (() => {})
    this.retryDelaysMs = retryDelaysMs
    this.budgetMs = budgetMs
  }

  /**
   * @param {{ adapter: import('../channels/contract.js').ChannelAdapter, chatId: string, text: string, requestId: string, accountId: string, sessionId: string, signal?: AbortSignal }} input
   * @returns {Promise<{ outcome: 'sent' | 'rejected' | 'unknown' | 'unavailable', sentParts: number }>}
   */
  async deliver ({ adapter, chatId, text, requestId, accountId, sessionId, signal }) {
    const parts = splitText(text, adapter.maxMessageLength)
    const entry = this.journal.begin({ requestId, accountId, chatId, sessionId, parts })
    if (!parts.length) return { outcome: 'sent', sentParts: 0 }
    return await this.sendFrom({ adapter, chatId, entry, signal })
  }

  async sendFrom ({ adapter, chatId, entry, signal }) {
    const deadline = Date.now() + this.budgetMs
    let lastError = null
    for (let index = entry.offset || 0; index < entry.parts.length; index += 1) {
      const part = entry.parts[index]
      let sent = false
      for (const delay of this.retryDelaysMs) {
        if (signal?.aborted) return { outcome: 'unknown', sentParts: index }
        if (Date.now() > deadline) break
        if (delay > 0) {
          const wait = Math.min(delay, Math.max(0, deadline - Date.now()))
          await new Promise((resolve) => setTimeout(resolve, wait))
          if (signal?.aborted) return { outcome: 'unknown', sentParts: index }
        }
        try {
          await adapter.send(chatId, part)
          sent = true
          break
        } catch (error) {
          lastError = error
          if (!isDefiniteSendFailure(error)) {
            // 送达未知：绝不自动重发，记录后交给用户 /delivery retry
            this.journal.finish(entry.requestId, 'unknown')
            this.log(`[delivery] ${entry.requestId} 第 ${index + 1} 片送达未知：${error instanceof Error ? error.message : String(error)}`)
            return { outcome: 'unknown', sentParts: index }
          }
          const retryAfter = Number(error?.retryAfterMs) || 0
          if (retryAfter > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfter, 5000)))
        }
      }
      if (!sent) {
        this.journal.finish(entry.requestId, 'rejected')
        this.log(`[delivery] ${entry.requestId} 第 ${index + 1} 片被明确拒收：${lastError instanceof Error ? lastError.message : String(lastError)}`)
        return { outcome: 'rejected', sentParts: index }
      }
      this.journal.markDelivered(entry.requestId, index)
    }
    return { outcome: 'sent', sentParts: entry.parts.length }
  }

  /** 断线/重启后的补发：只处理 waiting/ready，绝不处理 unknown。 */
  async recover ({ adapterFor, isOnline, isValid, log } = {}) {
    const entries = this.journal.ready()
    let recovered = 0
    for (const entry of entries.slice(0, 20)) {
      if (typeof isValid === 'function' && !isValid(entry)) {
        this.journal.finish(entry.requestId, 'blocked')
        continue
      }
      if (typeof isOnline === 'function' && !isOnline(entry.accountId)) continue
      const adapter = typeof adapterFor === 'function' ? adapterFor(entry.accountId) : undefined
      if (!adapter) continue
      if (typeof adapter.canDeliverDeferred === 'function' && !adapter.canDeliverDeferred()) continue
      entry.state = 'sending'
      this.journal.save()
      const result = await this.sendFrom({ adapter, chatId: entry.chatId, entry })
      if (result.outcome === 'sent') {
        recovered += 1
        this.log(`[delivery] 补发成功 ${entry.requestId}`)
      } else {
        this.journal.finish(entry.requestId, result.outcome === 'rejected' ? 'rejected' : result.outcome === 'unknown' ? 'unknown' : 'blocked')
      }
    }
    if (recovered && typeof log === 'function') log(`[delivery] 本轮补发 ${recovered} 条`)
    return recovered
  }
}

export { DeliveryRejected, DeliveryUnavailable, isDefiniteSendFailure }
