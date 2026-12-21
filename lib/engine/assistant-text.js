// dsh-im · 助手正文提取
// 只发送最终回复（skipInterimText）时，带工具调用的过渡叙述（「正在检查…」）不投递；
// 支持 NO_REPLY 静默协议（单独 NO_REPLY 不回复，尾部 NO_REPLY 剥除）。

const SILENT_RE = /^\s*(?:<<<)?NO_REPLY(?:>>>)?\s*$/i
const TRAILING_SILENT_RE = /\s+(?:<<<)?NO_REPLY(?:>>>)?\s*$/i

const TERMINAL_SHAPE_RE = /(?:完成|成功|失败|通过|完毕|就绪|搞定|弄好|好了|正常|无异常|已\s*(?:重启|修复|更新|部署|处理|生成|投递|改好|提交|发布|安装|配置|上传|保存|删除|清理|回滚|上线)|(?:^|[.\s])(?:done|completed?|success|successful|finished|fixed)\b)/i
const TERMINAL_WORD_ONLY_RE = /^(?:ok|okay|done|completed?|success|finished|fixed)[.!\s]*$/i
const CONCLUSION_MARKER_RE = /^(?:建议|请|需要|注意|说明|结论|原因|结果|总览|清单)[：:，,]?/
const AFFIRMATION_RE = /^(?:可以|正常|没问题|好的|收到|是的|对的)[。！!.\s]*$/i
const STRONG_LEAD_RE = /^(?:准备|正在|我先|我们|接下来|然后|稍等|马上|开始|待我|先看|先查|先读|let me|i'?ll|i will|i'?m|now\b|checking|reading|looking|searching|running|analy[sz]ing|trying|working)/i
const WEAK_LEAD_RE = /^(?:检查|查询|读取|调用|执行|查看|看一下|看下|搜索|检索|分析|尝试|first,|ok[,.]|okay[,.]|sure[,.])/i
const FOLLOWUP_RE = /(?:然后再|然后会|稍后|下一步|之后再|再决定|再看看|待我)/

function hasDataSignal (text) {
  if (/[\d:/\\]/.test(text)) return true
  if (!/[一二三四五六七八九十百千万两]/.test(text)) return false
  return !/^第[一二三四五六七八九十百千万\d]+(?:步|项|条|个|次|轮|阶段|部分|批)/.test(text)
}

/** 带工具调用的消息里，这段文字是不是「过渡叙述」。 */
export function isInterimPreamble (text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return true
  if (trimmed.includes('\n')) return false
  if (/(?:^|\s)(?:#{1,6}\s|[-*+]\s|\d+\.\s|```|>|\|)/.test(trimmed)) return false
  if (STRONG_LEAD_RE.test(trimmed)) return true
  if (TERMINAL_WORD_ONLY_RE.test(trimmed)) return false
  if (TERMINAL_SHAPE_RE.test(trimmed)) return false
  if (AFFIRMATION_RE.test(trimmed)) return false
  if (CONCLUSION_MARKER_RE.test(trimmed)) return false
  if (WEAK_LEAD_RE.test(trimmed)) return true
  if (FOLLOWUP_RE.test(trimmed)) return true
  if (trimmed.length < 20) return !hasDataSignal(trimmed)
  return false
}

/** 提取可投递正文：undefined = 主动抑制（过渡叙述），'' = 无正文/静默。 */
export function assistantText (content, skipInterimText = false) {
  const blocks = Array.isArray(content) ? content : []
  const hasToolCall = blocks.some((block) => block && block.type === 'tool-call')
  const raw = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
  if (skipInterimText && hasToolCall && isInterimPreamble(raw)) return undefined
  if (SILENT_RE.test(raw)) return ''
  if (TRAILING_SILENT_RE.test(raw)) return raw.replace(TRAILING_SILENT_RE, '').trim()
  return raw
}
