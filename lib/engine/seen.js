// dsh-im · 消息去重
//
// 先写后处理（宁可少跑一次，也不重复执行）；保留最近 2000 条，落 seen.json。
import { join } from 'node:path'
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../store.js'

const LIMIT = 2000

export class SeenStore {
  constructor ({ stateDir, log }) {
    this.file = join(stateDir, 'seen.json')
    this.log = log || (() => {})
    /** @type {Set<string>} */
    this.ids = new Set()
  }

  load () {
    ensurePrivateDir(join(this.file, '..'))
    const { value, corrupt } = readJsonFile(this.file, null)
    if (corrupt) this.log('[seen] seen.json 损坏，已备份并重建')
    if (value && Array.isArray(value.ids)) {
      for (const id of value.ids) if (typeof id === 'string' && id) this.ids.add(id)
    }
    return this
  }

  /** @returns {boolean} true = 已存在（应丢弃） */
  has (key) {
    return this.ids.has(key)
  }

  /** 写入并返回是否存在过。 */
  add (key) {
    if (!key) return false
    const existed = this.ids.has(key)
    if (!existed) {
      this.ids.add(key)
      while (this.ids.size > LIMIT) {
        const first = this.ids.values().next().value
        this.ids.delete(first)
      }
      this.save()
    }
    return existed
  }

  save () {
    ensurePrivateDir(join(this.file, '..'))
    writeJsonAtomic(this.file, { version: 1, ids: [...this.ids] })
  }
}
