// dsh-im · IM 侧回复文案（Host 侧，与浏览器 i18n 字典相互独立）
//
// IM 里的语言暂时跟随宿主默认（中文）；后续里程碑再按 DSH locale 切换。
// 这里集中放文案，避免散落在命令/审批/引擎逻辑里。

export function helpText ({ commands = [], hostCommands = [], account }) {
  const lines = [
    'IM 助理已连接本机 DeepSeek Harness，直接发文字即可下任务。',
    '',
    '**会话**',
    '/new（或 /clear）— 新开一个会话，旧会话保留',
    '/status — 查看当前会话',
    '/stop — 停止当前任务',
    '/id — 显示聊天/用户/会话 id（配白名单用）',
    '/help — 显示本说明',
    '',
    '**说明**',
    `账号：${account?.label || account?.id || '—'}`,
  ]
  if (commands.length) lines.push(`本机命令：${commands.map((c) => '/' + c).join(' ')}`)
  if (hostCommands.length) lines.push(`宿主命令：${hostCommands.map((c) => '/' + c).join(' ')}（直接发送即可）`)
  lines.push('', '群里需要 @ 机器人；私聊首次使用需要在网页「设置 → IM 助理」里批准。')
  return lines.join('\n')
}

export function statusText ({ record, account, running, queueCount }) {
  const lines = [
    `会话：${record?.sessionId || '（尚未建立，发一条消息即可创建）'}`,
    `标题：${record?.title || '—'}`,
    `工作区：${record?.cwd || account?.cwd || '—'}`,
    `模型：${account?.assistant?.provider || '宿主默认'}${account?.assistant?.model ? '/' + account.assistant.model : ''}`,
    `状态：${running ? '运行中' : '空闲'}${queueCount ? ` · 排队 ${queueCount} 条` : ''}`,
  ]
  return lines.join('\n')
}

export function idText ({ accountId, kind, chatId, userId, sessionId }) {
  return [
    `账号：${accountId}`,
    `会话键：${kind}:${chatId}`,
    `userId：${userId || '（渠道未提供）'}`,
    `sessionId：${sessionId || '（尚未建立）'}`,
  ].join('\n')
}

export function approvalPrompt ({ toolName, reason }) {
  const lines = [`请求执行工具：${toolName || '未知工具'}`]
  if (reason) lines.push(`原因：${reason}`)
  lines.push('', '回复「批准 / 同意」放行一次；回复「拒绝」取消。5 分钟内有效。')
  return lines.join('\n')
}

export function questionPrompt ({ index, total, question, detail, options, multiSelect }) {
  const lines = [`问题 ${index}/${total}：${question}`]
  if (detail) lines.push(detail)
  if (options?.length) {
    lines.push('')
    options.forEach((option, i) => {
      lines.push(`${i + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`)
    })
    lines.push('', multiSelect ? '可多选：回复序号并用逗号分隔（如 1,3），也可直接回自定义答案。' : '回复序号或选项文字；也可以直接回自定义答案。')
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
  commandDisabled: '当前聊天类型已关闭命令（可在网页「设置 → IM 助理」里打开）。',
  notAuthorized: (pending) => pending
    ? '已记录你的访问申请，请在 DSH 网页「设置 → IM 助理」里批准后再试。'
    : '当前账号只接受已批准用户私聊；请联系管理员在 DSH 网页批准。',
  mediaUnsupported: '当前版本暂不支持图片/文件输入（计划在 M1/M2 支持）；请先发文字描述。',
  newSession: (sessionId) => `已新开会话：${sessionId}。\n旧会话仍然保留，网页「任务 / IM 频道」里可以找到。`,
  stopRequested: '已请求停止当前任务。',
  stopIdle: '当前没有正在执行的任务。',
  deliveryEmpty: '最近没有待补发的投递记录。',
  deliveryList: (rows) => ['最近交付记录：', ...rows].join('\n'),
  deliveryRetried: (id) => `已请求补发 ${id}（可能重复，请以实际收到为准）。`,
  genericError: '操作失败，请查看本机日志（dsh-im 日志不带凭据）。',
}
