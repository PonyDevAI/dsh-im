// dsh-im · IM 侧回复文案（Host 侧，与浏览器 i18n 字典相互独立）
//
// IM 里的语言暂时跟随宿主默认（中文）；后续里程碑再按 DSH locale 切换。
// 这里集中放文案，避免散落在命令/审批/引擎逻辑里。
// 约定：宿主原始错误只允许输出脱敏 + 截断后的 message，不拼路径/凭据。

function oneLine (value, max = 80) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function code (value) {
  return '`' + String(value ?? '').replace(/`/g, '') + '`'
}

export function helpText ({ commands = [], hostCommands = [], account }) {
  const lines = [
    '已连接本机 DeepSeek Harness，直接发文字即可下任务。',
    '',
    '**会话**',
    '/new（或 /clear）— 新开会话，旧会话保留',
    '/sessions — 列出最近会话',
    '/session <序号|ID> — 接续指定会话',
    '/status — 当前会话/任务状态',
    '/stop — 停止当前任务',
    '/id — 显示聊天/用户/会话 id',
    '',
    '**工作区与模型**',
    '/workspaces — 列出工作区',
    '/workspace <序号|路径> — 在该工作区新建会话',
    '/models — 列出可选模型',
    '/model <序号|provider/model> — 切换模型',
    '/reasoning [档位] — 查看/设置推理强度',
    '',
    '**其它**',
    '/menu — 带按钮的操作菜单',
    '/rename <新标题> — 重命名当前会话',
    '/fork — 分叉当前会话并切过去',
    '/mute（/unmute）— 静音/恢复本聊天输出',
    '/unbind — 解除本聊天与当前会话的绑定',
    '/history — 最近几条对话',
    '/export — 导出当前会话 ZIP 并发回聊天',
    '/delivery [retry <id>] — 查看/重试未送达结果',
    '/help — 显示本说明',
    '',
    `账号：${account?.label || account?.id || '—'}`,
  ]
  if (hostCommands.length) lines.push(`宿主命令：${hostCommands.map((item) => '/' + item).join(' ')}（直接发送即可）`)
  lines.push('', '群里需要 @ 机器人；私聊首次使用需要在网页「设置 → IM」里批准。')
  return lines.join('\n')
}

export function statusText ({ record, account, running }) {
  return [
    `会话：${record?.sessionId || '（尚未建立，发一条消息即可创建）'}`,
    `标题：${record?.title || '—'}`,
    `工作区：${record?.cwd || account?.cwd || '—'}`,
    `模型：${account?.assistant?.provider || '宿主默认'}${account?.assistant?.model ? '/' + account.assistant.model : ''}`,
    `状态：${running ? '运行中' : '空闲'}`,
  ].join('\n')
}

export function idText ({ accountId, kind, chatId, userId, sessionId }) {
  return [
    `账号：${accountId}`,
    `会话键：${kind}:${chatId}`,
    `userId：${userId || '（渠道未提供）'}`,
    `sessionId：${sessionId || '（尚未建立）'}`,
  ].join('\n')
}

export function sessionsList (items) {
  const lines = ['最近会话：', '']
  items.forEach((item, index) => {
    const title = item.projections?.values?.title || item.title || item.sessionId
    const flags = [item.running ? '运行中' : '', item.cwd ? oneLine(item.cwd, 40) : ''].filter(Boolean).join(' · ')
    lines.push(`${index + 1}. ${oneLine(title, 40)}${flags ? `（${flags}）` : ''}`)
  })
  lines.push('', '接续：/session 序号 或 /session <完整 ID>')
  return lines.join('\n')
}

export function workspacesList (items) {
  const lines = ['工作区：', '']
  items.forEach((item, index) => {
    lines.push(`${index + 1}. ${oneLine(item.title || item.path, 60)}`)
    if (item.title && item.path) lines.push(`   ${oneLine(item.path, 80)}`)
  })
  lines.push('', '在新工作区开新会话：/workspace 序号 或 /workspace <路径>')
  return lines.join('\n')
}

export function modelsList (flat, current) {
  const lines = ['可选模型：', '']
  flat.forEach((item, index) => {
    const reasoning = item.model.reasoning?.efforts?.length ? ` · 推理 ${item.model.reasoning.efforts.map((effort) => effort.id).join('/')}` : ''
    lines.push(`${index + 1}. ${code(`${item.provider}/${item.model.id}`)}${reasoning}`)
  })
  if (current?.provider) lines.splice(1, 0, `当前：${code(`${current.provider}/${current.model}`)}${current.reasoningEffort ? ` · ${current.reasoningEffort}` : ''}`)
  lines.push('', '切换：/model 序号 或 /model provider/model')
  return lines.join('\n')
}

export function reasoningStatus ({ current, model }) {
  const efforts = (model?.reasoning?.efforts || []).map((effort) => effort.id)
  return [
    `当前模型：${code(`${current?.provider || '?'}/${current?.model || '?'}`)}`,
    `推理强度：${current?.reasoningEffort || model?.reasoning?.defaultEffort || '默认'}`,
    efforts.length ? `可选：${efforts.join(' / ')}` : '该模型没有可选推理档位。',
    efforts.length ? '设置：/reasoning <档位>' : '',
  ].filter(Boolean).join('\n')
}

export function approvalPrompt ({ toolName, reason }) {
  const lines = [`请求执行工具：${oneLine(toolName || '未知工具', 60)}`]
  if (reason) lines.push(`原因：${oneLine(reason, 200)}`)
  lines.push('', '点按钮，或回复「批准 / 拒绝」。5 分钟内有效。')
  return lines.join('\n')
}

export function questionPrompt ({ index, total, question, detail, options, multiSelect }) {
  const lines = [`问题 ${index}/${total}：${oneLine(question, 300)}`]
  if (detail) lines.push(oneLine(detail, 500))
  if (options?.length) {
    lines.push('')
    options.forEach((option, i) => {
      lines.push(`${i + 1}. ${oneLine(option.label, 60)}${option.description ? ` — ${oneLine(option.description, 80)}` : ''}`)
    })
    lines.push('', multiSelect ? '可多选：回复序号并用逗号分隔（如 1,3），也可直接回自定义答案。' : '点按钮、回复序号，或直接回自定义答案。')
  } else {
    lines.push('', '直接回复你的答案。')
  }
  return lines.join('\n')
}

export function choicePrompt ({ text, choices }) {
  return `${text}\n\n${choices.map((choice, i) => `${i + 1}. ${choice}`).join('\n')}`
}

export const notices = {
  unknownCommand: (name) => `未知命令 /${name}。发送 /help 查看可用命令。`,
  commandDisabled: '当前聊天类型已关闭命令（可在网页「设置 → IM」里打开）。',
  notAuthorized: (pending) => pending
    ? '已记录你的访问申请，请在 DSH 网页「设置 → IM」里批准后再试。'
    : '当前账号只接受已批准用户私聊；请联系管理员在 DSH 网页批准。',
  mediaUnsupported: '当前版本暂不支持该媒体类型（图片已支持，文件在 M2）；请先发文字描述。',
  mediaTooMany: '一次最多 4 张图片，请分开发送。',
  newSession: (sessionId) => `已新开会话：${code(sessionId)}\n旧会话仍然保留，网页「任务 / IM 频道」里可以找到。`,
  stopRequested: '已请求停止当前任务。',
  stopIdle: '当前没有正在执行的任务。',
  needSession: '当前聊天还没有会话：先发一条消息或 /new。',
  usage: (hint) => `用法：${hint}`,
  serviceMissing: (name) => `当前 Host 未提供 ${name} 服务，该命令不可用（可能需要升级 DSH）。`,
  commandFailed: (message) => `操作失败：${oneLine(message, 160)}`,
  noSessions: '宿主还没有会话。',
  noWorkspaces: '宿主还没有登记任何工作区。',
  noModels: '宿主没有返回可用模型。',
  sessionNotFound: (input) => `找不到会话：${oneLine(input, 60)}（用 /sessions 查看列表）。`,
  sessionAlreadyBound: '当前聊天已经在这个会话里。',
  sessionInUse: (sessionId) => `会话 ${code(sessionId)} 已被另一个聊天绑定，先在那个聊天里 /unbind 或 /new 后再试。`,
  sessionSwitched: (sessionId, title) => `已接续会话：${code(sessionId)}${title ? `（${oneLine(title, 40)}）` : ''}`,
  workspaceNotFound: (input) => `找不到工作区：${oneLine(input, 60)}（用 /workspaces 查看列表）。`,
  workspaceSwitched: (path, sessionId) => `已在新工作区新建会话：${oneLine(path, 80)}\nsessionId：${code(sessionId)}`,
  modelNotFound: (input) => `找不到模型：${oneLine(input, 60)}（用 /models 查看列表）。`,
  modelSwitched: (provider, model) => `已切换模型：${code(`${provider}/${model}`)}`,
  reasoningUnknown: (value, efforts) => `未知推理档位：${oneLine(value, 30)}${efforts.length ? `（可选：${efforts.join(' / ')}）` : ''}`,
  reasoningSwitched: (value) => `已设置推理强度：${oneLine(value, 20)}`,
  deliveryEmpty: '最近没有待补发的投递记录。',
  deliveryList: (rows) => ['最近交付记录：', ...rows, '', '重试：/delivery retry <记录ID>（可能重复，请以实际收到为准）'].join('\n'),
  deliveryRetried: (id) => `已请求补发 ${oneLine(id, 20)}（可能重复，请以实际收到为准）。`,
  staleChoice: '这个按钮已失效，请重新发送命令。',
  wrongUserInteraction: '只有发起这条任务的用户可以回答。',
  interactionNotReady: '提示还在发送，请稍等再回复。',
  approvalInvalid: '没看懂：回复「批准」放行一次，或「拒绝」取消。',
  questionInvalid: '没看懂，请按提示回复序号/选项文字，或直接回自定义答案。',
  rateLimited: '消息太频繁了，请稍后再发（每分钟上限见「设置 → IM」）。',
  dailyQuota: (limit) => `今天这个账号的自动执行次数已达到上限（${limit} 次），请明天再试或在「设置 → IM」里调整。`,
  fileUnsupported: '当前渠道或 Host 不支持文件发送，请在网页 Chat 中处理。',
  exportFallback: '会话未能导出或发送。请在网页 Chat 中打开这条会话执行 /export 下载 ZIP。',
  exportTooLarge: '会话 ZIP 超过 32 MiB，未发送。请在网页 Chat 中执行 /export 下载。',
  exportDone: '会话已导出，ZIP 文件已发送。',
  renamed: (title) => `已重命名当前会话：${oneLine(title, 40)}`,
  forked: (sessionId) => `已分叉并切换到新会话：${code(sessionId)}`,
  muted: '已静音：这个聊天不再接收该会话的输出（绑定保留）。',
  unmuted: '已恢复：这个聊天会继续接收该会话的输出。',
  unbound: '已解除本聊天与当前会话的绑定；历史仍保留，可用 /session 重新接续。',
  historyEmpty: '当前会话还没有可显示的历史。',
  historyList: (rows) => ['最近的对话：', '', ...rows].join('\n'),
  genericError: '操作失败，请查看本机日志（dsh-im 日志不带凭据）。',
  questionTimedOut: '该问题已超时，无需回复。',
  questionCancelled: '该问题已取消，无需回复。',
  approvalTimedOut: '审批已超时，这次未执行。还要的话请重新说明。',
  approvalCancelled: '该审批已取消，无需回复。',
  sessionArchived: '当前会话已归档或被回退替代，消息没有提交。请发送 /sessions 选择其他会话，或发送 /new 开始新会话；也可以在网页恢复该会话后重试。',
  maxTokens: '本次处理已达到输出长度上限，已返回的内容保留。可发送「继续」接续生成。',
}
