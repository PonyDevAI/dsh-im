// dsh-im · Client 半区（手写 ModuleLoader bundle，无构建步骤、零运行时依赖）
// - 设置 → IM：平台卡、账号、待批准私聊、默认设置
// - 主栏 IM 频道：按平台分组的 IM 会话，点击打开对应会话
// - 侧栏全局面板图标（sidebar.panellist）+ 会话行前置徽标（sidebar.session.row.leading）
// - 数据只来自同源 HTTP 契约：POST /im { endpoint, payload }；写操作带 x-dsh-im-client: 1
// - 安全：凭据只在添加账号表单里短暂存在，不写 console / 非必要存储；localStorage 只记上次编辑的账号 id
window.__ModuleLoader__.load({
  id: '@ponydev/dsh-im',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const NS = 'dsh-im'

    // ---------------------------------------------------------------- 常量
    const CHANNEL_ORDER = ['feishu', 'lark', 'dingtalk', 'wecom', 'weixin', 'qq', 'telegram', 'discord', 'slack']
    // 会话行徽标用的平台首字母（ASCII，避免在 16px 方块里塞多字）。
    const PLATFORM_MARKS = {
      telegram: 'T',
      feishu: 'F',
      lark: 'L',
      dingtalk: 'K',
      wecom: 'W',
      weixin: 'X',
      qq: 'Q',
      discord: 'D',
      slack: 'S',
    }
    const SEND_MODE_VALUES = ['queue', 'steer']
    const PRIVATE_ACCESS_VALUES = ['approved', 'all']
    const WRITE_ENDPOINTS = new Set([
      'account.create',
      'account.settings',
      'account.label',
      'account.receive',
      'account.reconnect',
      'account.remove',
      'account.approve',
      'account.deny',
      'defaults.set',
      'session.rename',
      'session.remove',
      'delivery.retry',
      'qr.start',
      'qr.cancel',
    ])
    const POLL_BASE_MS = 4000
    const POLL_MAX_MS = 60000
    const LAST_ACCOUNT_KEY = 'dsh-im.lastAccount'

    // ---------------------------------------------------------------- i18n
    const zh = {
      'settings.label': 'IM',
      'settings.title': 'IM',
      'settings.desc': '把 Telegram、飞书等即时通讯接到本机 DSH：在聊天里下任务、收回复、批工具、答问题。',
      'platforms.title': '平台',
      'platforms.desc': '已实现的平台可以直接添加账号；尚未实现的平台先保留入口。',
      'platforms.accounts': '{n} 个账号',
      'platforms.online': '{n} 在线',
      'platforms.soon': '即将支持',
      'platforms.soonHint': '该平台的适配器尚未实现，计划在后续里程碑支持。',
      'platforms.add': '添加账号',
      'platforms.empty': '宿主没有返回平台列表。',
      'accounts.title': '账号',
      'accounts.empty': '还没有账号，先在上方选择平台添加。',
      'accounts.assistant': '模型：{provider} / {model}',
      'accounts.cwd': '工作区：{cwd}',
      'pending.title': '待批准的私聊',
      'pending.desc': '开启「私聊需批准」后，新的私聊会先出现在这里等你批准。',
      'pending.from': '来自 {who}',
      'pending.approve': '批准',
      'pending.deny': '拒绝',
      'defaults.title': '默认设置',
      'defaults.desc': '新建账号沿用这些值；留空表示继承全局默认。',
      'defaults.provider': '模型供应商',
      'defaults.model': '模型',
      'defaults.reasoningEffort': '推理强度',
      'defaults.cwd': '工作区',
      'defaults.permission': '权限',
      'defaults.agentPreset': 'Agent 预设',
      'defaults.sendMode': '发送模式',
      'defaults.privateAccess': '私聊准入',
      'defaults.commandDm': '私聊命令',
      'defaults.commandGroup': '群聊命令',
      'defaults.commandDmHint': '允许在私聊里执行斜杠命令。',
      'defaults.commandGroupHint': '允许在群聊里执行斜杠命令。',
      'option.sendQueue': '排队（等当前回合结束）',
      'option.sendSteer': '插入（立即引导当前回合）',
      'option.accessApproved': '需要批准',
      'option.accessAll': '全部允许',
      'account.online': '在线',
      'account.offline': '离线',
      'account.notConfigured': '未配置',
      'account.error': '异常',
      'account.receive': '接收消息',
      'account.settings': '设置',
      'account.diagnose': '诊断',
      'account.reconnect': '重连',
      'account.remove': '删除',
      'account.removeYes': '删除',
      'account.removeNo': '取消',
      'account.removeConfirm': '确认删除该账号？',
      'account.remarkPlaceholder': '备注名',
      'account.remarkAria': '编辑备注名',
      'account.lastError': '最近错误：{message}',
      'account.busy': '处理中…',
      'diagnose.title': '连接诊断',
      'diagnose.run': '运行诊断',
      'diagnose.running': '诊断中…',
      'diagnose.empty': '还没有诊断结果。',
      'diagnose.passed': '通过',
      'diagnose.failed': '失败',
      'diagnose.unverified': '未验证',
      'diagnose.reason': '原因：{reason}',
      'diagnose.duration': '{ms} ms',
      'diagnose.checkedAt': '检查时间：{time}',
      'settingsModal.title': '账号设置',
      'settingsModal.desc': '这些设置只作用于该账号；留空继承默认设置。',
      'settingsModal.save': '保存',
      'settingsModal.saving': '保存中…',
      'addAccount.title': '添加 {platform} 账号',
      'addAccount.desc': '凭据只提交给本机 Host，浏览器不保存。',
      'addAccount.remark': '备注名（可选）',
      'addAccount.required': '请填写{field}',
      'addAccount.submit': '添加',
      'addAccount.adding': '添加中…',
      'field.provider': '模型供应商',
      'field.model': '模型',
      'field.reasoningEffort': '推理强度',
      'field.cwd': '工作区',
      'field.permission': '权限',
      'field.agentPreset': 'Agent 预设',
      'placeholder.provider': '例如 deepseek',
      'placeholder.model': '例如 deepseek-chat',
      'placeholder.reasoningEffort': '例如 medium',
      'placeholder.cwd': '绝对路径，留空继承默认',
      'placeholder.permission': '例如 default',
      'placeholder.agentPreset': '例如 standard',
      'action.refresh': '刷新',
      'action.retry': '重试',
      'action.cancel': '取消',
      'action.close': '关闭',
      'error.loadFailed': '读取 IM 状态失败',
      'error.actionFailed': '操作失败',
      'loading': '加载中…',
      'qr.tabsAria': '绑定方式',
      'qr.tabQr': '扫码绑定',
      'qr.tabManual': '手动配置',
      'qr.generating': '正在生成二维码…',
      'qr.placeholder': '二维码暂不可用',
      'qr.hint': '用对应平台的手机 App 扫描二维码完成绑定。',
      'qr.alt': '{platform} 绑定二维码',
      'qr.scanned': '已扫码，请在手机上确认',
      'qr.saving': '正在保存账号…',
      'qr.saved': '绑定成功，正在刷新账号…',
      'qr.expired': '二维码已过期',
      'qr.failed': '扫码绑定失败',
      'qr.reason': '原因：{reason}',
      'qr.regenerate': '重新生成',
      'qr.expiresIn': '剩余 {time}',
      'panel.title': 'IM 频道',
      'panel.desc': '按平台分组的 IM 会话；点一行打开对应会话。',
      'panel.openSettings': 'IM 设置',
      'panel.settingsHint': '请到 设置 → IM 管理账号。',
      'panel.empty': '还没有 IM 会话。通过 IM 下达第一个任务后，会话会出现在这里。',
      'panel.noAccount': '还没有连接任何 IM 账号。',
      'panel.groupCount': '{n} 个会话',
      'panel.platformOther': '其他',
      'kind.dm': '私聊',
      'kind.group': '群聊',
      'session.muted': '静音',
      'session.detached': '已解绑',
      'session.open': '打开会话',
      'session.openFailed': '无法打开该会话（可能已被删除）。',
      'time.justNow': '刚刚',
      'time.minutesAgo': '{n} 分钟前',
      'time.hoursAgo': '{n} 小时前',
      'time.daysAgo': '{n} 天前',
    }
    const en = {
      'settings.label': 'IM',
      'settings.title': 'IM',
      'settings.desc': 'Connect Telegram, Feishu and other IM apps to local DSH: send tasks and receive replies in chat.',
      'platforms.title': 'Platforms',
      'platforms.desc': 'Implemented platforms can add an account right away; the others keep their entry for later.',
      'platforms.accounts': '{n} accounts',
      'platforms.online': '{n} online',
      'platforms.soon': 'Coming soon',
      'platforms.soonHint': 'The adapter for this platform is not implemented yet; it is planned for a later milestone.',
      'platforms.add': 'Add account',
      'platforms.empty': 'The host returned no platform list.',
      'accounts.title': 'Accounts',
      'accounts.empty': 'No accounts yet. Pick a platform above to add one.',
      'accounts.assistant': 'Model: {provider} / {model}',
      'accounts.cwd': 'Workspace: {cwd}',
      'pending.title': 'Pending DM approvals',
      'pending.desc': 'With DM approval on, new direct messages wait here until approved.',
      'pending.from': 'From {who}',
      'pending.approve': 'Approve',
      'pending.deny': 'Deny',
      'defaults.title': 'Defaults',
      'defaults.desc': 'New accounts inherit these values; leave a field empty to inherit the global default.',
      'defaults.provider': 'Provider',
      'defaults.model': 'Model',
      'defaults.reasoningEffort': 'Reasoning effort',
      'defaults.cwd': 'Workspace',
      'defaults.permission': 'Permission',
      'defaults.agentPreset': 'Agent preset',
      'defaults.sendMode': 'Send mode',
      'defaults.privateAccess': 'DM access',
      'defaults.commandDm': 'DM commands',
      'defaults.commandGroup': 'Group commands',
      'defaults.commandDmHint': 'Allow slash commands in direct messages.',
      'defaults.commandGroupHint': 'Allow slash commands in group chats.',
      'option.sendQueue': 'Queue (wait for the current turn)',
      'option.sendSteer': 'Steer (guide the current turn)',
      'option.accessApproved': 'Require approval',
      'option.accessAll': 'Allow all',
      'account.online': 'Online',
      'account.offline': 'Offline',
      'account.notConfigured': 'Not configured',
      'account.error': 'Error',
      'account.receive': 'Receive messages',
      'account.settings': 'Settings',
      'account.diagnose': 'Diagnose',
      'account.reconnect': 'Reconnect',
      'account.remove': 'Remove',
      'account.removeYes': 'Remove',
      'account.removeNo': 'Cancel',
      'account.removeConfirm': 'Remove this account?',
      'account.remarkPlaceholder': 'Remark',
      'account.remarkAria': 'Edit remark',
      'account.lastError': 'Last error: {message}',
      'account.busy': 'Working…',
      'diagnose.title': 'Connection diagnosis',
      'diagnose.run': 'Run diagnosis',
      'diagnose.running': 'Diagnosing…',
      'diagnose.empty': 'No diagnosis result yet.',
      'diagnose.passed': 'Passed',
      'diagnose.failed': 'Failed',
      'diagnose.unverified': 'Unverified',
      'diagnose.reason': 'Reason: {reason}',
      'diagnose.duration': '{ms} ms',
      'diagnose.checkedAt': 'Checked at: {time}',
      'settingsModal.title': 'Account settings',
      'settingsModal.desc': 'These settings apply to this account only; leave empty to inherit defaults.',
      'settingsModal.save': 'Save',
      'settingsModal.saving': 'Saving…',
      'addAccount.title': 'Add {platform} account',
      'addAccount.desc': 'Credentials go to the local Host only; the browser stores nothing.',
      'addAccount.remark': 'Remark (optional)',
      'addAccount.required': 'Please fill in {field}',
      'addAccount.submit': 'Add',
      'addAccount.adding': 'Adding…',
      'field.provider': 'Provider',
      'field.model': 'Model',
      'field.reasoningEffort': 'Reasoning effort',
      'field.cwd': 'Workspace',
      'field.permission': 'Permission',
      'field.agentPreset': 'Agent preset',
      'placeholder.provider': 'e.g. deepseek',
      'placeholder.model': 'e.g. deepseek-chat',
      'placeholder.reasoningEffort': 'e.g. medium',
      'placeholder.cwd': 'Absolute path; empty inherits the default',
      'placeholder.permission': 'e.g. default',
      'placeholder.agentPreset': 'e.g. standard',
      'action.refresh': 'Refresh',
      'action.retry': 'Retry',
      'action.cancel': 'Cancel',
      'action.close': 'Close',
      'error.loadFailed': 'Failed to load IM state',
      'error.actionFailed': 'Action failed',
      'loading': 'Loading…',
      'qr.tabsAria': 'Binding method',
      'qr.tabQr': 'Scan to bind',
      'qr.tabManual': 'Manual setup',
      'qr.generating': 'Generating QR code…',
      'qr.placeholder': 'QR code unavailable',
      'qr.hint': 'Scan the QR code with the mobile app of this platform to finish binding.',
      'qr.alt': '{platform} binding QR code',
      'qr.scanned': 'Scanned — confirm on your phone',
      'qr.saving': 'Saving the account…',
      'qr.saved': 'Bound successfully, refreshing accounts…',
      'qr.expired': 'The QR code expired',
      'qr.failed': 'QR binding failed',
      'qr.reason': 'Reason: {reason}',
      'qr.regenerate': 'Generate again',
      'qr.expiresIn': '{time} left',
      'panel.title': 'IM channels',
      'panel.desc': 'IM sessions grouped by platform; click a row to open it.',
      'panel.openSettings': 'IM assistant settings',
      'panel.settingsHint': 'Manage accounts in Settings → IM.',
      'panel.empty': 'No IM sessions yet. The first task sent through IM will show up here.',
      'panel.noAccount': 'No IM account is connected yet.',
      'panel.groupCount': '{n} sessions',
      'panel.platformOther': 'Other',
      'kind.dm': 'DM',
      'kind.group': 'Group',
      'session.muted': 'Muted',
      'session.detached': 'Detached',
      'session.open': 'Open session',
      'session.openFailed': 'Cannot open this session (it may have been deleted).',
      'time.justNow': 'just now',
      'time.minutesAgo': '{n}m ago',
      'time.hoursAgo': '{n}h ago',
      'time.daysAgo': '{n}d ago',
    }

    // ---------------------------------------------------------------- locale tick
    const LOCALE_SUBS = new Set()
    function useLocaleTick() {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1)
        LOCALE_SUBS.add(fn)
        return () => { LOCALE_SUBS.delete(fn) }
      }, [])
    }
    function makeT(dict) {
      return (key, vars) => {
        let text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key
        if (vars) for (const name of Object.keys(vars)) text = text.split('{' + name + '}').join(String(vars[name]))
        return text
      }
    }
    function trWith(t) {
      if (typeof t === 'function') {
        return (key, vars) => {
          let out = null
          try { out = vars ? t(key, vars) : t(key) } catch (error) { out = null }
          if (out != null && out !== key) return out
          const primary = zh[key] != null ? zh : en
          let text = primary[key] != null ? primary[key] : (en[key] != null ? en[key] : key)
          if (vars) for (const name of Object.keys(vars)) text = text.split('{' + name + '}').join(String(vars[name]))
          return text
        }
      }
      return makeT(zh)
    }

    // ---------------------------------------------------------------- 小工具
    function cn() {
      let out = ''
      for (let i = 0; i < arguments.length; i += 1) {
        const value = arguments[i]
        if (!value) continue
        out = out ? out + ' ' + value : String(value)
      }
      return out
    }
    function safeErrorText(error) {
      if (!error) return ''
      const raw = typeof error === 'string' ? error : (error.message || '')
      const text = String(raw).replace(/\s+/g, ' ').trim()
      return text ? text.slice(0, 300) : ''
    }
    function isConstructor(value) {
      return typeof value === 'function' && value.prototype != null
    }
    function withBoundary(Comp) {
      const Base = React.Component
      if (!isConstructor(Base)) return Comp
      class Boundary extends Base {
        constructor(props) {
          super(props)
          this.state = { failed: false }
        }
        static getDerivedStateFromError() { return { failed: true } }
        componentDidCatch(error) {
          try {
            if (typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.setAttribute === 'function') {
              const text = String(error && (error.stack || error.message) || error)
              document.documentElement.setAttribute('data-dsh-im-error', text.slice(0, 300))
            }
          } catch (ignored) { /* 边界本身不能再抛错 */ }
        }
        render() { return this.state.failed ? null : this.props.children }
      }
      return function Bounded(props) { return h(Boundary, null, h(Comp, props)) }
    }
    function platformMark(platform) {
      const key = String(platform || '')
      return PLATFORM_MARKS[key] || (key ? key.charAt(0).toUpperCase() : 'I')
    }
    function platformOfAccountId(accountId) {
      const text = String(accountId || '')
      const index = text.indexOf('_')
      return index > 0 ? text.slice(0, index) : text
    }
    function platformOfSessionId(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.indexOf('im:') !== 0) return ''
      const parts = sessionId.split(':')
      return platformOfAccountId(parts[1] || '')
    }
    function pad2(value) { return value < 10 ? '0' + value : String(value) }
    function formatClock(ts) {
      const d = new Date(ts)
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    }
    function formatDate(ts) {
      const d = new Date(ts)
      return pad2(d.getMonth() + 1) + '/' + pad2(d.getDate())
    }
    function timeLabel(iso, t) {
      const ts = Date.parse(String(iso || ''))
      if (!Number.isFinite(ts)) return ''
      const diff = Date.now() - ts
      if (diff < 60000) return t('time.justNow')
      if (diff < 3600000) return t('time.minutesAgo', { n: Math.floor(diff / 60000) })
      if (diff < 86400000) return t('time.hoursAgo', { n: Math.floor(diff / 3600000) })
      if (diff < 604800000) return t('time.daysAgo', { n: Math.floor(diff / 86400000) })
      return formatDate(ts)
    }
    /** 添加账号弹窗的分支：qr 只扫码、qr-or-credentials 扫码/手填、credentials 只手填。 */
    function addAccountModes(kind) {
      const hasQr = kind === 'qr' || kind === 'qr-or-credentials'
      const hasManual = kind === 'credentials' || kind === 'qr-or-credentials'
      return { hasQr, hasManual, showTabs: hasQr && hasManual, initialTab: hasQr ? 'qr' : 'manual' }
    }
    /** qr.start 的 settings 只带契约字段，空串/未知字段不发送。 */
    function buildQrSettings(defaults) {
      const source = defaults && typeof defaults === 'object' ? defaults : {}
      const out = {}
      for (const key of ['provider', 'model', 'reasoningEffort', 'cwd', 'permission', 'agentPreset', 'privateAccess', 'sendMode']) {
        const value = source[key]
        if (typeof value === 'string' && value) out[key] = value
      }
      if (source.commandPermissions && typeof source.commandPermissions === 'object') out.commandPermissions = source.commandPermissions
      return out
    }
    /** 毫秒 → m:ss（倒计时显示用，不含任何文案）。 */
    function formatRemaining(ms) {
      const numeric = Number(ms)
      const total = Number.isFinite(numeric) && numeric > 0 ? Math.ceil(numeric / 1000) : 0
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return minutes + ':' + (seconds < 10 ? '0' + seconds : String(seconds))
    }
    function readLastAccount() {
      try {
        if (typeof localStorage === 'undefined' || !localStorage) return ''
        const value = localStorage.getItem(LAST_ACCOUNT_KEY)
        return typeof value === 'string' ? value : ''
      } catch (error) { return '' }
    }
    function writeLastAccount(accountId) {
      try {
        if (typeof localStorage === 'undefined' || !localStorage) return
        if (accountId) localStorage.setItem(LAST_ACCOUNT_KEY, String(accountId))
        else localStorage.removeItem(LAST_ACCOUNT_KEY)
      } catch (error) { /* 存储被禁用时静默降级 */ }
    }

    // ---------------------------------------------------------------- Host API
    function createApi() {
      const unwrap = async (endpoint, payload, signal) => {
        const headers = { 'content-type': 'application/json' }
        if (WRITE_ENDPOINTS.has(endpoint)) headers['x-dsh-im-client'] = '1'
        const init = {
          method: 'POST',
          headers,
          credentials: 'same-origin',
          body: JSON.stringify({ endpoint, payload: payload || {} }),
        }
        if (signal) init.signal = signal
        let res
        try {
          res = await fetch('/im', init)
        } catch (error) {
          if (error && error.name === 'AbortError') throw error
          throw new Error(safeErrorText(error) || ('request failed: ' + endpoint))
        }
        if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 0))
        let json = null
        try { json = await res.json() } catch (error) { throw new Error('invalid JSON from ' + endpoint) }
        if (json && json.ok) return json.value
        const message = json && json.error && json.error.message ? String(json.error.message) : ''
        throw new Error(safeErrorText(message) || ('rpc failed: ' + endpoint))
      }
      return {
        state: (signal) => unwrap('state', {}, signal),
        accountCreate: (payload) => unwrap('account.create', payload),
        accountSettings: (payload) => unwrap('account.settings', payload),
        accountLabel: (payload) => unwrap('account.label', payload),
        accountReceive: (payload) => unwrap('account.receive', payload),
        accountReconnect: (payload) => unwrap('account.reconnect', payload),
        accountDiagnose: (payload) => unwrap('account.diagnose', payload),
        accountRemove: (payload) => unwrap('account.remove', payload),
        accountApprove: (payload) => unwrap('account.approve', payload),
        accountDeny: (payload) => unwrap('account.deny', payload),
        defaultsSet: (payload) => unwrap('defaults.set', payload),
        sessionRename: (payload) => unwrap('session.rename', payload),
        sessionRemove: (payload) => unwrap('session.remove', payload),
        deliveryRetry: (payload) => unwrap('delivery.retry', payload),
        qrStart: (payload) => unwrap('qr.start', payload),
        qrStatus: (payload) => unwrap('qr.status', payload),
        qrCancel: (payload) => unwrap('qr.cancel', payload),
      }
    }

    // ---------------------------------------------------------------- state store
    // 刷新约定（docs/api-contract.md）：单例请求 + 指数退避（4s 起、上限 60s）
    // + document.visibilityState === 'hidden' 暂停；最后一个订阅者退订时 abort。
    function createStore(api) {
      const listeners = new Set()
      let current = { data: null, error: null, actionError: null, loading: false, fetchedAt: 0 }
      let timer = null
      let inflight = null
      let refreshPending = false
      let delay = POLL_BASE_MS
      let started = false

      function emit() {
        for (const listener of Array.from(listeners)) {
          try { listener() } catch (error) { /* 单个订阅失败不拖垮其他 */ }
        }
      }
      function patch(next) {
        current = Object.assign({}, current, next)
        emit()
      }
      function isHidden() {
        return typeof document !== 'undefined' && document.visibilityState === 'hidden'
      }
      function clearTimer() {
        if (timer == null) return
        try { clearTimeout(timer) } catch (error) { /* noop */ }
        timer = null
      }
      function abortInflight() {
        if (!inflight) return
        const token = inflight
        inflight = null
        if (token.controller) {
          try { token.controller.abort() } catch (error) { /* noop */ }
        }
      }
      function schedule(ms) {
        clearTimer()
        if (!started || isHidden()) return
        timer = setTimeout(() => {
          timer = null
          void tick()
        }, Math.max(250, ms))
      }
      async function tick() {
        if (!started || inflight) return
        let controller = null
        try { if (typeof AbortController === 'function') controller = new AbortController() } catch (error) { controller = null }
        const token = { controller }
        inflight = token
        if (!current.data) patch({ loading: true })
        try {
          const next = await api.state(controller ? controller.signal : undefined)
          if (!started || inflight !== token) return
          delay = POLL_BASE_MS
          patch({ data: next || null, error: null, loading: false, fetchedAt: Date.now() })
        } catch (error) {
          if (!started || inflight !== token) return
          if (error && error.name === 'AbortError') return
          delay = Math.min(delay * 2, POLL_MAX_MS)
          patch({ error: safeErrorText(error) || 'state', loading: false })
        } finally {
          if (inflight === token) inflight = null
          if (started) {
            if (refreshPending) {
              refreshPending = false
              void tick()
            } else {
              schedule(delay)
            }
          }
        }
      }
      function onVisibility() {
        if (!started) return
        if (isHidden()) {
          clearTimer()
          abortInflight()
          return
        }
        delay = POLL_BASE_MS
        clearTimer()
        void tick()
      }
      function start() {
        if (started) return
        started = true
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility)
        }
        if (!isHidden()) void tick()
      }
      function stop() {
        started = false
        clearTimer()
        abortInflight()
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }
      return {
        subscribe(listener) {
          if (typeof listener !== 'function') return () => {}
          listeners.add(listener)
          if (listeners.size === 1) start()
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0) stop()
          }
        },
        getState() { return current },
        retry() {
          delay = POLL_BASE_MS
          clearTimer()
          if (started && !isHidden()) void tick()
        },
        invalidate() {
          delay = POLL_BASE_MS
          if (!started) return
          if (inflight) { refreshPending = true; return }
          clearTimer()
          void tick()
        },
        setActionError(message) {
          const text = safeErrorText(message)
          patch({ actionError: text || null })
        },
        clearActionError() {
          if (current.actionError) patch({ actionError: null })
        },
        dispose() {
          stop()
          listeners.clear()
        },
      }
    }
    const hasSyncExternalStore = typeof React.useSyncExternalStore === 'function'
    function useStoreState(store) {
      if (hasSyncExternalStore) {
        return React.useSyncExternalStore(store.subscribe, store.getState, store.getState)
      }
      const [, force] = React.useState(0)
      React.useEffect(() => store.subscribe(() => force((n) => n + 1)), [store])
      return store.getState()
    }

    // ---------------------------------------------------------------- actions
    function makeActions(api, store) {
      const run = (fn) => {
        store.clearActionError()
        let promise
        try { promise = Promise.resolve(fn()) } catch (error) { promise = Promise.reject(error) }
        return promise.then(
          (value) => {
            store.invalidate()
            return { ok: true, value }
          },
          (error) => {
            store.setActionError(error && error.message ? error.message : error)
            return { ok: false, error }
          },
        )
      }
      const readOnly = (fn) => {
        store.clearActionError()
        let promise
        try { promise = Promise.resolve(fn()) } catch (error) { promise = Promise.reject(error) }
        return promise.then(
          (value) => ({ ok: true, value }),
          (error) => {
            store.setActionError(error && error.message ? error.message : error)
            return { ok: false, error }
          },
        )
      }
      return {
        accountCreate: (payload) => run(() => api.accountCreate(payload)),
        accountSettings: (payload) => run(() => api.accountSettings(payload)),
        accountLabel: (payload) => run(() => api.accountLabel(payload)),
        accountReceive: (payload) => run(() => api.accountReceive(payload)),
        accountReconnect: (payload) => run(() => api.accountReconnect(payload)),
        accountRemove: (payload) => run(() => api.accountRemove(payload)),
        accountApprove: (payload) => run(() => api.accountApprove(payload)),
        accountDeny: (payload) => run(() => api.accountDeny(payload)),
        defaultsSet: (payload) => run(() => api.defaultsSet(payload)),
        diagnose: (payload) => readOnly(() => api.accountDiagnose(payload)),
      }
    }

    // ---------------------------------------------------------------- 原子组件
    function Btn(props) {
      const className = cn('imc-btn', props.variant && props.variant !== 'default' ? 'imc-btn-' + props.variant : null, props.className)
      return h('button', {
        type: 'button',
        className,
        disabled: props.disabled === true,
        title: props.title || undefined,
        'aria-label': props.ariaLabel || undefined,
        onClick: props.disabled === true ? undefined : props.onClick,
      }, props.children)
    }
    function Switch(props) {
      const on = props.checked === true
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': on ? 'true' : 'false',
        'aria-label': props.label || undefined,
        title: props.title || undefined,
        className: cn('imc-switch', on ? 'imc-on' : null),
        disabled: props.disabled === true,
        onClick: props.disabled === true ? undefined : () => props.onChange(!on),
      }, h('i', null))
    }
    function Tag(props) {
      return h('span', { className: cn('imc-tag', props.tone ? 'imc-tag-' + props.tone : null) }, props.children)
    }
    function PlatformMark(props) {
      const platform = String(props.platform || '')
      return h('span', {
        className: cn('imc-mark', props.className),
        'data-platform': platform || 'unknown',
        'aria-hidden': 'true',
        style: props.size ? { width: props.size + 'px', height: props.size + 'px', fontSize: props.size >= 26 ? '12px' : '11px', lineHeight: props.size + 'px' } : undefined,
      }, platformMark(platform))
    }
    function ErrorBar(props) {
      if (!props.text) return null
      return h('div', { className: 'imc-error', role: 'alert' },
        h('span', { className: 'imc-error-label' }, props.label || ''),
        h('span', { className: 'imc-error-text' }, props.text),
        props.onRetry ? h(Btn, { variant: 'ghost', onClick: props.onRetry }, props.retryLabel || '') : null)
    }
    function TextField(props) {
      const [draft, setDraft] = React.useState(props.value == null ? '' : String(props.value))
      const focused = React.useRef(false)
      const skipCommit = React.useRef(false)
      React.useEffect(() => {
        if (!focused.current) setDraft(props.value == null ? '' : String(props.value))
      }, [props.value])
      const commit = () => {
        const before = props.value == null ? '' : String(props.value)
        const next = draft.trim()
        if (next !== before.trim()) props.onCommit(next)
      }
      return h('label', { className: cn('imc-field', props.className) },
        props.label ? h('span', { className: 'imc-flabel' }, props.label) : null,
        h('input', {
          className: 'imc-input',
          type: props.secret ? 'password' : 'text',
          value: draft,
          placeholder: props.placeholder || '',
          disabled: props.disabled === true,
          autoComplete: 'off',
          spellCheck: false,
          onFocus: () => { focused.current = true },
          onChange: (event) => {
            setDraft(event.target.value)
            if (typeof props.onChange === 'function') props.onChange(event.target.value)
          },
          onBlur: () => {
            focused.current = false
            if (skipCommit.current) { skipCommit.current = false; return }
            commit()
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter') { event.preventDefault(); commit(); focused.current = false; event.target.blur() }
            else if (event.key === 'Escape') { skipCommit.current = true; setDraft(props.value == null ? '' : String(props.value)); event.target.blur() }
          },
        }))
    }
    function SelectField(props) {
      const value = props.value == null ? '' : String(props.value)
      return h('label', { className: cn('imc-field', props.className) },
        props.label ? h('span', { className: 'imc-flabel' }, props.label) : null,
        h('select', {
          className: 'imc-select',
          value,
          disabled: props.disabled === true,
          onChange: (event) => props.onChange(event.target.value),
        }, (props.options || []).map((option) => h('option', { key: option.value, value: option.value }, option.label))))
    }
    function Modal(props) {
      const t = props.t || makeT(zh)
      React.useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = (event) => { if (event.key === 'Escape') props.onClose() }
        document.addEventListener('keydown', onKey)
        return () => { document.removeEventListener('keydown', onKey) }
      }, [props.onClose])
      if (typeof document === 'undefined' || !document.body) return null
      const closeLabel = t('action.close')
      const box = h('div', {
        className: 'imc-overlay',
        onClick: (event) => { if (event.target === event.currentTarget) props.onClose() },
      }, h('div', {
        className: cn('imc-modal', props.wide ? 'imc-wide' : null),
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': props.title,
      },
      h('div', { className: 'imc-modal-head' },
        h('span', { className: 'imc-modal-title' }, props.title),
        h('button', { type: 'button', className: 'imc-x', 'aria-label': closeLabel, title: closeLabel, onClick: props.onClose }, '×')),
      h('div', { className: 'imc-modal-body' }, props.children),
      props.footer ? h('div', { className: 'imc-modal-foot' }, props.footer) : null))
      if (ReactDOM && typeof ReactDOM.createPortal === 'function') {
        try { return ReactDOM.createPortal(box, document.body) } catch (error) { return box }
      }
      return box
    }

    // ---------------------------------------------------------------- 设置页
    function platformMetaOf(platforms, platform) {
      for (const item of platforms || []) {
        if (item && item.platform === platform) return item
      }
      return null
    }
    function optionsForSendMode(t) {
      return SEND_MODE_VALUES.map((value) => ({ value, label: value === 'steer' ? t('option.sendSteer') : t('option.sendQueue') }))
    }
    function optionsForPrivateAccess(t) {
      return PRIVATE_ACCESS_VALUES.map((value) => ({ value, label: value === 'all' ? t('option.accessAll') : t('option.accessApproved') }))
    }
    function accountStatus(account, t) {
      if (account.lastError) return { tone: 'danger', text: t('account.error') }
      if (account.online) return { tone: 'success', text: t('account.online') }
      if (account.enabled === false) return { tone: 'neutral', text: t('account.notConfigured') }
      return { tone: 'warn', text: t('account.offline') }
    }

    function PlatformCard(props) {
      const { meta, t, onAdd, disabledHint } = props
      const implemented = meta.implemented === true
      const accounts = meta.accountCount || 0
      const online = meta.onlineCount || 0
      return h('div', { className: cn('imc-pcard', implemented ? null : 'imc-pcard-soon') },
        h('div', { className: 'imc-pcard-top' },
          h(PlatformMark, { platform: meta.platform, size: 26 }),
          h('span', { className: 'imc-pname' }, meta.label || meta.platform),
          implemented ? null : h(Tag, { tone: 'neutral' }, t('platforms.soon'))),
        meta.description ? h('div', { className: 'imc-pdesc' }, meta.description) : null,
        h('div', { className: 'imc-pmeta' },
          h('span', null, t('platforms.accounts', { n: accounts })),
          accounts > 0 ? h('span', { className: 'imc-dot' }, '·') : null,
          accounts > 0 ? h('span', null, t('platforms.online', { n: online })) : null),
        h('div', { className: 'imc-pcard-foot' },
          h(Btn, {
            variant: implemented ? 'primary' : 'default',
            disabled: !implemented,
            title: implemented ? undefined : (disabledHint || t('platforms.soonHint')),
            onClick: implemented ? () => onAdd(meta) : undefined,
          }, t('platforms.add'))),
        implemented ? null : h('div', { className: 'imc-phint' }, disabledHint || t('platforms.soonHint')))
    }

    function AccountRow(props) {
      const { account, meta, t, actions, selected, onOpenSettings, onDiagnose } = props
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(account.label || '')
      const [confirmRemove, setConfirmRemove] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      React.useEffect(() => { setDraft(account.label || '') }, [account.label])
      React.useEffect(() => { setConfirmRemove(false) }, [account.id])
      const status = accountStatus(account, t)
      const withBusy = (fn) => {
        setBusy(true)
        Promise.resolve(fn()).finally(() => setBusy(false))
      }
      const commitLabel = () => {
        setEditing(false)
        const next = draft.trim()
        if (next === String(account.label || '').trim()) return
        withBusy(() => actions.accountLabel({ accountId: account.id, label: next }))
      }
      const assistant = account.assistant || {}
      const assistantText = t('accounts.assistant', {
        provider: assistant.provider || '-',
        model: assistant.model || '-',
      })
      return h('div', { className: cn('imc-account', selected ? 'imc-selected' : null) },
        h(PlatformMark, { platform: account.platform || (meta && meta.platform), size: 26 }),
        h('div', { className: 'imc-rowmain' },
          h('div', { className: 'imc-rowhead' },
            editing
              ? h('input', {
                className: 'imc-input imc-label-input',
                value: draft,
                autoFocus: true,
                'aria-label': t('account.remarkAria'),
                placeholder: t('account.remarkPlaceholder'),
                onChange: (event) => setDraft(event.target.value),
                onBlur: commitLabel,
                onKeyDown: (event) => {
                  if (event.key === 'Enter') { event.preventDefault(); commitLabel() }
                  else if (event.key === 'Escape') { setDraft(account.label || ''); setEditing(false) }
                },
              })
              : h('button', {
                type: 'button',
                className: 'imc-labelbtn',
                title: t('account.remarkAria'),
                onClick: () => { setDraft(account.label || ''); setEditing(true) },
              }, account.label || account.id),
            h(Tag, { tone: status.tone }, status.text),
            busy ? h('span', { className: 'imc-busy' }, t('account.busy')) : null),
          h('div', { className: 'imc-rowmeta' },
            h('span', { className: 'imc-ellipsis' }, assistantText),
            account.cwd ? h('span', { className: 'imc-ellipsis imc-mono' }, t('accounts.cwd', { cwd: account.cwd })) : null,
            account.status ? h('span', { className: 'imc-ellipsis' }, account.status) : null),
          account.lastError ? h('div', { className: 'imc-rowerr' }, t('account.lastError', { message: account.lastError })) : null),
        h('div', { className: 'imc-rowactions' },
          h('span', { className: 'imc-inline-switch' },
            h('span', { className: 'imc-inline-label' }, t('account.receive')),
            h(Switch, {
              checked: account.receiveEnabled === true,
              label: t('account.receive'),
              disabled: busy,
              onChange: (next) => withBusy(() => actions.accountReceive({ accountId: account.id, receiveEnabled: next })),
            })),
          h(Btn, { variant: 'ghost', disabled: busy, onClick: () => onOpenSettings(account) }, t('account.settings')),
          h(Btn, { variant: 'ghost', disabled: busy, onClick: () => onDiagnose(account) }, t('account.diagnose')),
          h(Btn, { variant: 'ghost', disabled: busy, onClick: () => withBusy(() => actions.accountReconnect({ accountId: account.id })) }, t('account.reconnect')),
          confirmRemove
            ? h('span', { className: 'imc-confirm' },
              h('span', { className: 'imc-confirm-text' }, t('account.removeConfirm')),
              h(Btn, {
                variant: 'danger',
                disabled: busy,
                onClick: () => withBusy(() => actions.accountRemove({ accountId: account.id })),
              }, t('account.removeYes')),
              h(Btn, { variant: 'ghost', disabled: busy, onClick: () => setConfirmRemove(false) }, t('account.removeNo')))
            : h(Btn, { variant: 'ghost', disabled: busy, onClick: () => setConfirmRemove(true) }, t('account.remove'))))
    }

    function PendingRow(props) {
      const { item, t, actions, accountLabel } = props
      const [busy, setBusy] = React.useState(false)
      const who = item.username || item.userId || ''
      const withBusy = (fn) => {
        setBusy(true)
        Promise.resolve(fn()).finally(() => setBusy(false))
      }
      return h('div', { className: 'imc-pending' },
        h('div', { className: 'imc-rowmain' },
          h('div', { className: 'imc-rowhead' }, h('span', { className: 'imc-pending-who' }, who)),
          h('div', { className: 'imc-rowmeta' },
            h('span', null, t('pending.from', { who: accountLabel || item.accountId })))),
        h('div', { className: 'imc-rowactions' },
          h(Btn, { variant: 'primary', disabled: busy, onClick: () => withBusy(() => actions.accountApprove({ accountId: item.accountId, userId: item.userId })) }, t('pending.approve')),
          h(Btn, { variant: 'ghost', disabled: busy, onClick: () => withBusy(() => actions.accountDeny({ accountId: item.accountId, userId: item.userId })) }, t('pending.deny'))))
    }

    function DefaultsSection(props) {
      const { defaults, t, actions } = props
      const [draft, setDraft] = React.useState(defaults)
      React.useEffect(() => { setDraft(defaults) }, [defaults])
      const commit = (patch) => {
        setDraft((prev) => Object.assign({}, prev, patch))
        actions.defaultsSet({ defaults: patch })
      }
      const command = draft.commandPermissions || {}
      const dmOn = !command.dm || command.dm.enabled !== false
      const groupOn = !command.group || command.group.enabled !== false
      return h('div', { className: 'imc-card' },
        h('div', { className: 'imc-card-head' },
          h('span', { className: 'imc-card-title' }, t('defaults.title')),
          h('span', { className: 'imc-card-desc' }, t('defaults.desc'))),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.provider')),
          h(TextField, {
            className: 'imc-grow',
            value: draft.provider,
            placeholder: t('placeholder.provider'),
            onCommit: (value) => commit({ provider: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.model')),
          h(TextField, {
            className: 'imc-grow',
            value: draft.model,
            placeholder: t('placeholder.model'),
            onCommit: (value) => commit({ model: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.reasoningEffort')),
          h(TextField, {
            className: 'imc-grow',
            value: draft.reasoningEffort,
            placeholder: t('placeholder.reasoningEffort'),
            onCommit: (value) => commit({ reasoningEffort: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.cwd')),
          h(TextField, {
            className: 'imc-grow',
            value: draft.cwd,
            placeholder: t('placeholder.cwd'),
            onCommit: (value) => commit({ cwd: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.permission')),
          h(TextField, {
            className: 'imc-grow',
            value: draft.permission,
            placeholder: t('placeholder.permission'),
            onCommit: (value) => commit({ permission: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.agentPreset')),
          h(TextField, {
            className: 'imc-grow',
            value: draft.agentPreset,
            placeholder: t('placeholder.agentPreset'),
            onCommit: (value) => commit({ agentPreset: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.sendMode')),
          h(SelectField, {
            className: 'imc-grow',
            value: draft.sendMode || 'queue',
            options: optionsForSendMode(t),
            onChange: (value) => commit({ sendMode: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.privateAccess')),
          h(SelectField, {
            className: 'imc-grow',
            value: draft.privateAccess || 'approved',
            options: optionsForPrivateAccess(t),
            onChange: (value) => commit({ privateAccess: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.commandDm')),
          h('span', { className: 'imc-kd' }, t('defaults.commandDmHint')),
          h(Switch, {
            checked: dmOn,
            label: t('defaults.commandDm'),
            onChange: (next) => commit({ commandPermissions: { dm: { enabled: next }, group: { enabled: groupOn } } }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.commandGroup')),
          h('span', { className: 'imc-kd' }, t('defaults.commandGroupHint')),
          h(Switch, {
            checked: groupOn,
            label: t('defaults.commandGroup'),
            onChange: (next) => commit({ commandPermissions: { dm: { enabled: dmOn }, group: { enabled: next } } }),
          })))
    }

    // ---------------------------------------------------------------- 扫码绑定
    function SegmentedTabs(props) {
      return h('div', { className: 'imc-tabs', role: 'tablist', 'aria-label': props.label || '' },
        (props.items || []).map((item) => h('button', {
          key: item.value,
          type: 'button',
          role: 'tab',
          'aria-selected': item.value === props.value ? 'true' : 'false',
          className: cn('imc-tab', item.value === props.value ? 'imc-tab-on' : null),
          disabled: props.disabled === true,
          onClick: () => {
            if (item.value !== props.value && typeof props.onChange === 'function') props.onChange(item.value)
          },
        }, item.label)))
    }

    // 扫码会话：start → 按 pollIntervalMs 轮询 status，1s 刷新倒计时；success 后自动停表。
    // 定时器全部经 options 注入（测试可替换），dispose/cancel 必清；不打印任何东西。
    function createQrSession(options) {
      const api = options.api
      const platform = options.platform
      const settings = options.settings || {}
      const now = typeof options.now === 'function' ? options.now : () => Date.now()
      const setInt = typeof options.setInterval === 'function' ? options.setInterval : (fn, ms) => setInterval(fn, ms)
      const clearInt = typeof options.clearInterval === 'function' ? options.clearInterval : (id) => clearInterval(id)
      let state = { phase: 'starting', pairing: null, error: '', remainingMs: 0 }
      let pollTimer = null
      let tickTimer = null
      let pollMs = 2000
      let appliedPollMs = 0
      let stopped = false
      let disposed = false
      let succeeded = false
      let cancelled = false
      let polling = false

      function snapshot() {
        return { phase: state.phase, pairing: state.pairing, error: state.error, remainingMs: state.remainingMs }
      }
      function emit() {
        if (disposed || typeof options.onUpdate !== 'function') return
        options.onUpdate(snapshot())
      }
      function clearTimers() {
        if (pollTimer != null) {
          try { clearInt(pollTimer) } catch (error) { /* noop */ }
          pollTimer = null
          appliedPollMs = 0
        }
        if (tickTimer != null) {
          try { clearInt(tickTimer) } catch (error) { /* noop */ }
          tickTimer = null
        }
      }
      function computeRemaining() {
        const expiresAt = state.pairing && typeof state.pairing.expiresAt === 'number' ? state.pairing.expiresAt : null
        return expiresAt == null ? 0 : Math.max(0, expiresAt - now())
      }
      function applyPairing(pairing) {
        if (!pairing || typeof pairing !== 'object') return
        state = Object.assign({}, state, {
          pairing,
          phase: typeof pairing.phase === 'string' ? pairing.phase : state.phase,
          error: typeof pairing.error === 'string' ? pairing.error : '',
        })
        if (typeof pairing.pollIntervalMs === 'number' && Number.isFinite(pairing.pollIntervalMs)) {
          pollMs = Math.min(10000, Math.max(500, Math.round(pairing.pollIntervalMs)))
        }
        state.remainingMs = computeRemaining()
      }
      function ensureTimers() {
        if (stopped || disposed) return
        if (pollTimer == null) {
          pollTimer = setInt(tickPoll, pollMs)
          appliedPollMs = pollMs
        } else if (appliedPollMs !== pollMs) {
          try { clearInt(pollTimer) } catch (error) { /* noop */ }
          pollTimer = setInt(tickPoll, pollMs)
          appliedPollMs = pollMs
        }
        if (tickTimer == null) tickTimer = setInt(tickSecond, 1000)
      }
      function finishPhase() {
        const phase = state.phase
        if (phase === 'success') {
          succeeded = true
          stopped = true
          clearTimers()
          emit()
          if (!disposed && typeof options.onSuccess === 'function') options.onSuccess(state.pairing)
          return
        }
        if (phase === 'expired' || phase === 'failed' || phase === 'idle') {
          clearTimers()
          emit()
          return
        }
        emit()
        ensureTimers()
      }
      function tickSecond() {
        if (stopped || disposed) return
        const remaining = computeRemaining()
        if (remaining === state.remainingMs) return
        state = Object.assign({}, state, { remainingMs: remaining })
        emit()
      }
      async function tickPoll() {
        if (stopped || disposed || polling) return
        polling = true
        try {
          const value = await api.qrStatus({ platform })
          if (stopped || disposed) return
          const pairing = value && value.pairing ? value.pairing : null
          if (!pairing) return
          applyPairing(pairing)
          finishPhase()
        } catch (error) {
          if (stopped || disposed) return
          state = Object.assign({}, state, { error: safeErrorText(error) || 'qr/status' })
          emit()
        } finally {
          polling = false
        }
      }
      async function start() {
        if (disposed) return
        stopped = false
        state = { phase: 'starting', pairing: null, error: '', remainingMs: 0 }
        emit()
        try {
          const value = await api.qrStart({ platform, settings })
          if (stopped || disposed) return
          const pairing = value && value.pairing ? value.pairing : null
          if (!pairing) {
            state = Object.assign({}, state, { phase: 'failed', error: '' })
            finishPhase()
            return
          }
          applyPairing(pairing)
          finishPhase()
        } catch (error) {
          if (stopped || disposed) return
          state = Object.assign({}, state, { phase: 'failed', error: safeErrorText(error) })
          finishPhase()
        }
      }
      async function restart() {
        if (disposed) return
        clearTimers()
        stopped = false
        try { await api.qrCancel({ platform }) } catch (error) { /* 旧配对清不掉时由新 start 覆盖 */ }
        if (disposed) return
        return start()
      }
      async function cancel() {
        if (cancelled) return
        cancelled = true
        stopped = true
        clearTimers()
        if (disposed) return
        try { await api.qrCancel({ platform }) } catch (error) { /* 取消失败静默，Host 按过期清理 */ }
      }
      function dispose() {
        const wasSucceeded = succeeded
        stopped = true
        clearTimers()
        disposed = true
        if (!wasSucceeded && !cancelled) {
          try {
            const pending = api.qrCancel({ platform })
            if (pending && typeof pending.catch === 'function') pending.catch(() => {})
          } catch (error) { /* noop */ }
        }
      }
      return { start, restart, cancel, dispose, getState: snapshot }
    }

    // 扫码面板的纯展示层（无 hooks，离线测试可直接渲染）。
    function QrPanelView(props) {
      const t = props.t || makeT(zh)
      const phase = props.phase || 'starting'
      const pairing = props.pairing || {}
      const remainingMs = typeof props.remainingMs === 'number' ? props.remainingMs : 0
      const saving = phase === 'saving' || props.saving === true
      // 只有 Host 给了 expiresAt 才把「倒计时到 0」当成过期；没有过期时间的 connector 不误报。
      const hasExpiry = Boolean(pairing) && typeof pairing.expiresAt === 'number'
      const localExpired = phase === 'expired' || (phase === 'waiting' && hasExpiry && remainingMs <= 0)
      const failed = phase === 'failed'
      const image = typeof pairing.qrImage === 'string' ? pairing.qrImage : ''
      const showImage = Boolean(image) && !localExpired && !failed
      const reason = typeof props.error === 'string' && props.error ? props.error : (typeof pairing.error === 'string' ? pairing.error : '')
      let statusText = t('qr.hint')
      let statusClass = ''
      if (phase === 'success') { statusText = t('qr.saved'); statusClass = ' imc-qr-status-ok' }
      else if (localExpired) { statusText = t('qr.expired'); statusClass = ' imc-qr-status-warn' }
      else if (failed) { statusText = t('qr.failed'); statusClass = ' imc-qr-status-error' }
      else if (phase === 'scanned') { statusText = t('qr.scanned'); statusClass = ' imc-qr-status-ok' }
      else if (saving) { statusText = t('qr.saving') }
      else if (phase === 'starting') { statusText = t('qr.generating') }
      return h('div', { className: 'imc-qr', 'data-phase': phase },
        h('div', { className: cn('imc-qrbox', showImage ? null : 'imc-qrbox-empty') },
          showImage
            ? h('img', {
              className: 'imc-qr-img',
              src: image,
              alt: t('qr.alt', { platform: props.platformLabel || props.platform || '' }),
            })
            : h('span', { className: 'imc-qr-placeholder' }, saving ? t('qr.saving') : t('qr.placeholder'))),
        h('div', { className: 'imc-qr-status' + statusClass, 'aria-live': 'polite' }, statusText),
        showImage && remainingMs > 0
          ? h('div', { className: 'imc-qr-timer' }, t('qr.expiresIn', { time: formatRemaining(remainingMs) }))
          : null,
        (localExpired || failed) && reason ? h('div', { className: 'imc-qr-reason' }, t('qr.reason', { reason })) : null,
        h('div', { className: 'imc-qr-actions' },
          localExpired || failed
            ? h(Btn, { variant: 'primary', disabled: saving, onClick: props.onRegenerate }, t('qr.regenerate'))
            : null,
          h(Btn, { variant: 'ghost', disabled: saving, onClick: props.onCancel }, t('action.cancel'))))
    }

    // 有状态包装：挂载即 start；卸载必停轮询/倒计时并向 Host 取消，不残留 timer。
    function QrBindPanel(props) {
      const { api, t, platform, platformLabel, defaults, guardRef, onSavingChange, onSuccess, onCancel } = props
      const [view, setView] = React.useState({ phase: 'starting', pairing: null, error: '', remainingMs: 0 })
      const sessionRef = React.useRef(null)
      const aliveRef = React.useRef(true)
      const callbacks = React.useRef({ onSuccess, onCancel, onSavingChange })
      callbacks.current = { onSuccess, onCancel, onSavingChange }
      React.useEffect(() => {
        aliveRef.current = true
        const session = createQrSession({
          api,
          platform,
          settings: buildQrSettings(defaults),
          onUpdate: (next) => {
            if (!aliveRef.current) return
            setView(next)
            if (guardRef) guardRef.current.saving = next.phase === 'saving'
            if (typeof callbacks.current.onSavingChange === 'function') callbacks.current.onSavingChange(next.phase === 'saving')
          },
          onSuccess: (pairing) => {
            if (!aliveRef.current) return
            if (guardRef) { guardRef.current.saving = false; guardRef.current.cancel = null }
            if (typeof callbacks.current.onSavingChange === 'function') callbacks.current.onSavingChange(false)
            if (typeof callbacks.current.onSuccess === 'function') callbacks.current.onSuccess(pairing)
          },
        })
        sessionRef.current = session
        if (guardRef) {
          guardRef.current.saving = false
          guardRef.current.cancel = () => { session.cancel() }
        }
        session.start()
        return () => {
          aliveRef.current = false
          if (guardRef) { guardRef.current.saving = false; guardRef.current.cancel = null }
          session.dispose()
        }
      }, [api, platform])
      const regenerate = () => {
        const session = sessionRef.current
        if (session) session.restart()
      }
      const cancel = () => {
        const session = sessionRef.current
        if (session) session.cancel()
        if (typeof callbacks.current.onCancel === 'function') callbacks.current.onCancel()
      }
      return h(QrPanelView, {
        t,
        platform,
        platformLabel,
        phase: view.phase,
        pairing: view.pairing,
        remainingMs: view.remainingMs,
        error: view.error,
        saving: view.phase === 'saving',
        onRegenerate: regenerate,
        onCancel: cancel,
      })
    }

    function AddAccountModal(props) {
      const { meta, t, actions, api, defaults, onClose, actionError, onQrSuccess } = props
      const modes = addAccountModes(meta.kind)
      const fields = meta.fields || []
      const [tab, setTab] = React.useState(modes.initialTab)
      const [values, setValues] = React.useState({})
      const [label, setLabel] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [qrSaving, setQrSaving] = React.useState(false)
      const valuesRef = React.useRef({})
      const labelRef = React.useRef('')
      const guardRef = React.useRef({ saving: false, cancel: null })
      const close = () => {
        const guard = guardRef.current
        if (guard && guard.saving) return
        if (guard && typeof guard.cancel === 'function') {
          const cancel = guard.cancel
          guard.cancel = null
          try { cancel() } catch (error) { /* noop */ }
        }
        onClose()
      }
      const submit = () => {
        const config = Object.assign({}, values, valuesRef.current)
        const remark = (label || labelRef.current || '').trim()
        for (const field of fields) {
          if (!String(config[field.key] || '').trim()) {
            setError(t('addAccount.required', { field: field.label || field.key }))
            return
          }
        }
        setError('')
        setBusy(true)
        actions.accountCreate({
          platform: meta.platform,
          config,
          label: remark,
        }).then((result) => {
          setBusy(false)
          if (result.ok) onClose()
        })
      }
      const onQrBound = (pairing) => {
        const accountId = pairing && typeof pairing.accountId === 'string' ? pairing.accountId : ''
        if (typeof onQrSuccess === 'function') onQrSuccess(accountId)
      }
      const tabs = modes.showTabs
        ? h(SegmentedTabs, {
          label: t('qr.tabsAria'),
          value: tab,
          disabled: qrSaving,
          onChange: (next) => {
            if (qrSaving) return
            setTab(next)
            setError('')
          },
          items: [
            { value: 'qr', label: t('qr.tabQr') },
            { value: 'manual', label: t('qr.tabManual') },
          ],
        })
        : null
      const qrPanel = modes.hasQr && tab === 'qr'
        ? h(QrBindPanel, {
          key: meta.platform,
          api,
          t,
          platform: meta.platform,
          platformLabel: meta.label || meta.platform,
          defaults,
          guardRef,
          onSavingChange: (next) => setQrSaving(next),
          onSuccess: onQrBound,
          onCancel: close,
        })
        : null
      const manualFields = modes.hasManual && tab === 'manual'
        ? fields.map((field) => h(TextField, {
          key: field.key,
          label: field.label || field.key,
          value: values[field.key] || '',
          secret: field.secret === true,
          disabled: busy,
          onChange: (value) => { valuesRef.current[field.key] = value },
          onCommit: (value) => setValues((prev) => Object.assign({}, prev, { [field.key]: value })),
        }))
        : []
      const manualRemark = modes.hasManual && tab === 'manual'
        ? h(TextField, {
          label: t('addAccount.remark'),
          value: label,
          disabled: busy,
          onChange: (value) => { labelRef.current = value },
          onCommit: setLabel,
        })
        : null
      const showManualFooter = modes.hasManual && tab === 'manual'
      return h(Modal, {
        title: t('addAccount.title', { platform: meta.label || meta.platform }),
        t,
        onClose: close,
        wide: modes.showTabs,
        footer: showManualFooter
          ? h('div', { className: 'imc-modal-actions' },
            h(Btn, { variant: 'ghost', onClick: close }, t('action.cancel')),
            h(Btn, { variant: 'primary', disabled: busy, onClick: submit }, busy ? t('addAccount.adding') : t('addAccount.submit')))
          : null,
      },
      tabs,
      modes.hasManual && tab === 'manual' ? h('div', { className: 'imc-modal-desc' }, t('addAccount.desc')) : null,
      modes.hasManual && tab === 'manual' ? h(ErrorBar, { text: error || actionError, label: t('error.actionFailed') }) : null,
      qrPanel,
      manualFields,
      manualRemark)
    }

    function toSettings(account) {
      const assistant = account.assistant || {}
      const command = account.commandPermissions || {}
      return {
        provider: assistant.provider || '',
        model: assistant.model || '',
        reasoningEffort: assistant.reasoningEffort || '',
        cwd: account.cwd || '',
        permission: account.permission || '',
        agentPreset: account.agentPreset || '',
        sendMode: account.sendMode || 'queue',
        privateAccess: account.privateAccess || 'approved',
        commandPermissions: {
          dm: { enabled: !command.dm || command.dm.enabled !== false },
          group: { enabled: !command.group || command.group.enabled !== false },
        },
      }
    }

    function AccountSettingsModal(props) {
      const { account, t, actions, onClose, actionError } = props
      const [draft, setDraft] = React.useState(() => toSettings(account))
      const [busy, setBusy] = React.useState(false)
      React.useEffect(() => { setDraft(toSettings(account)) }, [account.id])
      const patch = (next) => setDraft((prev) => Object.assign({}, prev, next))
      const command = draft.commandPermissions || {}
      const dmOn = !command.dm || command.dm.enabled !== false
      const groupOn = !command.group || command.group.enabled !== false
      const save = () => {
        setBusy(true)
        actions.accountSettings({ accountId: account.id, settings: draft }).then((result) => {
          setBusy(false)
          if (result.ok) onClose()
        })
      }
      return h(Modal, {
        title: t('settingsModal.title') + ' · ' + (account.label || account.id),
        t,
        onClose,
        wide: true,
        footer: h('div', { className: 'imc-modal-actions' },
          h(Btn, { variant: 'ghost', onClick: onClose }, t('action.close')),
          h(Btn, { variant: 'primary', disabled: busy, onClick: save }, busy ? t('settingsModal.saving') : t('settingsModal.save'))),
      },
      h('div', { className: 'imc-modal-desc' }, t('settingsModal.desc')),
      h(ErrorBar, { text: actionError, label: t('error.actionFailed') }),
      h('div', { className: 'imc-formgrid' },
        h(TextField, {
          label: t('field.provider'),
          value: draft.provider,
          placeholder: t('placeholder.provider'),
          disabled: busy,
          onCommit: (value) => patch({ provider: value }),
        }),
        h(TextField, {
          label: t('field.model'),
          value: draft.model,
          placeholder: t('placeholder.model'),
          disabled: busy,
          onCommit: (value) => patch({ model: value }),
        }),
        h(TextField, {
          label: t('field.reasoningEffort'),
          value: draft.reasoningEffort,
          placeholder: t('placeholder.reasoningEffort'),
          disabled: busy,
          onCommit: (value) => patch({ reasoningEffort: value }),
        }),
        h(TextField, {
          label: t('field.cwd'),
          value: draft.cwd,
          placeholder: t('placeholder.cwd'),
          disabled: busy,
          onCommit: (value) => patch({ cwd: value }),
        }),
        h(TextField, {
          label: t('field.permission'),
          value: draft.permission,
          placeholder: t('placeholder.permission'),
          disabled: busy,
          onCommit: (value) => patch({ permission: value }),
        }),
        h(TextField, {
          label: t('field.agentPreset'),
          value: draft.agentPreset,
          placeholder: t('placeholder.agentPreset'),
          disabled: busy,
          onCommit: (value) => patch({ agentPreset: value }),
        }),
        h(SelectField, {
          label: t('defaults.sendMode'),
          value: draft.sendMode,
          options: optionsForSendMode(t),
          disabled: busy,
          onChange: (value) => patch({ sendMode: value }),
        }),
        h(SelectField, {
          label: t('defaults.privateAccess'),
          value: draft.privateAccess,
          options: optionsForPrivateAccess(t),
          disabled: busy,
          onChange: (value) => patch({ privateAccess: value }),
        })),
      h('div', { className: 'imc-kvrow' },
        h('span', { className: 'imc-kn' }, t('defaults.commandDm')),
        h('span', { className: 'imc-kd' }, t('defaults.commandDmHint')),
        h(Switch, {
          checked: dmOn,
          label: t('defaults.commandDm'),
          disabled: busy,
          onChange: (next) => patch({ commandPermissions: { dm: { enabled: next }, group: { enabled: groupOn } } }),
        })),
      h('div', { className: 'imc-kvrow' },
        h('span', { className: 'imc-kn' }, t('defaults.commandGroup')),
        h('span', { className: 'imc-kd' }, t('defaults.commandGroupHint')),
        h(Switch, {
          checked: groupOn,
          label: t('defaults.commandGroup'),
          disabled: busy,
          onChange: (next) => patch({ commandPermissions: { dm: { enabled: dmOn }, group: { enabled: next } } }),
        })))
    }

    function DiagnoseModal(props) {
      const { account, t, actions, onClose, actionError } = props
      const [result, setResult] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const run = () => {
        setBusy(true)
        actions.diagnose({ accountId: account.id }).then((outcome) => {
          setBusy(false)
          if (outcome.ok) setResult(outcome.value || null)
        })
      }
      React.useEffect(() => { run() }, [account.id])
      const checks = (result && result.checks) || []
      const checkTone = (status) => (status === 'passed' ? 'success' : (status === 'failed' ? 'danger' : 'neutral'))
      const checkLabel = (status) => (status === 'passed' ? t('diagnose.passed') : (status === 'failed' ? t('diagnose.failed') : t('diagnose.unverified')))
      return h(Modal, {
        title: t('diagnose.title') + ' · ' + (account.label || account.id),
        t,
        onClose,
        wide: true,
        footer: h('div', { className: 'imc-modal-actions' },
          h(Btn, { variant: 'ghost', onClick: onClose }, t('action.close')),
          h(Btn, { variant: 'primary', disabled: busy, onClick: run }, busy ? t('diagnose.running') : t('diagnose.run'))),
      },
      h(ErrorBar, { text: actionError, label: t('error.actionFailed') }),
      busy && !result ? h('div', { className: 'imc-loading' }, t('diagnose.running')) : null,
      !busy && !result && !actionError ? h('div', { className: 'imc-loading' }, t('diagnose.empty')) : null,
      result && result.checkedAt ? h('div', { className: 'imc-modal-desc' }, t('diagnose.checkedAt', { time: String(result.checkedAt) })) : null,
      checks.length === 0 && result ? h('div', { className: 'imc-loading' }, t('diagnose.empty')) : null,
      h('div', { className: 'imc-checks' }, checks.map((check) => h('div', { key: check.id, className: 'imc-check' },
        h('div', { className: 'imc-check-head' },
          h('span', { className: 'imc-check-id' }, String(check.id || '')),
          h(Tag, { tone: checkTone(check.status) }, checkLabel(check.status)),
          Number.isFinite(check.durationMs) ? h('span', { className: 'imc-check-meta' }, t('diagnose.duration', { ms: check.durationMs })) : null),
        check.reason ? h('div', { className: 'imc-check-reason' }, t('diagnose.reason', { reason: String(check.reason) })) : null))))
    }

    const SettingsSection = React.memo(function SettingsSection(props) {
      useLocaleTick()
      const t = trWith(props.t)
      const store = props.store
      const api = props.api
      const state = useStoreState(store)
      const actions = React.useMemo(() => makeActions(api, store), [api, store])
      const [modal, setModal] = React.useState(null)
      const [lastAccount, setLastAccount] = React.useState(() => readLastAccount())
      const data = state.data
      const platforms = (data && data.platforms) || []
      const accounts = (data && data.accounts) || []
      const pending = (data && data.pending) || []
      const defaults = data && data.defaults
      const accountById = {}
      for (const account of accounts) accountById[account.id] = account
      const openAccount = (account) => {
        writeLastAccount(account.id)
        setLastAccount(account.id)
        setModal({ kind: 'account', accountId: account.id })
      }
      // 扫码绑定成功：关闭弹窗、刷新 state，并把新账号记为选中项。
      const handleQrSuccess = (accountId) => {
        setModal(null)
        if (accountId) {
          writeLastAccount(accountId)
          setLastAccount(accountId)
        }
        store.invalidate()
      }
      const platformCards = []
      const seen = new Set()
      for (const platform of CHANNEL_ORDER) {
        const meta = platformMetaOf(platforms, platform)
        if (!meta) continue
        seen.add(platform)
        platformCards.push(meta)
      }
      for (const meta of platforms) {
        if (!meta || seen.has(meta.platform)) continue
        platformCards.push(meta)
      }
      const errorText = state.error ? (safeErrorText(state.error) || t('error.loadFailed')) : ''
      const activeAccount = modal && modal.kind === 'account' ? accountById[modal.accountId] : null
      const activeDiagnose = modal && modal.kind === 'diagnose' ? accountById[modal.accountId] : null
      return h('div', { className: 'imc-settings' },
        h('div', { className: 'imc-head' },
          h('div', { className: 'imc-head-text' },
            h('div', { className: 'imc-title' }, t('settings.title')),
            h('div', { className: 'imc-sub' }, t('settings.desc'))),
          h('div', { className: 'imc-head-actions' },
            h(Btn, { variant: 'ghost', onClick: () => store.retry() }, t('action.refresh')))),
        h(ErrorBar, {
          text: errorText || state.actionError,
          label: errorText ? t('error.loadFailed') : t('error.actionFailed'),
          retryLabel: t('action.retry'),
          onRetry: () => store.retry(),
        }),
        !data && !errorText ? h('div', { className: 'imc-loading' }, t('loading')) : null,
        data ? h('div', { className: 'imc-card' },
          h('div', { className: 'imc-card-head' },
            h('span', { className: 'imc-card-title' }, t('platforms.title')),
            h('span', { className: 'imc-card-desc' }, t('platforms.desc'))),
          platformCards.length === 0
            ? h('div', { className: 'imc-loading' }, t('platforms.empty'))
            : h('div', { className: 'imc-grid' }, platformCards.map((meta) => h(PlatformCard, {
              key: meta.platform,
              meta,
              t,
              onAdd: (target) => setModal({ kind: 'add', platform: target.platform }),
            })))) : null,
        data ? h('div', { className: 'imc-card' },
          h('div', { className: 'imc-card-head' },
            h('span', { className: 'imc-card-title' }, t('accounts.title')),
            h('span', { className: 'imc-card-desc' }, '')),
          accounts.length === 0
            ? h('div', { className: 'imc-loading' }, t('accounts.empty'))
            : h('div', { className: 'imc-accounts' }, accounts.map((account) => h(AccountRow, {
              key: account.id,
              account,
              meta: platformMetaOf(platforms, account.platform),
              t,
              actions,
              selected: lastAccount === account.id,
              onOpenSettings: openAccount,
              onDiagnose: (target) => setModal({ kind: 'diagnose', accountId: target.id }),
            })))) : null,
        data && pending.length > 0 ? h('div', { className: 'imc-card' },
          h('div', { className: 'imc-card-head' },
            h('span', { className: 'imc-card-title' }, t('pending.title')),
            h('span', { className: 'imc-card-desc' }, t('pending.desc'))),
          h('div', { className: 'imc-pendings' }, pending.map((item) => h(PendingRow, {
            key: item.accountId + ':' + item.userId,
            item,
            t,
            actions,
            accountLabel: accountById[item.accountId] ? (accountById[item.accountId].label || item.accountId) : item.accountId,
          })))) : null,
        data && defaults ? h(DefaultsSection, { defaults, t, actions }) : null,
        modal && modal.kind === 'add' && platformMetaOf(platforms, modal.platform)
          ? h(AddAccountModal, {
            meta: platformMetaOf(platforms, modal.platform),
            t,
            actions,
            api,
            defaults,
            actionError: state.actionError,
            onClose: () => setModal(null),
            onQrSuccess: handleQrSuccess,
          })
          : null,
        activeAccount ? h(AccountSettingsModal, {
          account: activeAccount,
          t,
          actions,
          actionError: state.actionError,
          onClose: () => setModal(null),
        }) : null,
        activeDiagnose ? h(DiagnoseModal, {
          account: activeDiagnose,
          t,
          actions,
          actionError: state.actionError,
          onClose: () => setModal(null),
        }) : null)
    })

    // ---------------------------------------------------------------- 主栏 IM 频道
    const ChannelsPanel = React.memo(function ChannelsPanel(props) {
      useLocaleTick()
      const t = trWith(props.t)
      const store = props.store
      const openSession = props.openSession
      const openSettings = props.openSettings
      const state = useStoreState(store)
      const [openFailed, setOpenFailed] = React.useState(false)
      const [settingsHint, setSettingsHint] = React.useState(false)
      const data = state.data
      const accounts = (data && data.accounts) || []
      const sessions = (data && data.sessions) || []
      const platforms = (data && data.platforms) || []
      const accountById = {}
      for (const account of accounts) accountById[account.id] = account
      const platformOf = (accountId) => {
        const account = accountById[accountId]
        if (account && account.platform) return account.platform
        return platformOfAccountId(accountId)
      }
      const labelOfPlatform = (platform) => {
        const meta = platformMetaOf(platforms, platform)
        if (meta && meta.label) return meta.label
        return platform || t('panel.platformOther')
      }
      const groups = new Map()
      for (const session of sessions) {
        const platform = platformOf(session.accountId)
        if (!groups.has(platform)) groups.set(platform, [])
        groups.get(platform).push(session)
      }
      const orderedPlatforms = []
      for (const platform of CHANNEL_ORDER) {
        if (groups.has(platform)) orderedPlatforms.push(platform)
      }
      for (const platform of groups.keys()) {
        if (orderedPlatforms.indexOf(platform) === -1) orderedPlatforms.push(platform)
      }
      const sortByTime = (a, b) => {
        const ta = Date.parse(String(a.updatedAt || ''))
        const tb = Date.parse(String(b.updatedAt || ''))
        return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0)
      }
      const onOpen = (sessionId) => {
        setOpenFailed(false)
        let opened = false
        try { opened = openSession(sessionId) } catch (error) { opened = false }
        if (!opened) setOpenFailed(true)
      }
      const onSettings = () => {
        setSettingsHint(false)
        try {
          openSettings(() => setSettingsHint(true))
        } catch (error) {
          setSettingsHint(true)
        }
      }
      const errorText = state.error ? (safeErrorText(state.error) || t('error.loadFailed')) : ''
      const loading = !data && !errorText
      return h('div', { className: 'imc-panel' },
        h('div', { className: 'imc-head' },
          h('div', { className: 'imc-head-text' },
            h('div', { className: 'imc-title' }, t('panel.title')),
            h('div', { className: 'imc-sub' }, t('panel.desc'))),
          h('div', { className: 'imc-head-actions' },
            h(Btn, { variant: 'ghost', onClick: () => store.retry() }, t('action.refresh')),
            h(Btn, { variant: 'primary', onClick: onSettings }, t('panel.openSettings')))),
        settingsHint ? h('div', { className: 'imc-hint' }, t('panel.settingsHint')) : null,
        h(ErrorBar, {
          text: errorText,
          label: t('error.loadFailed'),
          retryLabel: t('action.retry'),
          onRetry: () => store.retry(),
        }),
        loading ? h('div', { className: 'imc-loading' }, t('loading')) : null,
        data && accounts.length === 0 ? h('div', { className: 'imc-empty' }, t('panel.noAccount')) : null,
        data && accounts.length > 0 && sessions.length === 0 ? h('div', { className: 'imc-empty' }, t('panel.empty')) : null,
        data ? orderedPlatforms.map((platform) => {
          const group = groups.get(platform) || []
          return h('div', { key: platform, className: 'imc-pgroup' },
            h('div', { className: 'imc-pgroup-head' },
              h('span', { className: 'imc-pgroup-name' }, labelOfPlatform(platform)),
              h('span', { className: 'imc-pgroup-count' }, t('panel.groupCount', { n: group.length }))),
            group.slice().sort(sortByTime).map((session) => h('button', {
              key: session.sessionId,
              type: 'button',
              className: 'imc-srow',
              title: t('session.open'),
              onClick: () => onOpen(session.sessionId),
            },
            h(PlatformMark, { platform, size: 20 }),
            h('span', { className: 'imc-srow-main' },
              h('span', { className: 'imc-srow-title' }, session.title || session.chatId || session.sessionId),
              h('span', { className: 'imc-srow-meta' },
                session.kind === 'group' ? t('kind.group') : t('kind.dm'),
                ' · ',
                timeLabel(session.updatedAt, t))),
            session.muted ? h(Tag, { tone: 'neutral' }, t('session.muted')) : null,
            session.detached ? h(Tag, { tone: 'warn' }, t('session.detached')) : null)))
        }) : null,
        openFailed ? h('div', { className: 'imc-hint imc-hint-warn' }, t('session.openFailed')) : null)
    })

    // ---------------------------------------------------------------- 侧栏图标 / 会话行徽标
    // sidebar.panellist 只渲染图标（18–20px），标签由 list 元数据的 label thunk 提供。
    function ImPanelIcon(props) {
      const size = Number((props && (props.size || props.iconSize)) || 18)
      const px = Number.isFinite(size) && size > 0 ? size : 18
      return h('svg', {
        width: px,
        height: px,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block', flex: 'none' },
      },
      h('path', { d: 'M3.1 4.4h13.8v8.4h-7.5L5.6 16.1v-3.3H3.1z' }),
      h('path', { d: 'M6.5 7.3h7M6.5 9.9h4.6' }))
    }
    // sidebar.session.row.leading 只对 'im:' 会话生效；其余返回 null，绝不打印日志。
    function SessionImBadge(props) {
      const sessionId = props && props.sessionId
      if (typeof sessionId !== 'string' || sessionId.indexOf('im:') !== 0) return null
      const platform = platformOfSessionId(sessionId)
      return h('span', {
        className: 'imc-rowmark',
        'data-platform': platform || 'im',
        'aria-hidden': 'true',
      }, platformMark(platform))
    }

    // ---------------------------------------------------------------- 导航辅助
    function createOpenSession(ctx) {
      return (sessionId) => {
        if (typeof sessionId !== 'string' || !sessionId) return false
        let workspace = null
        try { workspace = ctx.get ? ctx.get('uiWorkspace') : undefined } catch (error) { workspace = null }
        if (workspace && typeof workspace.openSession === 'function') {
          // 官方签名是 openSession(SessionId)；同时兼容写成对象的宿主实现。
          try { workspace.openSession(sessionId); return true } catch (error) { /* 试下一个形态 */ }
          try { workspace.openSession({ sessionId }); return true } catch (error) { /* 走兜底 */ }
        }
        try {
          if (typeof window !== 'undefined' && typeof window.__dshSessionsOpen === 'function') {
            window.__dshSessionsOpen(sessionId)
            return true
          }
        } catch (error) { /* 兜底失败只返回 false */ }
        return false
      }
    }
    function createSettingsOpener(ctx) {
      const labelOf = () => {
        try { return ctx.locale.bind(NS)('settings.label') } catch (error) { return zh['settings.label'] }
      }
      const normalize = (value) => String(value || '').replace(/\s+/g, '').toLowerCase()
      const isVisible = (node) => {
        try {
          const box = node.getBoundingClientRect()
          return box.width > 0 && box.height > 0
        } catch (error) { return false }
      }
      const findByLabel = (label) => {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null
        const want = normalize(label)
        if (!want) return null
        const nodes = document.querySelectorAll('button,[role="button"],[role="menuitem"],[role="tab"]')
        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i]
          if (normalize(node.textContent) === want && isVisible(node)) return node
        }
        return null
      }
      const pressShortcut = () => {
        try {
          const nav = typeof navigator !== 'undefined' ? navigator : {}
          const isMac = /Mac|iPhone|iPad/.test(String(nav.platform || nav.userAgent || ''))
          const init = { code: 'Comma', key: ',', bubbles: true, cancelable: true, composed: true, altKey: true, metaKey: isMac, ctrlKey: !isMac }
          const targets = [typeof window !== 'undefined' ? window : null, typeof document !== 'undefined' ? document : null]
          for (const target of targets) {
            if (!target || typeof target.dispatchEvent !== 'function' || typeof KeyboardEvent !== 'function') continue
            try { target.dispatchEvent(new KeyboardEvent('keydown', init)) } catch (error) { /* noop */ }
            try { target.dispatchEvent(new KeyboardEvent('keyup', init)) } catch (error) { /* noop */ }
          }
        } catch (error) { /* 键盘不可用时只能提示 */ }
      }
      return (onFail) => {
        const clickNav = () => {
          const node = findByLabel(labelOf())
          if (!node) return false
          try { node.click(); return true } catch (error) { return false }
        }
        if (clickNav()) return
        pressShortcut()
        let attempts = 0
        const timer = setInterval(() => {
          attempts += 1
          if (clickNav()) {
            clearInterval(timer)
            return
          }
          if (attempts >= 20) {
            clearInterval(timer)
            if (typeof onFail === 'function') onFail()
          }
        }, 100)
      }
    }

    // ---------------------------------------------------------------- 样式（只用 --dsw-* token，fallback 除外）
    const CSS = `
.imc-settings,.imc-panel{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary,#191f28);font-size:13px;line-height:1.55}
.imc-settings{padding:2px 0 24px}
.imc-head{display:flex;align-items:flex-start;gap:12px}
.imc-head-text{min-width:0}
.imc-title{font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary,#191f28)}
.imc-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#637182);margin-top:2px}
.imc-head-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none}
.imc-card{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e3e7ed);border-radius:16px;padding:14px}
.imc-card-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:10px}
.imc-card-title{font-size:14px;font-weight:600}
.imc-card-desc{font-size:12px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(196px,1fr));gap:12px}
.imc-pcard{border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px;background:var(--dsw-alias-bg-layer-2,#fff);min-width:0}
.imc-pcard-soon{opacity:.82}
.imc-pcard-top{display:flex;align-items:center;gap:8px;min-width:0}
.imc-pname{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-pdesc{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-pmeta{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#637182);min-height:16px}
.imc-dot{color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-pcard-foot{margin-top:auto;display:flex;align-items:center;gap:8px}
.imc-phint{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2,#edf0f4);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#191f28);border-radius:12px;min-height:28px;padding:4px 10px;font-size:12px;line-height:1.2;font-family:inherit;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap}
.imc-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.imc-btn:disabled{opacity:.55;cursor:default}
.imc-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}
.imc-btn-primary{border-color:transparent;background:var(--dsw-alias-state-business-tertiary,#e8effd);color:var(--dsw-alias-state-business-primary,#4176e6);font-weight:600}
.imc-btn-ghost{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary,#637182)}
.imc-btn-ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary,#191f28)}
.imc-btn-danger{border-color:transparent;background:var(--dsw-alias-state-error-tertiary,rgba(240,68,56,.12));color:var(--dsw-alias-state-error-primary,#f04438);font-weight:600}
.imc-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;border-radius:12px;background:var(--dsw-alias-state-business-tertiary,#e8effd);color:var(--dsw-alias-state-business-primary,#4176e6);font-weight:600;text-align:center;overflow:hidden}
.imc-tag{display:inline-flex;align-items:center;border-radius:999px;padding:1px 8px;font-size:11px;line-height:1.6;background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-secondary,#637182);white-space:nowrap}
.imc-tag-success{background:var(--dsw-alias-state-success-tertiary,#e7f8f0);color:var(--dsw-alias-state-success-primary,#12b76a)}
.imc-tag-warn{background:var(--dsw-alias-state-warn-tertiary,#fdf2e3);color:var(--dsw-alias-state-warn-primary,#f79009)}
.imc-tag-danger{background:var(--dsw-alias-state-error-tertiary,rgba(240,68,56,.12));color:var(--dsw-alias-state-error-primary,#f04438)}
.imc-tag-neutral{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-accounts{display:flex;flex-direction:column;gap:8px}
.imc-account{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;padding:10px;border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff);min-width:0}
.imc-account.imc-selected{background:var(--dsw-alias-state-business-tertiary,#e8effd)}
.imc-rowmain{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.imc-rowhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.imc-rowmeta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary,#637182);min-width:0}
.imc-rowerr{font-size:11px;color:var(--dsw-alias-state-error-primary,#f04438)}
.imc-labelbtn{appearance:none;border:0;background:transparent;padding:0;margin:0;font-family:inherit;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#191f28);cursor:text;max-width:min(280px,60%);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-label-input{min-height:24px;max-width:220px}
.imc-rowactions{margin-left:auto;display:flex;align-items:center;gap:4px;flex-wrap:wrap;justify-content:flex-end;flex:none}
.imc-inline-switch{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-inline-label{white-space:nowrap}
.imc-confirm{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-state-error-primary,#f04438);flex-wrap:wrap}
.imc-confirm-text{max-width:160px}
.imc-busy{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-switch{appearance:none;flex:none;width:34px;height:20px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3,#d5dae2);background:var(--dsw-alias-bg-layer-2,#fff);position:relative;cursor:pointer;padding:0}
.imc-switch i{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:999px;background:var(--dsw-alias-label-tertiary,#98a2b3);transition:left .14s ease,background .14s ease}
.imc-switch.imc-on{border-color:transparent;background:var(--dsw-alias-state-success-primary,#12b76a)}
.imc-switch.imc-on i{left:16px;background:var(--dsw-alias-bg-layer-1,#fff)}
.imc-switch:disabled{opacity:.55;cursor:default}
.imc-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}
.imc-pendings{display:flex;flex-direction:column;gap:8px}
.imc-pending{display:flex;align-items:flex-start;gap:10px;padding:10px;border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff)}
.imc-pending-who{font-size:13px;font-weight:600}
.imc-kvrow{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l2,#edf0f4);min-height:40px}
.imc-kn{flex:none;width:120px;font-size:12px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-kd{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3);flex:1;min-width:0}
.imc-grow{flex:1;min-width:0;flex-direction:row;align-items:center}
.imc-grow .imc-input,.imc-grow .imc-select{flex:1;min-width:0}
.imc-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.imc-flabel{font-size:11px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-input,.imc-select{height:28px;border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#191f28);font-family:inherit;font-size:12px;padding:0 8px;min-width:0;box-sizing:border-box}
.imc-input:focus-visible,.imc-select:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px;border-color:transparent}
.imc-input::placeholder{color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-formgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;margin-bottom:12px}
.imc-error{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-state-error-primary,#f04438);border-radius:12px;background:var(--dsw-alias-state-error-tertiary,rgba(240,68,56,.12));color:var(--dsw-alias-state-error-primary,#f04438);font-size:12px;flex-wrap:wrap}
.imc-error-label{font-weight:600;flex:none}
.imc-error-text{flex:1;min-width:0;overflow-wrap:anywhere}
.imc-loading{font-size:12px;color:var(--dsw-alias-label-secondary,#637182);padding:6px 2px}
.imc-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-hint-warn{color:var(--dsw-alias-state-warn-primary,#f79009)}
.imc-empty{padding:24px 12px;border:1px dashed var(--dsw-alias-border-l2,#edf0f4);border-radius:16px;font-size:12px;color:var(--dsw-alias-label-secondary,#637182);text-align:center}
.imc-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1,rgba(16,24,40,.32));backdrop-filter:var(--dsw-mask-blur,none)}
.imc-modal{width:560px;max-width:100%;max-height:82vh;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e3e7ed);border-radius:16px;box-shadow:var(--dsw-elevation-prominent,0 8px 24px rgba(16,24,40,.18))}
.imc-modal.imc-wide{width:720px}
.imc-modal-head{display:flex;align-items:center;gap:8px;padding:14px 16px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,#edf0f4)}
.imc-modal-title{font-size:14px;font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.imc-x{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#637182);width:28px;height:28px;border-radius:999px;font-size:16px;line-height:1;cursor:pointer;flex:none}
.imc-x:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.imc-modal-body{padding:14px 16px;overflow:auto;display:flex;flex-direction:column;gap:10px;min-height:0}
.imc-modal-foot{padding:10px 16px 14px;border-top:1px solid var(--dsw-alias-border-l2,#edf0f4)}
.imc-modal-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.imc-modal-desc{font-size:12px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-checks{display:flex;flex-direction:column;gap:8px}
.imc-check{border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;padding:8px 10px;display:flex;flex-direction:column;gap:4px}
.imc-check-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.imc-check-id{font-size:12px;font-weight:600;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace)}
.imc-check-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-check-reason{font-size:11px;color:var(--dsw-alias-label-secondary,#637182);overflow-wrap:anywhere}
.imc-panel{padding:16px 24px 24px;max-width:960px;margin:0 auto;width:100%}
.imc-pgroup{display:flex;flex-direction:column;gap:4px}
.imc-pgroup-head{display:flex;align-items:baseline;gap:8px;padding:4px 6px}
.imc-pgroup-name{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#637182)}
.imc-pgroup-count{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-srow{appearance:none;display:flex;align-items:center;gap:10px;width:100%;text-align:left;padding:8px 10px;border:1px solid transparent;border-radius:12px;background:transparent;color:var(--dsw-alias-label-primary,#191f28);font-family:inherit;font-size:13px;cursor:pointer;min-width:0}
.imc-srow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));border-color:var(--dsw-alias-border-l2,#edf0f4)}
.imc-srow:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}
.imc-srow-main{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.imc-srow-title{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-srow-meta{font-size:11px;color:var(--dsw-alias-label-secondary,#637182);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-rowmark{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;border-radius:12px;background:var(--dsw-alias-state-business-tertiary,#e8effd);color:var(--dsw-alias-state-business-primary,#4176e6);font-size:11px;font-weight:600;line-height:1;overflow:hidden}
.imc-ellipsis{max-width:340px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-mono{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace)}
.imc-tabs{display:inline-flex;align-self:flex-start;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.imc-tab{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#637182);font-family:inherit;font-size:12px;line-height:1.4;padding:4px 12px;border-radius:999px;cursor:pointer;white-space:nowrap}
.imc-tab:hover:not(:disabled){color:var(--dsw-alias-label-primary,#191f28)}
.imc-tab.imc-tab-on{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#191f28);font-weight:600}
.imc-tab:disabled{opacity:.55;cursor:default}
.imc-tab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}
.imc-qr{display:flex;flex-direction:column;align-items:center;gap:10px;padding:4px 0 2px}
.imc-qrbox{width:220px;height:220px;display:flex;align-items:center;justify-content:center;padding:8px;border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:16px;background:var(--dsw-alias-bg-layer-1,#fff)}
.imc-qrbox-empty{border-style:dashed}
.imc-qr-img{display:block;width:100%;height:100%;object-fit:contain;image-rendering:pixelated}
.imc-qr-placeholder{font-size:12px;color:var(--dsw-alias-label-tertiary,#98a2b3);text-align:center;padding:0 12px}
.imc-qr-status{font-size:12px;color:var(--dsw-alias-label-secondary,#637182);text-align:center;min-height:18px}
.imc-qr-status-ok{color:var(--dsw-alias-state-success-primary,#12b76a)}
.imc-qr-status-warn{color:var(--dsw-alias-state-warn-primary,#f79009)}
.imc-qr-status-error{color:var(--dsw-alias-state-error-primary,#f04438)}
.imc-qr-timer{font-size:12px;color:var(--dsw-alias-label-secondary,#637182);font-variant-numeric:tabular-nums;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace)}
.imc-qr-reason{font-size:11px;color:var(--dsw-alias-state-error-primary,#f04438);text-align:center;overflow-wrap:anywhere}
.imc-qr-actions{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
`

    // ---------------------------------------------------------------- apply
    return {
      inject: ['slots', 'locale'],
      // 离线测试钩子（不参与运行时逻辑；render-test 直接调用纯函数/纯展示层）。
      __test: {
        addAccountModes,
        buildQrSettings,
        formatRemaining,
        createQrSession,
        QrPanelView,
        SegmentedTabs,
        components: { AddAccountModal, QrBindPanel, SettingsSection },
      },
      apply(ctx) {
        const api = createApi()
        const store = createStore(api)
        const styleTagId = 'dsh-im-style'
        const openSession = createOpenSession(ctx)
        const openSettings = createSettingsOpener(ctx)

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-im: locale')
        ctx.effect(() => {
          let off = null
          try {
            if (ctx.locale && typeof ctx.locale.subscribe === 'function') {
              off = ctx.locale.subscribe(() => {
                for (const fn of Array.from(LOCALE_SUBS)) {
                  try { fn() } catch (error) { /* 单个组件失败不拖垮语言切换 */ }
                }
              })
            }
          } catch (error) { off = null }
          return () => { if (typeof off === 'function') { try { off() } catch (error) { /* noop */ } } }
        }, 'dsh-im: locale-change')
        ctx.effect(() => {
          if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') return () => {}
          const tag = document.createElement('style')
          try {
            tag.id = styleTagId
            tag.setAttribute('data-plugin', '@ponydev/dsh-im')
            tag.textContent = CSS
            document.head.appendChild(tag)
          } catch (error) { /* 样式注入失败不影响功能 */ }
          return () => {
            try {
              if (typeof tag.remove === 'function') tag.remove()
              else if (document.head && typeof document.head.removeChild === 'function') document.head.removeChild(tag)
            } catch (error) { /* noop */ }
          }
        }, 'dsh-im: styles')
        ctx.effect(() => () => store.dispose(), 'dsh-im: store')

        const settingsLabel = () => {
          try { return ctx.locale.bind(NS)('settings.label') } catch (error) { return zh['settings.label'] }
        }
        const panelLabel = () => {
          try { return ctx.locale.bind(NS)('panel.title') } catch (error) { return zh['panel.title'] }
        }

        // ① 设置页
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'im',
          order: 42,
          label: settingsLabel,
          locale: NS,
          inject: () => ({ store, api }),
        }, withBoundary(SettingsSection)))

        // ② 主栏 IM 频道（与侧栏 panellist 的 id 对应）
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'im-channels',
          locale: NS,
          inject: () => ({ store, openSession, openSettings }),
        }, withBoundary(ChannelsPanel)))

        // ③ 侧栏全局面板图标
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'im-channels',
          order: 10,
          label: panelLabel,
          locale: NS,
        }, ImPanelIcon))

        // ④ 会话行前置徽标（只对 im: 会话渲染）
        ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
          name: 'sidebar.session.row.leading',
          id: 'im-badge',
          order: 10,
          locale: NS,
        }, SessionImBadge))
      },
    }
  },
})
