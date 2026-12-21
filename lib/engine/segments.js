// dsh-im · 分段回复
// 把一条助手回复按「独占一行」的分隔标记切成多条短消息；围栏代码块里的同名标记不算分隔符。

export const DEFAULT_SEGMENT_MARKER = '<<<MSG>>>'
export const DEFAULT_SEGMENT_DELAY_MIN_SECS = 1
export const DEFAULT_SEGMENT_DELAY_MAX_SECS = 2

/** 在 [minMs, maxMs] 内取随机间隔；区间够宽时按整秒取值。 */
export function randomSegmentDelay (minMs, maxMs, random = Math.random) {
  const min = Math.max(0, Math.round(minMs))
  const max = Math.max(min, Math.round(maxMs))
  if (max === min) return min
  const step = max - min >= 1000 ? 1000 : 1
  const steps = Math.floor((max - min) / step) + 1
  const draw = random()
  const offset = Number.isFinite(draw) ? Math.min(Math.max(draw, 0), 0.999999) : 0
  return min + Math.floor(offset * steps) * step
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/
const fenceOf = (line) => FENCE.exec(line)?.[1]

function closesFence (line, marker) {
  const found = fenceOf(line)
  return found !== undefined && found[0] === marker[0] && found.length >= marker.length && line.trim() === found
}

/** 按标记切分正文；没有标记（或标记都在代码块里）时返回单条原文。 */
export function splitSegments (text, marker = DEFAULT_SEGMENT_MARKER) {
  const target = String(marker || '').trim()
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim()
  if (!normalized) return []
  if (!target) return [normalized]
  const parts = [[]]
  let fence
  for (const line of normalized.split('\n')) {
    if (fence) {
      if (closesFence(line, fence)) fence = undefined
      parts[parts.length - 1].push(line)
      continue
    }
    const opening = fenceOf(line)
    if (opening) { fence = opening; parts[parts.length - 1].push(line); continue }
    if (line.trim() === target) { parts.push([]); continue }
    parts[parts.length - 1].push(line)
  }
  const segments = parts.map((part) => part.join('\n').trim()).filter((part) => part.length > 0)
  return segments.length > 0 ? segments : [normalized]
}
