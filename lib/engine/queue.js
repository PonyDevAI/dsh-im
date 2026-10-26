// dsh-im · 并发原语：按 key 串行 + 合并窗口
//
// - KeyedSerialQueue：同一 key 严格串行，不同 key 并行（聊天内有序、聊天间并行）
// - MergeWindow：同一聊天连续多段消息合并成一条注入；窗口默认 3s（可配 1–10s）

/** 同 key 串行队列。任务抛错不会阻塞后续任务。 */
export class KeyedSerialQueue {
  constructor () {
    /** @type {Map<string, Promise<void>>} */
    this.chains = new Map()
  }

  /**
   * @template T
   * @param {string} key
   * @param {() => Promise<T> | T} task
   * @returns {Promise<T>}
   */
  run (key, task) {
    const previous = this.chains.get(key) || Promise.resolve()
    const next = previous.then(() => task())
    // 链尾只关心完成，不传播拒绝（否则后续任务会被前一个失败拖死）
    const tail = next.then(() => undefined, () => undefined)
    this.chains.set(key, tail)
    tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key)
    })
    return next
  }

  async idle () {
    await Promise.all([...this.chains.values()])
  }
}

/**
 * 合并窗口：ingest 之后 timeoutMs 内没有新消息就 flush；期间的新消息追加到同一条。
 * 只处理纯文本（媒体/命令由 engine 直接走，不进窗口）。
 */
export class MergeWindow {
  /**
   * @param {{ timeoutMs: number, onFlush: (key: string, items: Array<{ text: string }>) => void | Promise<void>, log?: (line: string) => void }} options
   */
  constructor ({ timeoutMs, onFlush, log }) {
    this.timeoutMs = Math.max(500, Math.min(10_000, Number(timeoutMs) || 3000))
    this.onFlush = onFlush
    this.log = log || (() => {})
    /** @type {Map<string, { items: Array<{ text: string }>, timer: NodeJS.Timeout }>} */
    this.buffers = new Map()
    this.disposed = false
  }

  /** 追加一段文本，返回 'buffered'。 */
  ingest (key, item) {
    if (this.disposed) return 'disposed'
    const existing = this.buffers.get(key)
    if (existing) {
      existing.items.push(item)
      this.rearm(key, existing)
      return 'buffered'
    }
    const entry = { items: [item], timer: null }
    this.buffers.set(key, entry)
    this.rearm(key, entry)
    return 'buffered'
  }

  rearm (key, entry) {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => { void this.flush(key) }, this.timeoutMs)
    if (typeof entry.timer.unref === 'function') entry.timer.unref()
  }

  /** 立即 flush（例如收到命令前先把待合并文本处理掉）。 */
  async flush (key) {
    const entry = this.buffers.get(key)
    if (!entry) return
    this.buffers.delete(key)
    if (entry.timer) clearTimeout(entry.timer)
    const items = entry.items
    if (!items.length) return
    try {
      await this.onFlush(key, items)
    } catch (error) {
      this.log(`[merge] flush 失败 ${key}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  has (key) {
    return this.buffers.has(key)
  }

  cancel (key) {
    const entry = this.buffers.get(key)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.buffers.delete(key)
  }

  dispose () {
    this.disposed = true
    for (const [key] of this.buffers) this.cancel(key)
  }
}
