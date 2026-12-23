// dsh-im · Client 半区（手写 ModuleLoader bundle，无构建步骤、零运行时依赖）
// - 设置 → IM 频道：平台卡、账号、待批准私聊、默认设置
// - 主栏 IM 频道：按平台分组的 IM 会话，点击打开对应会话
// - 侧栏全局面板图标（sidebar.panellist）+ 会话行前置徽标（sidebar.session.row.leading）
// - 数据只来自同源 HTTP 契约：POST /im { endpoint, payload }；写操作带 x-dsh-im-client: 1
// - 安全：凭据只在添加账号表单里短暂存在，不写 console / 非必要存储；localStorage 只记上次编辑的账号 id
window.__ModuleLoader__.load({
  id: '@ponydev/dsh-im',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    // 官方 UI primitives（宿主 web 基线模块）；缺失时降级为 null，不阻断其它槽位。
    let P = null
    try { P = require('@deepseek-ai/dsh-client-ui-primitives') } catch (error) { P = null }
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
    const GROUP_ACCESS_VALUES = ['all', 'approved', 'disabled']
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
    const GITHUB_URL = 'https://github.com/PonyDevAI/dsh-im'
    const ISSUES_URL = 'https://github.com/PonyDevAI/dsh-im/issues'

    // #region brand-icons
    // Brand icons adapted from @michengai/dsh-im-connect (Apache-2.0), client.js BrandMark; trademarks belong to their owners.
    const BRAND_ICONS = {
      dingtalk: {
        viewBox: '6 6 36 36',
        paths: [
          { d: 'M14 6h20a8 8 0 0 1 8 8v20a8 8 0 0 1-8 8H14a8 8 0 0 1-8-8V14a8 8 0 0 1 8-8z', fill: '#0285fc' },
          { d: 'm20.178 37.577 3.5-6h-3l2-3c-5.5-1-6.281-3.938-6-4.5.162-.325 2.5 1 6.281 1-8.281-.5-8.281-7-7.781-7.5.423-.424 2.44 1.666 6.564 3.53-9.126-4.314-6.453-11.956-5.064-11.03 3.344 3 9.5 8.5 15 13 .658.538 1 2 0 3.25s-2.5 2.75-3 3.25h2.5z', fill: '#fff' },
        ],
      },
      feishu: {
        viewBox: '0 0 48 48',
        paths: [
          { d: 'M10 8c0 1 7 3.5 14.745 16.744 0 0 4.184-4.363 6.255-5.744 1.5-1 2.712-1.332 2.712-1.332C33.712 15.156 29.5 8 28 8z', fill: '#00d6b9' },
          { d: 'M43.5 18.5c-1-.667-3.65-1.771-6.5-1.5a15 15 0 0 0-3.288.668S32.5 18 31 19c-2.07 1.38-6.255 5.744-6.255 5.744-1.428 1.397-3.05 2.732-5.245 3.756 0 0 7 3 11.5 3 5.063 0 7-3.5 7-3.5 1.5-3.305 3.5-7 5.5-9.5', fill: '#163c9a' },
          { d: 'M4 17.5v17c0 1 6 5.5 15 5.5 10 0 17.05-7.705 19-12 0 0-1.937 3.5-7 3.5-4.5 0-11.5-3-11.5-3-5.117-2.239-10.03-6.577-12.906-9.117C4.974 17.953 4 17.093 4 17.5', fill: '#3370ff' },
        ],
      },
      weixin: {
        viewBox: '0 0 48 48',
        paths: [
          { d: 'M32.8 18.003 32.5 18C25.732 18 20 22.798 20 29c0 1.007.151 1.976.433 2.894A18 18 0 0 1 18.5 32c-1.809 0-3.54-.274-5.137-.775-.394-.123-1.828.696-3.039 1.389-.927.53-1.724.986-1.824.886-.094-.094.169-.718.476-1.448.446-1.06.986-2.346.664-2.552C6.21 27.305 4 23.866 4 20c0-6.627 6.492-12 14.5-12 7.186 0 13.151 4.326 14.3 10.003M16 16a2 2 0 1 1-4 0 2 2 0 0 1 4 0m7 2a2 2 0 1 0 0-4 2 2 0 0 0 0 4', fill: '#07C160', fillRule: 'evenodd', clipRule: 'evenodd' },
          { d: 'M44 29c0 3.362-1.908 6.336-4.833 8.149-.13.08.169.858.446 1.583.237.618.459 1.196.387 1.268-.075.075-.802-.327-1.571-.752-.829-.458-1.706-.942-1.871-.888-1.262.413-2.63.64-4.058.64C26.149 39 21 34.523 21 29s5.149-10 11.5-10S44 23.477 44 29m-6-3.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0M28.5 27a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3', fill: '#07C160', fillRule: 'evenodd', clipRule: 'evenodd' },
        ],
      },
      wecom: {
        viewBox: '0 0 46 46',
        compactViewBox: '4 6 39 34',
        paths: [
          { d: 'M39.743 0H6.257A6.257 6.257 0 0 0 0 6.257v33.487A6.257 6.257 0 0 0 6.257 46h33.487A6.257 6.257 0 0 0 46 39.743V6.257A6.257 6.257 0 0 0 39.743 0', fill: '#fff', hideCompact: true },
          { d: 'M28.856 31.647a.483.483 0 0 0 .06.738 6.2 6.2 0 0 1 1.911 3.725 2.02 2.02 0 1 0 2.16-2.54 6.2 6.2 0 0 1-3.448-1.922.483.483 0 0 0-.683-.001', fill: '#fb6500' },
          { d: 'M37.057 28.448a2 2 0 0 0-.58 1.215 6.2 6.2 0 0 1-1.918 3.454.484.484 0 1 0 .738.616 6.2 6.2 0 0 1 3.725-1.91 2.02 2.02 0 1 0-1.96-3.376z', fill: '#0082ef' },
          { d: 'M31.366 22.75a2.02 2.02 0 0 0 1.215 3.435 6.2 6.2 0 0 1 3.454 1.918.483.483 0 0 0 .829-.27.48.48 0 0 0-.212-.468 6.2 6.2 0 0 1-1.911-3.726 2.02 2.02 0 0 0-3.375-.889', fill: '#2dbc00' },
          { d: 'm30.374 25.907-.037.037a6.2 6.2 0 0 1-3.78 1.978 2.007 2.007 0 0 0-.895 3.374 2.02 2.02 0 0 0 3.435-1.216 6.2 6.2 0 0 1 1.923-3.453.484.484 0 0 0-.646-.72', fill: '#fc0' },
          { d: 'M18.17 8.471c-3.624.4-6.908 1.948-9.266 4.367-.938.956-1.7 2.032-2.262 3.182a11.08 11.08 0 0 0 .78 11.188c.64.968 1.693 2.178 2.654 3.037l-.435 3.423-.048.145c-.012.042-.012.09-.018.133l-.012.108.012.11a1.1 1.1 0 0 0 1.657.852h.018l.067-.049 1.04-.52 3.102-1.56a16 16 0 0 0 4.537.623c1.897.004 3.78-.323 5.564-.968a2.014 2.014 0 0 1-1.373-2.11 13.7 13.7 0 0 1-5.721.568l-.309-.042a14 14 0 0 1-2.056-.43 1.4 1.4 0 0 0-1.1.116l-.085.042-2.552 1.5-.109.066c-.06.036-.09.048-.12.048a.176.176 0 0 1-.164-.181l.097-.393.115-.43.181-.707.212-.787a1.07 1.07 0 0 0-.387-1.19 11.2 11.2 0 0 1-2.577-2.686 8.73 8.73 0 0 1-.629-8.818c.46-.92 1.065-1.773 1.815-2.54 1.935-1.997 4.657-3.267 7.669-3.593a14.3 14.3 0 0 1 3.132 0c2.994.344 5.704 1.633 7.627 3.617a10 10 0 0 1 1.796 2.551 8.7 8.7 0 0 1 .901 3.84c0 .14-.012.279-.018.412a2.015 2.015 0 0 1 2.48.29l.09.109a11 11 0 0 0-1.1-5.733 12.3 12.3 0 0 0-2.238-3.182 15.18 15.18 0 0 0-9.229-4.397 17 17 0 0 0-3.739-.01', fill: '#0082ef' },
        ],
      },
      qq: {
        viewBox: '0 0 24 24',
        paths: [
          { d: 'M21.395 15.035a40 40 0 0 0-.803-2.264l-1.079-2.695c.001-.032.014-.562.014-.836C19.526 4.632 17.351 0 12 0S4.474 4.632 4.474 9.241c0 .274.013.804.014.836l-1.08 2.695a39 39 0 0 0-.802 2.264c-1.021 3.283-.69 4.643-.438 4.673.54.065 2.103-2.472 2.103-2.472 0 1.469.756 3.387 2.394 4.771-.612.188-1.363.479-1.845.835-.434.32-.379.646-.301.778.343.578 5.883.369 7.482.189 1.6.18 7.14.389 7.483-.189.078-.132.132-.458-.301-.778-.483-.356-1.233-.646-1.846-.836 1.637-1.384 2.393-3.302 2.393-4.771 0 0 1.563 2.537 2.103 2.472.251-.03.581-1.39-.438-4.673', fill: '#12B7F5' },
        ],
      },
      telegram: {
        viewBox: '0 0 24 24',
        paths: [
          { d: 'M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z', fill: '#26A5E4' },
        ],
      },
      discord: {
        viewBox: '0 0 65 48',
        compactViewBox: '0 -8.5 65 65',
        paths: [
          { d: 'M41.2351 0C40.6164 1.09866 40.0607 2.2352 39.5556 3.397C34.7569 2.67719 29.8697 2.67719 25.0584 3.397C24.5658 2.2352 23.9976 1.09866 23.3788 0C18.8705 0.770324 14.4759 2.12155 10.3085 4.02841C2.04967 16.2652 -0.185531 28.1863 0.925755 39.9432C5.76238 43.517 11.1799 46.2447 16.951 47.9874C18.2517 46.2447 19.4009 44.3883 20.3859 42.4562C18.5169 41.7616 16.7111 40.8903 14.981 39.88C15.4356 39.5517 15.8776 39.2107 16.307 38.8824C26.4475 43.6559 38.1917 43.6559 48.3449 38.8824C48.7742 39.236 49.2162 39.577 49.6708 39.88C47.9408 40.9029 46.1349 41.7616 44.2533 42.4688C45.2383 44.4009 46.3875 46.2573 47.6882 48C53.4593 46.2573 58.8768 43.5422 63.7134 39.9684C65.0268 26.3299 61.4656 14.5099 54.3054 4.04104C50.1507 2.13418 45.7561 0.782952 41.2478 0.0252565L41.2351 0ZM21.8003 32.7072C18.6811 32.7072 16.0923 29.8785 16.0923 26.3804C16.0923 22.8824 18.5801 20.041 21.7876 20.041C24.9952 20.041 27.5461 22.895 27.4956 26.3804C27.4451 29.8658 24.9826 32.7072 21.8003 32.7072ZM42.8389 32.7072C39.7071 32.7072 37.1436 29.8785 37.1436 26.3804C37.1436 22.8824 39.6314 20.041 42.8389 20.041C46.0465 20.041 48.5848 22.895 48.5343 26.3804C48.4838 29.8658 46.0213 32.7072 42.8389 32.7072Z', fill: '#5865F2' },
        ],
      },
      slack: {
        viewBox: '0 0 127 127',
        paths: [
          { d: 'M27.2 80c0 7.3-5.9 13.2-13.2 13.2C6.7 93.2.8 87.3.8 80c0-7.3 5.9-13.2 13.2-13.2h13.2V80zm6.6 0c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2v33c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V80z', fill: '#E01E5A' },
          { d: 'M47 27c-7.3 0-13.2-5.9-13.2-13.2C33.8 6.5 39.7.6 47 .6c7.3 0 13.2 5.9 13.2 13.2V27H47zm0 6.7c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H13.9C6.6 60.1.7 54.2.7 46.9c0-7.3 5.9-13.2 13.2-13.2H47z', fill: '#36C5F0' },
          { d: 'M99.9 46.9c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H99.9V46.9zm-6.6 0c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V13.8C66.9 6.5 72.8.6 80.1.6c7.3 0 13.2 5.9 13.2 13.2v33.1z', fill: '#2EB67D' },
          { d: 'M80.1 99.8c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V99.8h13.2zm0-6.6c-7.3 0-13.2-5.9-13.2-13.2 0-7.3 5.9-13.2 13.2-13.2h33.1c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H80.1z', fill: '#ECB22E' },
        ],
      },
    }
    // Lark 与飞书共用同一品牌图形。
    BRAND_ICONS.lark = BRAND_ICONS.feishu
    // #endregion brand-icons

    // ---------------------------------------------------------------- i18n
    const zh = {
      'settings.label': 'IM 频道',
      'settings.title': 'IM 频道',
      'settings.desc': '把 Telegram、飞书等即时通讯接到本机 DSH：在聊天里下任务、收回复、批工具、答问题。',
      'platforms.soon': '即将支持',
      'platform.counts': '{n} 个账号 · {m} 在线',
      'platforms.add': '添加账号',
      'platforms.empty': '宿主没有返回平台列表。',
      'pending.title': '待批准的私聊',
      'pending.desc': '开启「私聊需批准」后，新的私聊会先出现在这里等你批准。',
      'pending.approve': '批准',
      'pending.deny': '拒绝',
      'defaults.title': '新账号默认设置',
      'defaults.desc': '新账号继承这些值，可被单账号覆盖。',
      'defaults.provider': '模型供应商',
      'defaults.model': '模型',
      'defaults.reasoningEffort': '推理强度',
      'defaults.cwd': '工作区',
      'defaults.permission': '权限',
      'defaults.agentPreset': 'Agent 预设',
      'defaults.sendMode': '发送模式',
      'defaults.privateAccess': '私聊准入',
      'defaults.groupAccess': '群聊准入',
      'defaults.skipInterimText': '只发送最终回复',
      'defaults.skipInterimTextHint': '带工具调用的过程文字不发送，只发最终答复。',
      'defaults.segmentReply': '分段回复',
      'defaults.segmentReplyHint': '模型用独占一行的 <<<MSG>>> 分隔时，拆成多条消息逐条发送。',
      'defaults.segmentDelay': '分段间隔（秒）',
      'defaults.sessionIdleMinutes': '空闲后新会话（分钟）',
      'defaults.sessionIdleMinutesHint': '0 = 关闭；超过该时长再来消息会新开会话，旧会话保留。',
      'defaults.commandDm': '私聊命令',
      'defaults.commandGroup': '群聊命令',
      'defaults.commandDmHint': '允许在私聊里执行斜杠命令。',
      'defaults.commandGroupHint': '允许在群聊里执行斜杠命令。',
      'option.default': '默认',
      'option.sendQueue': '排队（等当前回合结束）',
      'option.sendSteer': '插入（立即引导当前回合）',
      'option.accessApproved': '需要批准',
      'option.accessAll': '全部允许',
      'option.groupAll': '允许所有群成员',
      'option.groupApproved': '仅已批准用户',
      'option.groupDisabled': '禁用群聊',
      'account.statusConnected': '已连接',
      'account.statusConnecting': '连接中',
      'account.statusStopped': '已停止',
      'account.statusReceivePaused': '接收已暂停',
      'account.receive': '接收消息',
      'account.reconnect': '重连',
      'account.removeYes': '删除',
      'account.removeNo': '取消',
      'account.removeConfirm': '确认删除该账号？',
      'account.remarkPlaceholder': '备注名',
      'account.remarkAria': '编辑备注名',
      'account.busy': '处理中…',
      'diagnose.running': '诊断中…',
      'diagnose.empty': '还没有诊断结果。',
      'diagnose.passed': '通过',
      'diagnose.failed': '失败',
      'diagnose.unverified': '未验证',
      'diagnose.reason': '原因：{reason}',
      'diagnose.duration': '{ms} ms',
      'diagnose.checkedAt': '检查时间：{time}',
      'settingsModal.saving': '保存中…',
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
      'action.github': 'GitHub',
      'action.issues': '问题反馈',
      'action.checkUpdate': '检查更新',
      'action.checking': '检查中…',
      'action.copy': '复制',
      'action.copied': '已复制',
      'update.title': 'IM 更新',
      'update.current': '运行版本',
      'update.latest': '最新版本',
      'update.unknown': '未知',
      'update.statusLatest': '已是最新版本',
      'update.statusAvailable': '发现新版本 {version}',
      'update.statusFailed': '检查失败：{message}',
      'update.availableDot': '有新版本可用',
      'update.noAutoUpdate': '本插件不提供自更新，请在 DSH 插件页更新。',
      'update.command': '升级命令',
      'update.recheck': '重新检查',
      'action.retry': '重试',
      'action.cancel': '取消',
      'action.close': '关闭',
      'error.loadFailed': '读取 IM 状态失败',
      'error.actionFailed': '操作失败',
      'loading': '加载中…',
      'qr.tabsAria': '绑定方式',
      'qr.bindTitle': '配置 {platform}',
      'qr.tabQr': '扫码绑定',
      'qr.tabManual': '手动配置',
      'qr.generating': '正在生成二维码…',
      'qr.scanHint': '请使用 {platform} 扫描二维码，自动创建机器人。',
      'qr.manualHint': '填写平台凭据完成手动配置。',
      'qr.reasonNetwork': '网络请求失败，请检查网络或代理。',
      'qr.reasonExpired': '二维码已过期，请重新生成。',
      'qr.reasonFailed': '二维码生成失败，请重试。',
      'qr.reasonUnsupported': '当前平台暂不支持扫码，请改用手动配置。',
      'qr.alt': '{platform} 绑定二维码',
      'qr.scanned': '已扫码，请在手机上确认',
      'qr.saving': '正在保存账号…',
      'qr.saved': '绑定成功，频道已连接',
      'qr.regenerate': '重新生成二维码',
      'qr.expiresIn': '二维码 {time} 后过期',
      'panel.title': 'IM 频道',
      'panel.desc': '按平台分组的 IM 会话；点一行打开对应会话。',
      'panel.settingsHint': '请到 设置 → IM 频道 管理账号。',
      'panel.empty': '还没有 IM 会话。通过 IM 下达第一个任务后，会话会出现在这里。',
      'panel.noAccount': '还没有连接任何 IM 账号。',
      'panel.groupCount': '{n} 个会话',
      'inspector.title': '{platform}账号 {n}',
      'inspector.empty': '从左侧选择一个账号查看设置。',
      'inspector.more': '更多设置',
      'inspector.check': '检查连接',
      'inspector.remove': '移除接入',
      'account.statusDisconnected': '未连接',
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
      'settings.label': 'IM channels',
      'settings.title': 'IM channels',
      'settings.desc': 'Connect Telegram, Feishu and other IM apps to local DSH: send tasks and receive replies in chat.',
      'platforms.soon': 'Coming soon',
      'platform.counts': 'Accounts {n} · online {m}',
      'platforms.add': 'Add account',
      'platforms.empty': 'The host returned no platform list.',
      'pending.title': 'Pending DM approvals',
      'pending.desc': 'With DM approval on, new direct messages wait here until approved.',
      'pending.approve': 'Approve',
      'pending.deny': 'Deny',
      'defaults.title': 'New account defaults',
      'defaults.desc': 'New accounts inherit these values; a single account can override them.',
      'defaults.provider': 'Provider',
      'defaults.model': 'Model',
      'defaults.reasoningEffort': 'Reasoning effort',
      'defaults.cwd': 'Workspace',
      'defaults.permission': 'Permission',
      'defaults.agentPreset': 'Agent preset',
      'defaults.sendMode': 'Send mode',
      'defaults.privateAccess': 'DM access',
      'defaults.groupAccess': 'Group access',
      'defaults.skipInterimText': 'Only final replies',
      'defaults.skipInterimTextHint': 'Skip interim narration on tool-call messages; send only final answers.',
      'defaults.segmentReply': 'Segmented replies',
      'defaults.segmentReplyHint': 'Split a reply at standalone <<<MSG>>> lines into several messages.',
      'defaults.segmentDelay': 'Segment delay (s)',
      'defaults.sessionIdleMinutes': 'Idle new session (min)',
      'defaults.sessionIdleMinutesHint': '0 = off; a new session starts after this idle gap; old sessions stay.',
      'defaults.commandDm': 'DM commands',
      'defaults.commandGroup': 'Group commands',
      'defaults.commandDmHint': 'Allow slash commands in direct messages.',
      'defaults.commandGroupHint': 'Allow slash commands in group chats.',
      'option.default': 'Default',
      'option.sendQueue': 'Queue (wait for the current turn)',
      'option.sendSteer': 'Steer (guide the current turn)',
      'option.accessApproved': 'Require approval',
      'option.accessAll': 'Allow all',
      'option.groupAll': 'All group members',
      'option.groupApproved': 'Approved users only',
      'option.groupDisabled': 'Disable group chats',
      'account.statusConnected': 'Connected',
      'account.statusConnecting': 'Connecting',
      'account.statusStopped': 'Stopped',
      'account.statusReceivePaused': 'Receiving paused',
      'account.receive': 'Receive messages',
      'account.reconnect': 'Reconnect',
      'account.removeYes': 'Remove',
      'account.removeNo': 'Cancel',
      'account.removeConfirm': 'Remove this account?',
      'account.remarkPlaceholder': 'Remark',
      'account.remarkAria': 'Edit remark',
      'account.busy': 'Working…',
      'diagnose.running': 'Diagnosing…',
      'diagnose.empty': 'No diagnosis result yet.',
      'diagnose.passed': 'Passed',
      'diagnose.failed': 'Failed',
      'diagnose.unverified': 'Unverified',
      'diagnose.reason': 'Reason: {reason}',
      'diagnose.duration': '{ms} ms',
      'diagnose.checkedAt': 'Checked at: {time}',
      'settingsModal.saving': 'Saving…',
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
      'action.github': 'GitHub',
      'action.issues': 'Issues',
      'action.checkUpdate': 'Check for updates',
      'action.checking': 'Checking…',
      'action.copy': 'Copy',
      'action.copied': 'Copied',
      'update.title': 'IM update',
      'update.current': 'Running version',
      'update.latest': 'Latest version',
      'update.unknown': 'Unknown',
      'update.statusLatest': 'Up to date',
      'update.statusAvailable': 'New version {version}',
      'update.statusFailed': 'Check failed: {message}',
      'update.availableDot': 'An update is available',
      'update.noAutoUpdate': 'This plugin does not self-update. Update it from the DSH plugins page.',
      'update.command': 'Upgrade command',
      'update.recheck': 'Check again',
      'action.retry': 'Retry',
      'action.cancel': 'Cancel',
      'action.close': 'Close',
      'error.loadFailed': 'Failed to load IM state',
      'error.actionFailed': 'Action failed',
      'loading': 'Loading…',
      'qr.tabsAria': 'Binding method',
      'qr.bindTitle': 'Set up {platform}',
      'qr.tabQr': 'Scan to bind',
      'qr.tabManual': 'Manual setup',
      'qr.generating': 'Generating QR code…',
      'qr.scanHint': 'Scan the QR code with {platform} to create the bot automatically.',
      'qr.manualHint': 'Fill in the platform credentials to set up manually.',
      'qr.reasonNetwork': 'Network request failed. Check the network or proxy.',
      'qr.reasonExpired': 'The QR code expired. Generate a new one.',
      'qr.reasonFailed': 'Could not generate the QR code. Try again.',
      'qr.reasonUnsupported': 'This platform does not support QR binding yet. Use manual setup.',
      'qr.alt': '{platform} binding QR code',
      'qr.scanned': 'Scanned — confirm on your phone',
      'qr.saving': 'Saving the account…',
      'qr.saved': 'Bound successfully — channel connected.',
      'qr.regenerate': 'Generate a new QR code',
      'qr.expiresIn': 'Code expires in {time}',
      'panel.title': 'IM channels',
      'panel.desc': 'IM sessions grouped by platform; click a row to open it.',
      'panel.settingsHint': 'Manage accounts in Settings → IM.',
      'panel.empty': 'No IM sessions yet. The first task sent through IM will show up here.',
      'panel.noAccount': 'No IM account is connected yet.',
      'panel.groupCount': '{n} sessions',
      'inspector.title': '{platform} account {n}',
      'inspector.empty': 'Select an account on the left to view its settings.',
      'inspector.more': 'More settings',
      'inspector.check': 'Check connection',
      'inspector.remove': 'Remove access',
      'account.statusDisconnected': 'Disconnected',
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
      for (const key of ['provider', 'model', 'reasoningEffort', 'cwd', 'permission', 'agentPreset', 'privateAccess', 'groupAccess', 'sendMode']) {
        const value = source[key]
        if (typeof value === 'string' && value) out[key] = value
      }
      if (source.commandPermissions && typeof source.commandPermissions === 'object') out.commandPermissions = source.commandPermissions
      for (const key of ['skipInterimText', 'segmentReply']) if (typeof source[key] === 'boolean') out[key] = source[key]
      for (const key of ['segmentDelayMinSecs', 'segmentDelayMaxSecs', 'sessionIdleMinutes']) if (Number.isFinite(source[key])) out[key] = source[key]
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
        updateCheck: (payload) => unwrap('update-check', payload),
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

    // ---------------------------------------------------------------- 控件（全部委托 DSH primitives，不覆写其度量）
    // 这里只做「语义 props → primitives props」的映射；不产出自定义按钮/开关/标签/弹窗几何。
    function Btn(props) {
      const variant = props.variant === 'primary' ? 'primary' : (props.variant === 'ghost' ? 'ghost' : 'outline')
      return h(P.Button, {
        variant,
        size: 'sm',
        disabled: props.disabled === true,
        title: props.title || undefined,
        'aria-label': props.ariaLabel || undefined,
        onClick: props.disabled === true ? undefined : props.onClick,
      }, props.children)
    }
    function Switch(props) {
      return h(P.Switch, {
        checked: props.checked === true,
        onChange: props.onChange,
        label: props.label || '',
        disabled: props.disabled === true,
        title: props.title || undefined,
      })
    }
    function Tag(props) {
      const tones = { success: 'success', warn: 'warning', danger: 'danger', neutral: 'neutral', business: 'info' }
      return h(P.Tag, { tone: tones[props.tone] || 'outline' }, props.children)
    }
    // 内联小图标（单色 currentColor，不使用品牌色）。
    function IconGithub(props) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z' }))
    }
    function IconIssue(props) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M2 3.5h12v8H8.2L5 14.2V11.5H2z' }),
        h('path', { d: 'M5.4 6.4h5.2M5.4 8.6h3.4' }))
    }
    function IconRefresh(props) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M13.2 6.4A5.5 5.5 0 1 0 13.4 10' }),
        h('path', { d: 'M13.4 2.6v3.8H9.6' }))
    }
    function IconCopy(props) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('rect', { x: 5.4, y: 5.4, width: 8, height: 8, rx: 2 }),
        h('path', { d: 'M10.6 5.4V4.2a1.6 1.6 0 0 0-1.6-1.6H4.2a1.6 1.6 0 0 0-1.6 1.6v4.8a1.6 1.6 0 0 0 1.6 1.6h1.2' }))
    }

    // 原生下拉（DSH 0.2.1-rc.2 primitives 未导出 Select；样式走 token，几何为与 im-connect 对齐的受控例外）。
    function NativeSelect(props) {
      return h('label', { className: cn('imc-bind-field', props.className) },
        props.label ? h('span', { className: 'imc-flabel' }, props.label) : null,
        h('select', {
          className: 'imc-select',
          value: props.value == null ? '' : String(props.value),
          disabled: props.disabled === true,
          onChange: (event) => props.onChange(event.target.value),
        }, (props.options || []).map((option) => h('option', { key: option.value, value: option.value }, option.label))))
    }

    function catalogWorkspaceOptions(catalog, t) {
      const options = [{ value: '', label: t('option.default') }]
      for (const item of (catalog && catalog.workspaces) || []) {
        if (!item || typeof item.path !== 'string') continue
        options.push({ value: item.path, label: String(item.title || '') || item.path })
      }
      return options
    }
    function catalogModelOptions(catalog, t) {
      const options = [{ value: '', label: t('option.default') }]
      for (const provider of (catalog && catalog.providers) || []) {
        for (const model of (provider && provider.models) || []) {
          options.push({
            value: String(provider.id) + '::' + String(model.id),
            label: String(provider.name || provider.id) + ' / ' + String(model.name || model.id),
          })
        }
      }
      return options
    }
    function catalogPermissionOptions(catalog, t) {
      const options = [{ value: '', label: t('option.default') }]
      for (const item of (catalog && catalog.permissions) || []) {
        if (item && typeof item.value === 'string') options.push({ value: item.value, label: String(item.name || item.value) })
      }
      return options
    }
    function catalogAgentPresetOptions(catalog, t) {
      const options = [{ value: '', label: t('option.default') }]
      for (const item of (catalog && catalog.agentPresets) || []) {
        if (item && typeof item.id === 'string') options.push({ value: item.id, label: String(item.name || item.id) })
      }
      return options
    }
    function splitModelValue(value) {
      const text = String(value || '')
      const index = text.indexOf('::')
      if (index <= 0) return { provider: '', model: '' }
      return { provider: text.slice(0, index), model: text.slice(index + 2) }
    }
    function modelValueOf(settings) {
      const provider = settings && settings.provider ? String(settings.provider) : ''
      const model = settings && settings.model ? String(settings.model) : ''
      return provider && model ? provider + '::' + model : ''
    }

    /** 品牌 Logo：支持 16/24/26 三档；未知平台回退为中性字母标（不带品牌色）。 */
    function PlatformLogo(props) {
      const platform = String(props.platform || '')
      const rawSize = Number(props.size)
      const size = rawSize === 16 || rawSize === 24 || rawSize === 26 ? rawSize : 24
      const spec = BRAND_ICONS[platform]
      if (!spec) {
        return h('span', {
          className: cn('imc-logo', 'imc-logo-fallback', props.className),
          style: { width: size + 'px', height: size + 'px' },
          'aria-hidden': 'true',
        }, platformMark(platform))
      }
      const compact = props.compact === true
      const viewBox = compact && spec.compactViewBox ? spec.compactViewBox : spec.viewBox
      const paths = spec.paths.filter((path) => !(compact && path.hideCompact))
      return h('span', {
        className: cn('imc-logo', props.className),
        style: { width: size + 'px', height: size + 'px' },
        'aria-hidden': 'true',
      }, h('svg', {
        width: size,
        height: size,
        viewBox,
        xmlns: 'http://www.w3.org/2000/svg',
        fill: 'none',
        focusable: 'false',
        'aria-hidden': 'true',
      }, paths.map((path, index) => h('path', {
        key: index,
        d: path.d,
        fill: path.fill,
        fillRule: path.fillRule,
        clipRule: path.clipRule,
      }))))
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
        h(P.Input, {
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
    // 枚举选择用官方 SegmentedTabs（无 Select primitive），保持调用方 options/value/onChange 语义。
    function SelectField(props) {
      const uid = typeof React.useId === 'function' ? React.useId() : String(Math.random()).slice(2)
      const items = (props.options || []).map((option, index) => ({
        value: option.value,
        label: option.label,
        id: 'im-seg-' + uid + '-' + index,
        panelId: 'im-seg-panel-' + uid + '-' + index,
      }))
      return h('label', { className: cn('imc-field', props.className) },
        props.label ? h('span', { className: 'imc-flabel' }, props.label) : null,
        h(P.SegmentedTabs, {
          items,
          value: props.value == null ? '' : String(props.value),
          label: props.label || '',
          onChange: props.onChange,
        }))
    }
    function Modal(props) {
      const t = props.t || makeT(zh)
      return h(P.Modal, {
        open: true,
        onClose: props.onClose,
        title: props.title,
        closeLabel: t('action.close'),
        className: props.wide ? 'imc-modal-wide' : undefined,
        contentClassName: 'imc-modal-content',
        footer: props.footer || undefined,
      }, props.children)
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
    function optionsForGroupAccess(t) {
      return GROUP_ACCESS_VALUES.map((value) => ({ value, label: value === 'approved' ? t('option.groupApproved') : value === 'disabled' ? t('option.groupDisabled') : t('option.groupAll') }))
    }
    function accountStatusOf(account, t) {
      if (account.receiveEnabled === false) return { tone: 'warn', text: t('account.statusReceivePaused') }
      if (account.online) return { tone: 'success', text: t('account.statusConnected') }
      if (account.enabled === false) return { tone: 'neutral', text: t('account.statusStopped') }
      if (account.lastError) return { tone: 'warn', text: t('account.statusDisconnected') }
      return { tone: 'warn', text: t('account.statusConnecting') }
    }
    /** 账号 id 脱敏截断：保留平台前缀与尾部 4 位，中间省略。 */
    function maskAccountId(accountId) {
      const text = String(accountId || '')
      if (text.length <= 12) return text
      const head = text.slice(0, Math.max(4, text.indexOf('_') + 1))
      return head + '…' + text.slice(-4)
    }
    /** 平台卡分组：按 CHANNEL_ORDER，账号嵌套进所属平台。 */
    function platformGroups(platforms, accounts) {
      const byPlatform = new Map()
      for (const account of accounts || []) {
        const platform = String(account.platform || '')
        if (!byPlatform.has(platform)) byPlatform.set(platform, [])
        byPlatform.get(platform).push(account)
      }
      const groups = []
      const seen = new Set()
      const metas = []
      for (const platform of CHANNEL_ORDER) {
        const meta = platformMetaOf(platforms, platform)
        if (meta) metas.push(meta)
      }
      for (const meta of platforms || []) {
        if (meta && metas.every((item) => item.platform !== meta.platform)) metas.push(meta)
      }
      for (const meta of metas) {
        seen.add(meta.platform)
        groups.push({ meta, accounts: byPlatform.get(meta.platform) || [] })
      }
      for (const platform of byPlatform.keys()) {
        if (seen.has(platform)) continue
        groups.push({ meta: { platform, label: platform, implemented: false, fields: [] }, accounts: byPlatform.get(platform) || [] })
      }
      return groups
    }
    /** 默认展开「上次选中账号」所在平台；没有则全部收起。 */
    function initialExpandedPlatform(groups, lastAccount) {
      if (!lastAccount) return ''
      for (const group of groups) {
        if (group.accounts.some((account) => account.id === lastAccount)) return group.meta.platform
      }
      return ''
    }

    function PlatformCard(props) {
      const { meta, accounts, t, expanded, selectedId, onToggle, onAdd, onSelect } = props
      const implemented = meta.implemented === true
      const canExpand = accounts.length > 0
      const online = accounts.filter((account) => account.online === true).length
      return h('div', { className: cn('imc-pcard', implemented ? null : 'imc-pcard-soon', canExpand && expanded ? 'imc-pcard-open' : null), 'data-platform': meta.platform },
        h('div', { className: 'imc-phead' },
          h('button', {
            type: 'button',
            className: 'imc-phead-toggle',
            'aria-expanded': canExpand ? (expanded ? 'true' : 'false') : undefined,
            'aria-label': (meta.label || meta.platform) + ' ' + t('platform.counts', { n: accounts.length, m: online }),
            disabled: !canExpand,
            onClick: canExpand ? onToggle : undefined,
          },
          h(PlatformLogo, { platform: meta.platform, size: 24, compact: true }),
          h('span', { className: 'imc-pname' }, meta.label || meta.platform),
          h('span', { className: 'imc-pcount' }, t('platform.counts', { n: accounts.length, m: online })),
          implemented ? null : h(Tag, { tone: 'neutral' }, t('platforms.soon')),
          canExpand ? h('span', { className: 'imc-pcaret', 'aria-hidden': 'true' }, expanded ? '▾' : '▸') : null),
          implemented
            ? h(Btn, { variant: 'ghost', className: 'imc-padd', onClick: () => onAdd(meta) }, t('platforms.add'))
            : null),
        canExpand && expanded
          ? h('div', { className: 'imc-plist', role: 'group', 'aria-label': meta.label || meta.platform },
            accounts.map((account) => h(AccountRow, {
              key: account.id,
              account,
              t,
              selected: selectedId === account.id,
              onSelect,
            })))
          : null,
        )
    }

    function AccountRow(props) {
      const { account, t, selected, onSelect } = props
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(account.label || '')
      const [busy, setBusy] = React.useState(false)
      React.useEffect(() => { setDraft(account.label || '') }, [account.label])
      const status = accountStatusOf(account, t)
      const commitLabel = () => {
        setEditing(false)
        const next = draft.trim()
        if (next === String(account.label || '').trim()) return
        setBusy(true)
        actions.accountLabel({ accountId: account.id, label: next }).finally(() => setBusy(false))
      }
      const actions = props.actions
      return h('div', {
        className: cn('imc-arow', selected ? 'imc-selected' : null),
        role: 'button',
        tabIndex: 0,
        'aria-pressed': selected ? 'true' : 'false',
        'data-account': account.id,
        onClick: () => onSelect(account),
        onKeyDown: (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          onSelect(account)
        },
      },
      editing
        ? h(P.Input, {
          className: 'imc-label-edit',
          value: draft,
          autoFocus: true,
          'aria-label': t('account.remarkAria'),
          placeholder: t('account.remarkPlaceholder'),
          onClick: (event) => event.stopPropagation(),
          onChange: (event) => setDraft(event.target.value),
          onBlur: commitLabel,
          onKeyDown: (event) => {
            if (event.key === 'Enter') { event.preventDefault(); commitLabel() }
            else if (event.key === 'Escape') { setDraft(account.label || ''); setEditing(false) }
          },
        })
        : h('span', {
          className: 'imc-aremark',
          title: t('account.remarkAria'),
          onDoubleClick: (event) => { event.stopPropagation(); setDraft(account.label || ''); setEditing(true) },
        }, account.label || account.id),
      h(Tag, { tone: status.tone }, status.text),
      busy ? h('span', { className: 'imc-busy' }, t('account.busy')) : null,
      h('span', { className: 'imc-arow-receive', onClick: (event) => event.stopPropagation() },
        h('span', { className: 'imc-inline-label' }, t('account.receive')),
        h(Switch, {
          checked: account.receiveEnabled === true,
          label: t('account.receive'),
          disabled: busy,
          onChange: (next) => {
            setBusy(true)
            actions.accountReceive({ accountId: account.id, receiveEnabled: next }).finally(() => setBusy(false))
          },
        })))
    }

    function PendingRow(props) {
      const { item, t, actions, accountLabel } = props
      const [busy, setBusy] = React.useState(false)
      const who = item.username || item.userId || ''
      const withBusy = (fn) => {
        setBusy(true)
        Promise.resolve(fn()).finally(() => setBusy(false))
      }
      return h('div', { className: 'imc-pending-row' },
        h('span', { className: 'imc-pending-who' }, who + ' · ' + (accountLabel || item.accountId)),
        h(Btn, { variant: 'primary', disabled: busy, onClick: () => withBusy(() => actions.accountApprove({ accountId: item.accountId, userId: item.userId })) }, t('pending.approve')),
        h(Btn, { variant: 'ghost', disabled: busy, onClick: () => withBusy(() => actions.accountDeny({ accountId: item.accountId, userId: item.userId })) }, t('pending.deny')))
    }

    function PendingBlock(props) {
      const { items, t, actions, accountLabelOf } = props
      return h('div', { className: 'imc-pendingblock', role: 'region', 'aria-label': t('pending.title') },
        h('div', { className: 'imc-pending-head' },
          h(Tag, { tone: 'warn' }, t('pending.title')),
          h('span', { className: 'imc-pending-desc' }, t('pending.desc'))),
        h('div', { className: 'imc-pending-list' }, items.map((item) => h(PendingRow, {
          key: item.accountId + ':' + item.userId,
          item,
          t,
          actions,
          accountLabel: accountLabelOf(item.accountId),
        }))))
    }

    function DefaultsSection(props) {
      const { defaults, t, actions, embedded } = props
      const [draft, setDraft] = React.useState(defaults)
      React.useEffect(() => { setDraft(defaults) }, [defaults])
      const commit = (patch) => {
        setDraft((prev) => Object.assign({}, prev, patch))
        actions.defaultsSet({ defaults: patch })
      }
      const command = draft.commandPermissions || {}
      const dmOn = !command.dm || command.dm.enabled !== false
      const groupOn = !command.group || command.group.enabled !== false
      return h('div', { className: cn(embedded ? 'imc-defaults' : 'imc-card') },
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
          h('span', { className: 'imc-kn' }, t('defaults.groupAccess')),
          h(SelectField, {
            className: 'imc-grow',
            value: draft.groupAccess || 'all',
            options: optionsForGroupAccess(t),
            onChange: (value) => commit({ groupAccess: value }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.skipInterimText')),
          h('span', { className: 'imc-kd' }, t('defaults.skipInterimTextHint')),
          h(Switch, {
            checked: draft.skipInterimText === true,
            label: t('defaults.skipInterimText'),
            onChange: (next) => commit({ skipInterimText: next }),
          })),
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.segmentReply')),
          h('span', { className: 'imc-kd' }, t('defaults.segmentReplyHint')),
          h(Switch, {
            checked: draft.segmentReply === true,
            label: t('defaults.segmentReply'),
            onChange: (next) => commit({ segmentReply: next }),
          })),
        draft.segmentReply === true
          ? h('div', { className: 'imc-kvrow' },
            h('span', { className: 'imc-kn' }, t('defaults.segmentDelay')),
            h(TextField, {
              className: 'imc-grow',
              value: String(draft.segmentDelayMinSecs == null ? 1 : draft.segmentDelayMinSecs) + '-' + String(draft.segmentDelayMaxSecs == null ? 2 : draft.segmentDelayMaxSecs),
              placeholder: '1-2',
              onCommit: (value) => {
                const m = /^\s*(\d+)\s*[-~]\s*(\d+)\s*$/.exec(String(value || ''))
                if (!m) return
                const a = Math.max(0, Math.min(60, Number(m[1])))
                const b = Math.max(a, Math.min(60, Number(m[2])))
                commit({ segmentDelayMinSecs: a, segmentDelayMaxSecs: b })
              },
            })) : null,
        h('div', { className: 'imc-kvrow' },
          h('span', { className: 'imc-kn' }, t('defaults.sessionIdleMinutes')),
          h('span', { className: 'imc-kd' }, t('defaults.sessionIdleMinutesHint')),
          h(TextField, {
            className: 'imc-grow',
            value: String(draft.sessionIdleMinutes == null ? 0 : draft.sessionIdleMinutes),
            placeholder: '0',
            onCommit: (value) => { const n = Number(value); if (Number.isFinite(n)) commit({ sessionIdleMinutes: Math.max(0, Math.min(1440, Math.round(n))) }) },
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
      const items = (props.items || []).map((item, index) => ({
        value: item.value,
        label: item.label,
        id: 'im-tab-' + index,
        panelId: 'im-tab-panel-' + index,
      }))
      return h(P.SegmentedTabs, {
        items,
        value: props.value,
        label: props.label || '',
        className: props.className,
        onChange: props.onChange,
      })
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
    function qrReasonText(error, t) {
      const code = String(error || '')
      if (code.indexOf('network') >= 0) return t('qr.reasonNetwork')
      if (code.indexOf('expired') >= 0) return t('qr.reasonExpired')
      if (code.indexOf('unsupported') >= 0) return t('qr.reasonUnsupported')
      return t('qr.reasonFailed')
    }

    function QrPanelView(props) {
      const t = props.t || makeT(zh)
      const phase = props.phase || 'starting'
      const pairing = props.pairing || {}
      const remainingMs = typeof props.remainingMs === 'number' ? props.remainingMs : 0
      const saving = phase === 'saving' || props.saving === true
      const hasExpiry = Boolean(pairing) && typeof pairing.expiresAt === 'number'
      const localExpired = phase === 'expired' || (phase === 'waiting' && hasExpiry && remainingMs <= 0)
      const failed = phase === 'failed'
      const image = typeof pairing.qrImage === 'string' ? pairing.qrImage : ''
      const showImage = Boolean(image) && !localExpired && !failed
      const reason = typeof props.error === 'string' && props.error ? props.error : (typeof pairing.error === 'string' ? pairing.error : '')
      const platformLabel = props.platformLabel || props.platform || ''
      return h('div', { className: 'imc-qr', 'data-phase': phase },
        showImage
          ? h('div', { className: 'imc-qr-hint' }, phase === 'scanned' ? t('qr.scanHint', { platform: platformLabel }) : t('qr.scanHint', { platform: platformLabel }))
          : (phase === 'starting' || phase === 'waiting') ? h('div', { className: 'imc-qr-hint' }, t('qr.generating')) : null,
        showImage
          ? h('img', {
            className: 'imc-qr-img',
            src: image,
            alt: t('qr.alt', { platform: platformLabel }),
          })
          : null,
        showImage && remainingMs > 0
          ? h('div', { className: 'imc-qr-timer' }, t('qr.expiresIn', { time: formatRemaining(remainingMs) }))
          : null,
        phase === 'scanned' ? h('div', { className: 'imc-qr-status imc-qr-status-ok', 'aria-live': 'polite' }, t('qr.scanned')) : null,
        saving ? h('div', { className: 'imc-qr-status', 'aria-live': 'polite' }, t('qr.saving')) : null,
        phase === 'success' ? h('div', { className: 'imc-qr-status imc-qr-status-ok', 'aria-live': 'polite' }, t('qr.saved')) : null,
        localExpired ? h('div', { className: 'imc-qr-status imc-qr-status-error', role: 'alert' }, qrReasonText(reason || 'expired', t)) : null,
        failed && !localExpired ? h('div', { className: 'imc-qr-status imc-qr-status-error', role: 'alert' }, qrReasonText(reason || 'failed', t)) : null,
        (localExpired || failed) && !saving
          ? h('div', { className: 'imc-qr-actions' },
            h(Btn, { variant: 'outline', onClick: props.onRegenerate }, t('qr.regenerate')))
          : null)
    }

    // 有状态包装：挂载即 start；卸载必停轮询/倒计时并向 Host 取消，不残留 timer。
    function QrBindPanel(props) {
      const { api, t, platform, platformLabel, settings, guardRef, onSavingChange, onSuccess } = props
      const [view, setView] = React.useState({ phase: 'starting', pairing: null, error: '', remainingMs: 0 })
      const sessionRef = React.useRef(null)
      const aliveRef = React.useRef(true)
      const successTimerRef = React.useRef(null)
      const callbacks = React.useRef({ onSuccess, onSavingChange })
      callbacks.current = { onSuccess, onSavingChange }
      React.useEffect(() => {
        aliveRef.current = true
        const session = createQrSession({
          api,
          platform,
          settings: settings || {},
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
            setView((prev) => Object.assign({}, prev, { phase: 'success' }))
            if (successTimerRef.current) clearTimeout(successTimerRef.current)
            successTimerRef.current = setTimeout(() => {
              successTimerRef.current = null
              if (!aliveRef.current) return
              if (typeof callbacks.current.onSuccess === 'function') callbacks.current.onSuccess(pairing)
            }, 800)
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
          if (successTimerRef.current) { clearTimeout(successTimerRef.current); successTimerRef.current = null }
          if (guardRef) { guardRef.current.saving = false; guardRef.current.cancel = null }
          session.dispose()
        }
      }, [api, platform])
      const regenerate = () => {
        const session = sessionRef.current
        if (session) session.restart()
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
      })
    }

    function BindSettingsBlock(props) {
      const { settings, t, onChange, catalog } = props
      const withGroups = props.withGroups !== false
      const command = settings.commandPermissions || {}
      const dmOn = !command.dm || command.dm.enabled !== false
      const groupOn = !command.group || command.group.enabled !== false
      return h('div', { className: 'imc-bind-settings' },
        h(NativeSelect, {
          label: t('field.cwd'),
          value: settings.cwd || '',
          options: catalogWorkspaceOptions(catalog, t),
          onChange: (value) => onChange({ cwd: value }),
        }),
        h(NativeSelect, {
          label: t('field.model'),
          value: modelValueOf(settings),
          options: catalogModelOptions(catalog, t),
          onChange: (value) => {
            const picked = splitModelValue(value)
            onChange({ provider: picked.provider, model: picked.model })
          },
        }),
        h(NativeSelect, {
          label: t('field.permission'),
          value: settings.permission || '',
          options: catalogPermissionOptions(catalog, t),
          onChange: (value) => onChange({ permission: value }),
        }),
        h(NativeSelect, {
          label: t('field.agentPreset'),
          value: settings.agentPreset || '',
          options: catalogAgentPresetOptions(catalog, t),
          onChange: (value) => onChange({ agentPreset: value }),
        }),
        h(NativeSelect, {
          label: t('defaults.privateAccess'),
          value: settings.privateAccess || 'approved',
          options: optionsForPrivateAccess(t),
          onChange: (value) => onChange({ privateAccess: value }),
        }),
        withGroups ? h(NativeSelect, {
          label: t('defaults.groupAccess'),
          value: settings.groupAccess || 'all',
          options: optionsForGroupAccess(t),
          onChange: (value) => onChange({ groupAccess: value }),
        }) : null,
        h(NativeSelect, {
          label: t('defaults.sendMode'),
          value: settings.sendMode || 'queue',
          options: optionsForSendMode(t),
          onChange: (value) => onChange({ sendMode: value }),
        }),
        h('div', { className: withGroups ? 'imc-bind-cmd' : 'imc-bind-cmd imc-bind-cmd-full' },
          h('span', { className: 'imc-bind-cmd-item' },
            h('span', { className: 'imc-inline-label' }, t('defaults.commandDm')),
            h(Switch, {
              checked: dmOn,
              label: t('defaults.commandDm'),
              onChange: (next) => onChange({ commandPermissions: { dm: { enabled: next }, group: { enabled: groupOn } } }),
            })),
          withGroups
            ? h('span', { className: 'imc-bind-cmd-item' },
              h('span', { className: 'imc-inline-label' }, t('defaults.commandGroup')),
              h(Switch, {
                checked: groupOn,
                label: t('defaults.commandGroup'),
                onChange: (next) => onChange({ commandPermissions: { dm: { enabled: dmOn }, group: { enabled: next } } }),
              }))
            : null))
    }

    function AddAccountModal(props) {
      const { meta, t, actions, api, defaults, catalog, onClose, actionError, onQrSuccess } = props
      const modes = addAccountModes(meta.kind)
      const fields = meta.fields || []
      const [tab, setTab] = React.useState(modes.initialTab)
      const [values, setValues] = React.useState({})
      const [label, setLabel] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [qrSaving, setQrSaving] = React.useState(false)
      const [bindSettings, setBindSettings] = React.useState(() => buildQrSettings(defaults))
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
      const patchBind = (patch) => setBindSettings((prev) => Object.assign({}, prev, patch))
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
          settings: bindSettings,
        }).then((result) => {
          setBusy(false)
          if (result.ok) onClose()
        })
      }
      const onQrBound = (pairing) => {
        const accountId = pairing && typeof pairing.accountId === 'string' ? pairing.accountId : ''
        if (typeof onQrSuccess === 'function') onQrSuccess(accountId)
      }
      const platformLabel = meta.label || meta.platform
      const title = h('span', { className: 'imc-bind-title' },
        h(PlatformLogo, { platform: meta.platform, size: 24, compact: true }),
        h('span', null, t('qr.bindTitle', { platform: platformLabel })))
      const tabs = modes.showTabs
        ? h('div', { className: 'imc-bind-tabs' },
          h(SegmentedTabs, {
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
          }))
        : null
      const qrPanel = modes.hasQr && tab === 'qr'
        ? h(QrBindPanel, {
          key: meta.platform,
          api,
          t,
          platform: meta.platform,
          platformLabel,
          settings: bindSettings,
          guardRef,
          onSavingChange: (next) => setQrSaving(next),
          onSuccess: onQrBound,
        })
        : null
      const manualFields = modes.hasManual && tab === 'manual'
        ? fields.map((field) => h(TextField, {
          key: field.key,
          className: 'imc-bind-field',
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
          className: 'imc-bind-field',
          label: t('addAccount.remark'),
          value: label,
          disabled: busy,
          onChange: (value) => { labelRef.current = value },
          onCommit: setLabel,
        })
        : null
      const showManual = modes.hasManual && tab === 'manual'
      return h(Modal, {
        title,
        t,
        onClose: close,
        wide: true,
        footer: showManual
          ? h('div', { className: 'imc-modal-actions' },
            h(Btn, { variant: 'outline', onClick: close, disabled: busy }, t('action.cancel')),
            h(Btn, { variant: 'primary', disabled: busy, onClick: submit }, busy ? t('addAccount.adding') : t('addAccount.submit')))
          : null,
      },
      h(BindSettingsBlock, { settings: bindSettings, t, onChange: patchBind, catalog, withGroups: !(meta.capabilities && meta.capabilities.groupMention === 'none') }),
      tabs,
      showManual ? h('div', { className: 'imc-bind-hint' }, t('qr.manualHint')) : null,
      showManual ? h(ErrorBar, { text: error || actionError, label: t('error.actionFailed') }) : null,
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
        groupAccess: account.groupAccess || 'all',
        skipInterimText: account.skipInterimText === true,
        segmentReply: account.segmentReply === true,
        segmentDelayMinSecs: account.segmentDelayMinSecs == null ? 1 : account.segmentDelayMinSecs,
        segmentDelayMaxSecs: account.segmentDelayMaxSecs == null ? 2 : account.segmentDelayMaxSecs,
        sessionIdleMinutes: account.sessionIdleMinutes == null ? 0 : account.sessionIdleMinutes,
        commandPermissions: {
          dm: { enabled: !command.dm || command.dm.enabled !== false },
          group: { enabled: !command.group || command.group.enabled !== false },
        },
      }
    }

    function AccountInspector(props) {
      const { account, meta, index, t, actions, onRemoved } = props
      const [draft, setDraft] = React.useState(() => toSettings(account))
      const [busy, setBusy] = React.useState(false)
      const [moreOpen, setMoreOpen] = React.useState(false)
      const [checks, setChecks] = React.useState(null)
      const [checkedAt, setCheckedAt] = React.useState('')
      const [checkBusy, setCheckBusy] = React.useState(false)
      const [confirmRemove, setConfirmRemove] = React.useState(false)
      React.useEffect(() => {
        setDraft(toSettings(account))
        setChecks(null)
        setCheckedAt('')
        setConfirmRemove(false)
      }, [account.id])
      const status = accountStatusOf(account, t)
      const hasGroups = !(meta && meta.capabilities && meta.capabilities.groupMention === 'none')
      const guard = (fn) => {
        setBusy(true)
        return Promise.resolve(fn()).finally(() => setBusy(false))
      }
      const save = (patch) => {
        const next = Object.assign({}, draft, patch)
        setDraft(next)
        return guard(() => actions.accountSettings({ accountId: account.id, settings: next }))
      }
      const command = draft.commandPermissions || {}
      const dmOn = !command.dm || command.dm.enabled !== false
      const groupOn = !command.group || command.group.enabled !== false
      const runCheck = () => {
        setCheckBusy(true)
        actions.diagnose({ accountId: account.id }).then((outcome) => {
          setCheckBusy(false)
          if (!outcome.ok) return
          const value = outcome.value || {}
          setChecks(value.checks || [])
          setCheckedAt(value.checkedAt ? String(value.checkedAt) : '')
        })
      }
      const checkTone = (state) => (state === 'passed' ? 'success' : (state === 'failed' ? 'danger' : 'neutral'))
      const checkLabel = (state) => (state === 'passed' ? t('diagnose.passed') : (state === 'failed' ? t('diagnose.failed') : t('diagnose.unverified')))
      return h('div', { className: 'imc-inspector' },
        h('div', { className: 'imc-insp-head' },
          h(PlatformLogo, { platform: account.platform, size: 26 }),
          h('div', { className: 'imc-insp-title' }, t('inspector.title', { platform: meta && meta.label ? meta.label : account.platform, n: index })),
          h(Tag, { tone: status.tone }, status.text),
          h('div', { className: 'imc-insp-id', title: account.id }, maskAccountId(account.id))),
        h('div', { className: 'imc-insp-fields' },
          h(TextField, {
            label: t('field.cwd'),
            value: draft.cwd,
            placeholder: t('placeholder.cwd'),
            disabled: busy,
            onCommit: (value) => save({ cwd: value }),
          }),
          h(TextField, {
            label: t('field.model'),
            value: draft.model,
            placeholder: t('placeholder.model'),
            disabled: busy,
            onCommit: (value) => save({ model: value }),
          }),
          h(TextField, {
            label: t('field.permission'),
            value: draft.permission,
            placeholder: t('placeholder.permission'),
            disabled: busy,
            onCommit: (value) => save({ permission: value }),
          }),
          h(SelectField, {
            label: t('defaults.privateAccess'),
            value: draft.privateAccess,
            options: optionsForPrivateAccess(t),
            onChange: (value) => save({ privateAccess: value }),
          }),
          hasGroups ? h(SelectField, {
            label: t('defaults.groupAccess'),
            value: draft.groupAccess || 'all',
            options: optionsForGroupAccess(t),
            onChange: (value) => save({ groupAccess: value }),
          }) : null,
          h('label', { className: 'imc-field imc-insp-receive' },
            h('span', { className: 'imc-flabel' }, t('account.receive')),
            h(Switch, {
              checked: account.receiveEnabled === true,
              label: t('account.receive'),
              disabled: busy,
              onChange: (next) => guard(() => actions.accountReceive({ accountId: account.id, receiveEnabled: next })),
            }))),
        h('button', {
          type: 'button',
          className: 'imc-more-toggle',
          'aria-expanded': moreOpen ? 'true' : 'false',
          onClick: () => setMoreOpen((prev) => !prev),
        }, t('inspector.more') + (moreOpen ? ' ▾' : ' ▸')),
        moreOpen
          ? h('div', { className: 'imc-insp-more' },
            h(TextField, {
              label: t('field.provider'),
              value: draft.provider,
              placeholder: t('placeholder.provider'),
              disabled: busy,
              onCommit: (value) => save({ provider: value }),
            }),
            h(TextField, {
              label: t('field.reasoningEffort'),
              value: draft.reasoningEffort,
              placeholder: t('placeholder.reasoningEffort'),
              disabled: busy,
              onCommit: (value) => save({ reasoningEffort: value }),
            }),
            h(TextField, {
              label: t('field.agentPreset'),
              value: draft.agentPreset,
              placeholder: t('placeholder.agentPreset'),
              disabled: busy,
              onCommit: (value) => save({ agentPreset: value }),
            }),
            h(SelectField, {
              label: t('defaults.sendMode'),
              value: draft.sendMode,
              options: optionsForSendMode(t),
              onChange: (value) => save({ sendMode: value }),
            }),
            h('div', { className: 'imc-kvrow' },
              h('span', { className: 'imc-kn' }, t('defaults.commandDm')),
              h(Switch, {
                checked: dmOn,
                label: t('defaults.commandDm'),
                disabled: busy,
                onChange: (next) => save({ commandPermissions: { dm: { enabled: next }, group: { enabled: groupOn } } }),
              })),
            hasGroups ? h('div', { className: 'imc-kvrow' },
              h('span', { className: 'imc-kn' }, t('defaults.commandGroup')),
              h(Switch, {
                checked: groupOn,
                label: t('defaults.commandGroup'),
                disabled: busy,
                onChange: (next) => save({ commandPermissions: { dm: { enabled: dmOn }, group: { enabled: next } } }),
              })) : null,
            h('div', { className: 'imc-kvrow' },
              h('span', { className: 'imc-kn' }, t('defaults.skipInterimText')),
              h(Switch, {
                checked: draft.skipInterimText === true,
                label: t('defaults.skipInterimText'),
                disabled: busy,
                onChange: (next) => save({ skipInterimText: next }),
              })),
            h('div', { className: 'imc-kvrow' },
              h('span', { className: 'imc-kn' }, t('defaults.segmentReply')),
              h(Switch, {
                checked: draft.segmentReply === true,
                label: t('defaults.segmentReply'),
                disabled: busy,
                onChange: (next) => save({ segmentReply: next }),
              })),
            h(TextField, {
              label: t('defaults.sessionIdleMinutes'),
              value: String(draft.sessionIdleMinutes == null ? 0 : draft.sessionIdleMinutes),
              placeholder: '0',
              disabled: busy,
              onCommit: (value) => { const n = Number(value); if (Number.isFinite(n)) save({ sessionIdleMinutes: Math.max(0, Math.min(1440, Math.round(n))) }) },
            }))
          : null,
        h('div', { className: 'imc-insp-actions' },
          h(Btn, { variant: 'ghost', disabled: checkBusy || busy, onClick: runCheck }, checkBusy ? t('diagnose.running') : t('inspector.check')),
          h(Btn, { variant: 'ghost', disabled: busy, onClick: () => guard(() => actions.accountReconnect({ accountId: account.id })) }, t('account.reconnect')),
          confirmRemove
            ? h('span', { className: 'imc-confirm' },
              h('span', { className: 'imc-confirm-text' }, t('account.removeConfirm')),
              h(Btn, {
                variant: 'danger',
                disabled: busy,
                onClick: () => guard(() => actions.accountRemove({ accountId: account.id })).then((outcome) => {
                  if (outcome && outcome.ok && typeof onRemoved === 'function') onRemoved()
                }),
              }, t('account.removeYes')),
              h(Btn, { variant: 'ghost', disabled: busy, onClick: () => setConfirmRemove(false) }, t('account.removeNo')))
            : h(Btn, { variant: 'danger', disabled: busy, onClick: () => setConfirmRemove(true) }, t('inspector.remove'))),
        busy ? h('div', { className: 'imc-loading' }, t('settingsModal.saving')) : null,
        checks !== null
          ? h('div', { className: 'imc-checks' },
            checkedAt ? h('div', { className: 'imc-modal-desc' }, t('diagnose.checkedAt', { time: checkedAt })) : null,
            checks.length === 0 ? h('div', { className: 'imc-loading' }, t('diagnose.empty')) : null,
            checks.map((check) => h('div', { key: check.id, className: 'imc-check' },
              h('div', { className: 'imc-check-head' },
                h('span', { className: 'imc-check-id' }, String(check.id || '')),
                h(Tag, { tone: checkTone(check.status) }, checkLabel(check.status)),
                Number.isFinite(check.durationMs) ? h('span', { className: 'imc-check-meta' }, t('diagnose.duration', { ms: check.durationMs })) : null),
              check.reason ? h('div', { className: 'imc-check-reason' }, t('diagnose.reason', { reason: String(check.reason) })) : null)))
          : null)
    }

    function UpdateModal(props) {
      const { t, info, busy, copied, onCopy, onRecheck, onClose } = props
      const current = info && info.current ? String(info.current) : '—'
      const latest = info && info.latest ? String(info.latest) : t('update.unknown')
      let status = t('update.statusLatest')
      let statusClass = ' imc-update-status-ok'
      if (busy) {
        status = t('action.checking')
        statusClass = ''
      } else if (info && info.error) {
        status = t('update.statusFailed', { message: info.error })
        statusClass = ' imc-update-status-error'
      } else if (info && info.updateAvailable) {
        status = t('update.statusAvailable', { version: latest })
        statusClass = ' imc-update-status-new'
      }
      return h(Modal, {
        title: t('update.title'),
        t,
        onClose,
        footer: h('div', { className: 'imc-modal-actions' },
          h(Btn, { variant: 'outline', disabled: busy, onClick: onRecheck }, busy ? t('action.checking') : t('update.recheck')),
          h(Btn, { variant: 'primary', onClick: onClose }, t('action.close'))),
      },
      h('div', { className: 'imc-update' },
        h('div', { className: 'imc-update-row' }, h('span', { className: 'imc-flabel' }, t('update.current')), h('span', { className: 'imc-update-value' }, current)),
        h('div', { className: 'imc-update-row' }, h('span', { className: 'imc-flabel' }, t('update.latest')), h('span', { className: 'imc-update-value' }, latest)),
        h('div', { className: 'imc-update-status' + statusClass, role: 'status' }, status),
        h('div', { className: 'imc-modal-desc' }, t('update.noAutoUpdate')),
        info && info.command
          ? h('div', { className: 'imc-update-cmd' },
            h('span', { className: 'imc-flabel' }, t('update.command')),
            h('code', { className: 'imc-update-code' }, String(info.command)),
            h('div', { className: 'imc-update-copy' },
              h(Btn, {
                variant: 'outline',
                onClick: () => { if (typeof onCopy === 'function') onCopy(String(info.command)) },
              }, h(IconCopy), copied ? t('action.copied') : t('action.copy'))))
          : null))
    }

    const SettingsSection = React.memo(function SettingsSection(props) {
      useLocaleTick()
      const t = trWith(props.t)
      const store = props.store
      const api = props.api
      const state = useStoreState(store)
      const actions = React.useMemo(() => makeActions(api, store), [api, store])
      const [expanded, setExpanded] = React.useState('')
      const [selectedId, setSelectedId] = React.useState(() => readLastAccount())
      const [defaultsOpen, setDefaultsOpen] = React.useState(false)
      const [addPlatform, setAddPlatform] = React.useState(null)
      const [updateOpen, setUpdateOpen] = React.useState(false)
      const [updateInfo, setUpdateInfo] = React.useState(null)
      const [updateBusy, setUpdateBusy] = React.useState(false)
      const [copied, setCopied] = React.useState(false)
      const initializedRef = React.useRef(false)
      const updateCheckedRef = React.useRef(false)
      const copyTimerRef = React.useRef(null)
      const data = state.data
      const version = (data && data.version) || ''
      const catalog = (data && data.catalog) || { providers: [], workspaces: [], permissions: [], agentPresets: [] }
      const platforms = (data && data.platforms) || []
      const accounts = (data && data.accounts) || []
      const pending = (data && data.pending) || []
      const defaults = data && data.defaults
      const groups = platformGroups(platforms, accounts)
      const accountById = {}
      for (const account of accounts) accountById[account.id] = account
      const accountLabelOf = (accountId) => {
        const account = accountById[accountId]
        return account ? (account.label || account.id) : String(accountId || '')
      }
      const openUrl = (url) => {
        try { window.open(url, '_blank', 'noopener,noreferrer') } catch (error) { /* 无窗口时静默 */ }
      }
      const copyCommand = (text) => {
        try {
          if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text)
          }
        } catch (error) { /* 剪贴板不可用时命令仍可直接选中 */ }
        setCopied(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null
          setCopied(false)
        }, 1500)
      }
      const runUpdateCheck = (force, openDialog) => {
        setUpdateBusy(true)
        api.updateCheck({ force: force === true }).then((info) => {
          setUpdateInfo(info || null)
          setUpdateBusy(false)
          if (openDialog) setUpdateOpen(true)
        }).catch((error) => {
          setUpdateInfo({ current: version, latest: null, updateAvailable: false, error: safeErrorText(error) })
          setUpdateBusy(false)
          if (openDialog) setUpdateOpen(true)
        })
      }
      React.useEffect(() => {
        if (initializedRef.current || !data) return
        initializedRef.current = true
        const last = readLastAccount()
        if (!last || !accountById[last]) return
        setSelectedId(last)
        const account = accountById[last]
        const platform = groupOfAccount(groups, last) || (account && account.platform) || ''
        if (platform) setExpanded(platform)
      }, [data])
      // 打开设置页时静默检查一次更新：只更新 actions 上的版本/小圆点，不自动弹窗。
      React.useEffect(() => {
        if (updateCheckedRef.current || !data) return
        updateCheckedRef.current = true
        runUpdateCheck(false, false)
        return () => { if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null } }
      }, [data])
      const selected = selectedId ? accountById[selectedId] : null
      const selectAccount = (account) => {
        setSelectedId(account.id)
        writeLastAccount(account.id)
        if (account.platform) setExpanded(account.platform)
      }
      const removeSelected = () => {
        setSelectedId('')
        writeLastAccount('')
        store.invalidate()
      }
      const togglePlatform = (platform) => {
        setExpanded((prev) => (prev === platform ? '' : platform))
      }
      const handleQrSuccess = (accountId) => {
        setAddPlatform(null)
        if (accountId) {
          writeLastAccount(accountId)
          setSelectedId(accountId)
          const account = accountById[accountId]
          if (account && account.platform) setExpanded(account.platform)
        }
        store.invalidate()
      }
      const errorText = state.error ? (safeErrorText(state.error) || t('error.loadFailed')) : ''
      const selectedMeta = selected ? platformMetaOf(platforms, selected.platform) : null
      const selectedGroup = selected ? groups.find((group) => group.meta.platform === selected.platform) : null
      const selectedIndex = selected && selectedGroup
        ? Math.max(1, selectedGroup.accounts.findIndex((account) => account.id === selected.id) + 1)
        : 1
      const hasAccounts = accounts.length > 0
      const updateAvailable = Boolean(updateInfo && updateInfo.updateAvailable)
      return h('div', { className: 'imc-settings' },
        h('div', { className: 'imc-head' },
          h('div', { className: 'imc-head-text' },
            h('div', { className: 'imc-title' }, t('settings.title')),
            h('div', { className: 'imc-sub' }, t('settings.desc'))),
          h('div', { className: 'imc-head-actions' },
            version ? h('span', { className: 'imc-version' }, 'v' + version) : null,
            h(Btn, { variant: 'outline', onClick: () => openUrl(GITHUB_URL) }, h(IconGithub), ' ' + t('action.github')),
            h(Btn, { variant: 'outline', onClick: () => openUrl(ISSUES_URL) }, h(IconIssue), ' ' + t('action.issues')),
            h(Btn, {
              variant: 'outline',
              title: updateAvailable ? t('update.availableDot') : undefined,
              onClick: () => {
                setCopied(false)
                if (updateInfo && !updateBusy) setUpdateOpen(true)
                runUpdateCheck(true, true)
              },
            }, h(IconRefresh), ' ' + t('action.checkUpdate'), updateAvailable ? h('i', { className: 'imc-update-dot', 'aria-hidden': 'true' }) : null))),
        h(ErrorBar, {
          text: errorText || state.actionError,
          label: errorText ? t('error.loadFailed') : t('error.actionFailed'),
          retryLabel: t('action.retry'),
          onRetry: () => store.retry(),
        }),
        !data && !errorText ? h('div', { className: 'imc-loading' }, t('loading')) : null,
        data && pending.length > 0 ? h(PendingBlock, { items: pending, t, actions, accountLabelOf }) : null,
        h('div', { className: cn('imc-settings-body', hasAccounts ? null : 'imc-settings-body-single') },
          h('div', { className: 'imc-left' },
            groups.length === 0
              ? h('div', { className: 'imc-loading' }, t('platforms.empty'))
              : h('div', { className: 'imc-platforms' }, groups.map((group) => h(PlatformCard, {
                key: group.meta.platform,
                meta: group.meta,
                accounts: group.accounts,
                t,
                expanded: expanded === group.meta.platform,
                selectedId,
                onToggle: () => togglePlatform(group.meta.platform),
                onAdd: (target) => setAddPlatform(target.platform),
                onSelect: selectAccount,
              }))),
            h('button', {
              type: 'button',
              className: 'imc-defaults-entry',
              onClick: () => setDefaultsOpen(true),
            }, t('defaults.title'))),
          hasAccounts
            ? h('div', { className: 'imc-right' },
              selected
                ? h(AccountInspector, {
                  key: selected.id,
                  account: selected,
                  meta: selectedMeta,
                  index: selectedIndex,
                  t,
                  actions,
                  onRemoved: removeSelected,
                })
                : null)
            : null),
        addPlatform && platformMetaOf(platforms, addPlatform)
          ? h(AddAccountModal, {
            meta: platformMetaOf(platforms, addPlatform),
            t,
            actions,
            api,
            defaults,
            catalog,
            actionError: state.actionError,
            onClose: () => setAddPlatform(null),
            onQrSuccess: handleQrSuccess,
          })
          : null,
        defaultsOpen
          ? h(Modal, {
            title: t('defaults.title'),
            t,
            onClose: () => setDefaultsOpen(false),
          },
          h('div', { className: 'imc-modal-desc' }, t('defaults.desc')),
          defaults ? h(DefaultsSection, { defaults, t, actions, embedded: true }) : h('div', { className: 'imc-loading' }, t('loading')))
          : null,
        updateOpen
          ? h(UpdateModal, {
            t,
            info: updateInfo,
            busy: updateBusy,
            copied,
            onCopy: copyCommand,
            onRecheck: () => { setCopied(false); runUpdateCheck(true, false) },
            onClose: () => setUpdateOpen(false),
          })
          : null)
    })

    function groupOfAccount(groups, accountId) {
      for (const group of groups) {
        if (group.accounts.some((account) => account.id === accountId)) return group.meta.platform
      }
      return ''
    }
    // ---------------------------------------------------------------- 主栏 IM 频道
    const ChannelsPanel = React.memo(function ChannelsPanel(props) {
      useLocaleTick()
      const t = trWith(props.t)
      const store = props.store
      const openSession = props.openSession
      const state = useStoreState(store)
      const [openFailed, setOpenFailed] = React.useState(false)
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
      const errorText = state.error ? (safeErrorText(state.error) || t('error.loadFailed')) : ''
      const loading = !data && !errorText
      return h('div', { className: 'imc-panel' },
        h('div', { className: 'imc-head' },
          h('div', { className: 'imc-head-text' },
            h('div', { className: 'imc-title' }, t('panel.title')),
            h('div', { className: 'imc-sub' }, t('panel.desc'))),
          h('div', { className: 'imc-head-actions' },
            h(Btn, { variant: 'ghost', onClick: () => store.retry() }, t('action.refresh')))),
        h('div', { className: 'imc-hint' }, t('panel.settingsHint')),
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
              h(PlatformLogo, { platform, size: 16, compact: true }),
              h('span', { className: 'imc-pgroup-name' }, labelOfPlatform(platform)),
              h('span', { className: 'imc-pgroup-count' }, t('panel.groupCount', { n: group.length }))),
            group.slice().sort(sortByTime).map((session) => h('button', {
              key: session.sessionId,
              type: 'button',
              className: 'imc-srow',
              title: t('session.open'),
              onClick: () => onOpen(session.sessionId),
            },
            h(PlatformLogo, { platform, size: 16, compact: true }),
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
      }, h(PlatformLogo, { platform, size: 16, compact: true }))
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
    // ---------------------------------------------------------------- 样式（只用 --dsw-* token，fallback 除外）
    const CSS = `
.imc-settings,.imc-panel{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary,#191f28);font-size:13px;line-height:1.55}
.imc-settings{padding:2px 0 24px}
.imc-head{display:flex;align-items:flex-start;gap:12px}
.imc-head-text{min-width:0}
.imc-title{font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary,#191f28)}
.imc-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#637182);margin-top:2px}
.imc-head-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none}
.imc-card{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e3e7ed);border-radius:16px;padding:13px 15px}
.imc-card-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:10px}
.imc-card-title{font-size:14px;font-weight:600}
.imc-card-desc{font-size:12px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-settings-body{display:grid;grid-template-columns:minmax(260px,320px) 1fr;gap:16px;align-items:start}
.imc-settings-body-single{grid-template-columns:1fr}
@media (max-width:720px){.imc-settings-body{grid-template-columns:1fr}}
.imc-left{display:flex;flex-direction:column;gap:12px;min-width:0}
.imc-right{min-width:0}
.imc-platforms{display:flex;flex-direction:column;gap:8px}
.imc-pcard{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e3e7ed);border-radius:16px;padding:0 12px}
.imc-pcard-soon{opacity:.82}
.imc-phead{display:flex;align-items:center;gap:8px;min-height:44px}
.imc-phead-toggle{appearance:none;display:flex;align-items:center;gap:8px;flex:1;min-width:0;min-height:44px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary,#191f28);font-family:inherit;font-size:13px;text-align:left;cursor:pointer}
.imc-phead-toggle:disabled{cursor:default}
.imc-phead-toggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px;border-radius:12px}
.imc-padd{flex:none}
.imc-pname{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
.imc-pcount{font-size:11px;color:var(--dsw-alias-label-secondary,#637182);white-space:nowrap}
.imc-pcaret{font-size:12px;color:var(--dsw-alias-label-tertiary,#98a2b3);flex:none}
.imc-plist{display:flex;flex-direction:column;gap:8px;padding:0 0 10px}
.imc-arow{display:flex;align-items:center;gap:8px;min-height:44px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff);min-width:0;cursor:pointer}
.imc-arow.imc-selected{background:var(--dsw-alias-state-business-tertiary,#e8effd);border-color:var(--dsw-alias-state-business-primary,#4176e6)}
.imc-arow:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}
.imc-aremark{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.imc-arow-receive{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#637182);flex:none}
.imc-version{font-size:12px;color:var(--dsw-alias-label-secondary,#637182);white-space:nowrap}
.imc-update-dot{display:inline-block;width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-state-success-primary,#12b76a);margin-left:2px}
.imc-update{display:flex;flex-direction:column;gap:12px}
.imc-update-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px}
.imc-update-value{font-size:13px;color:var(--dsw-alias-label-primary,#191f28);font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace)}
.imc-update-status{font-size:13px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-update-status-ok{color:var(--dsw-alias-state-success-primary,#12b76a)}
.imc-update-status-new{color:var(--dsw-alias-state-business-primary,#4176e6)}
.imc-update-status-error{color:var(--dsw-alias-state-error-primary,#f04438)}
.imc-update-cmd{display:flex;flex-direction:column;gap:6px;padding:12px;border:1px solid var(--dsw-alias-border-l1,#e3e7ed);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff)}
.imc-update-code{font-size:12px;color:var(--dsw-alias-label-primary,#191f28);font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);overflow-wrap:anywhere}
.imc-update-copy{display:flex;justify-content:flex-end}
.imc-defaults-entry{appearance:none;align-self:flex-start;border:0;background:transparent;padding:4px 2px;color:var(--dsw-alias-link,#4176e6);font-family:inherit;font-size:12px;cursor:pointer;border-radius:12px}
.imc-defaults-entry:hover{text-decoration:underline}
.imc-defaults-entry:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}
.imc-inspector{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e3e7ed);border-radius:16px;padding:13px 15px;display:flex;flex-direction:column;gap:12px;min-width:0}
.imc-insp-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:44px;border-bottom:1px solid var(--dsw-alias-border-l2,#edf0f4);padding-bottom:8px}
.imc-insp-title{font-size:14px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.imc-insp-id{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3);font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-insp-fields{display:flex;flex-direction:column;gap:10px}
.imc-insp-receive{flex-direction:row;align-items:center;justify-content:space-between;min-height:44px}
.imc-more-toggle{appearance:none;align-self:flex-start;border:0;background:transparent;padding:4px 2px;color:var(--dsw-alias-label-secondary,#637182);font-family:inherit;font-size:12px;cursor:pointer;border-radius:12px}
.imc-more-toggle:hover{color:var(--dsw-alias-label-primary,#191f28)}
.imc-more-toggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}
.imc-insp-more{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff)}
.imc-insp-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-top:1px solid var(--dsw-alias-border-l2,#edf0f4);padding-top:10px}
.imc-pendingblock{border:1px solid var(--dsw-alias-state-warn-primary,#f79009);border-radius:16px;background:var(--dsw-alias-state-warn-tertiary,#fdf2e3);padding:13px 15px;display:flex;flex-direction:column;gap:8px}
.imc-pending-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.imc-pending-desc{font-size:12px;color:var(--dsw-alias-state-warn-primary,#f79009)}
.imc-pending-list{display:flex;flex-direction:column;gap:8px}
.imc-pending-row{display:flex;align-items:center;gap:8px;min-height:44px;padding:8px 12px;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);font-size:12px;color:var(--dsw-alias-label-primary,#191f28)}
.imc-pending-who{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.imc-pending-who{font-size:13px;font-weight:600}
.imc-kvrow{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l2,#edf0f4);min-height:44px}
.imc-kn{flex:none;width:120px;font-size:12px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-kd{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3);flex:1;min-width:0}
.imc-grow{flex:1;min-width:0;flex-direction:row;align-items:center}
.imc-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.imc-label-edit{max-width:220px}
.imc-flabel{font-size:11px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-formgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;margin-bottom:12px}
.imc-error{display:flex;align-items:center;gap:8px;padding:12px;border:1px solid var(--dsw-alias-state-error-primary,#f04438);border-radius:12px;background:var(--dsw-alias-state-error-tertiary,rgba(240,68,56,.12));color:var(--dsw-alias-state-error-primary,#f04438);font-size:12px;flex-wrap:wrap}
.imc-error-label{font-weight:600;flex:none}
.imc-error-text{flex:1;min-width:0;overflow-wrap:anywhere}
.imc-loading{font-size:12px;color:var(--dsw-alias-label-secondary,#637182);padding:6px 2px}
.imc-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-hint-warn{color:var(--dsw-alias-state-warn-primary,#f79009)}
.imc-empty{padding:12px;border:1px dashed var(--dsw-alias-border-l2,#edf0f4);border-radius:16px;font-size:12px;color:var(--dsw-alias-label-secondary,#637182);text-align:center}
.imc-modal-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.imc-modal-actions-left{justify-content:flex-start;flex-wrap:wrap}
.imc-modal-content{display:flex;flex-direction:column;gap:10px}
.imc-modal-desc{font-size:12px;color:var(--dsw-alias-label-secondary,#637182)}
.imc-checks{display:flex;flex-direction:column;gap:8px}
.imc-check{border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:4px}
.imc-check-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.imc-check-id{font-size:12px;font-weight:600;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace)}
.imc-check-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-check-reason{font-size:11px;color:var(--dsw-alias-label-secondary,#637182);overflow-wrap:anywhere}
.imc-panel{padding:16px 24px 24px;max-width:960px;margin:0 auto;width:100%}
.imc-pgroup{display:flex;flex-direction:column;gap:4px}
.imc-pgroup-head{display:flex;align-items:baseline;gap:8px;padding:4px 6px}
.imc-pgroup-name{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#637182)}
.imc-pgroup-count{font-size:11px;color:var(--dsw-alias-label-tertiary,#98a2b3)}
.imc-srow{appearance:none;display:flex;align-items:center;gap:10px;width:100%;min-height:44px;text-align:left;padding:8px 12px;border:1px solid transparent;border-radius:12px;background:transparent;color:var(--dsw-alias-label-primary,#191f28);font-family:inherit;font-size:13px;cursor:pointer;min-width:0}
.imc-srow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));border-color:var(--dsw-alias-border-l2,#edf0f4)}
.imc-srow:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}
.imc-srow-main{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.imc-srow-title{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-srow-meta{font-size:11px;color:var(--dsw-alias-label-secondary,#637182);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-logo{display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:0;overflow:hidden}
.imc-logo svg{display:block}
.imc-logo-fallback{border:1px solid var(--dsw-alias-border-l3,#d5dae2);border-radius:12px;color:var(--dsw-alias-label-secondary,#637182);font-size:11px;font-weight:600}
.imc-add-head{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600}
.imc-rowmark{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;line-height:0;overflow:hidden}
.imc-ellipsis{max-width:340px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imc-mono{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace)}
/* DSH 0.3 原语 Modal 用 CSS Module 的 dialog 规则（width:min(380px,100%)，同为单类选择器）会盖掉单类宽弹窗；双写类名提高优先级 */
.imc-modal-wide.imc-modal-wide{width:720px;max-width:calc(100vw - 48px);max-height:calc(100vh - 48px);overflow-y:auto}
.imc-bind-title{display:inline-flex;align-items:center;gap:8px}
.imc-bind-settings{display:grid;grid-template-columns:1fr 1fr;gap:12px 16px;padding:16px;margin-bottom:16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1,#e3e7ed);background:var(--dsw-alias-bg-layer-2,#fff)}
.imc-bind-field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px;min-width:0}
.imc-bind-field input,.imc-bind-field select{height:36px;padding:0 12px;font-size:13px;border-radius:8px}
.imc-flabel{font-size:12px}
.imc-bind-cmd{display:flex;align-items:center;gap:16px;flex-wrap:wrap;align-self:center;min-width:0}
.imc-bind-cmd-full{grid-column:1/-1}
.imc-bind-cmd-item{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:var(--dsw-alias-label-primary,#191f28)}
.imc-bind-tabs{height:32px;margin-bottom:16px}
.imc-bind-tabs [role="tab"],.imc-bind-tabs button{height:26px;font-size:13px}
.imc-bind-hint{font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary,#637182);margin:0 0 12px}
.imc-qr{display:flex;flex-direction:column;align-items:center;gap:10px;padding:8px 0 4px}
.imc-qr-hint{font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary,#637182);text-align:center;margin:0}
.imc-qr-img{display:block;width:200px;height:200px;object-fit:contain;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#edf0f4);border-radius:12px}
.imc-qr-timer{font-size:13px;color:var(--dsw-alias-label-secondary,#637182);font-variant-numeric:tabular-nums}
.imc-qr-status{font-size:13px;color:var(--dsw-alias-label-secondary,#637182);text-align:center;min-height:20px;line-height:1.5}
.imc-qr-status-ok{color:var(--dsw-alias-state-success-primary,#12b76a)}
.imc-qr-status-error{color:var(--dsw-alias-state-error-primary,#f04438)}
.imc-qr-actions{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
`

    // ---------------------------------------------------------------- apply
    return {
      inject: ['slots', 'locale'],
      // 离线测试钩子（不参与运行时逻辑；render-test 直接调用纯函数/纯展示层）。
      __test: {
        addAccountModes,
        accountStatusOf,
        platformGroups,
        maskAccountId,
        catalogWorkspaceOptions,
        catalogModelOptions,
        catalogPermissionOptions,
        catalogAgentPresetOptions,
        splitModelValue,
        modelValueOf,
        initialExpandedPlatform,
        buildQrSettings,
        formatRemaining,
        createQrSession,
        QrPanelView,
        SegmentedTabs,
        BRAND_ICONS,
        PlatformLogo,
        components: { AddAccountModal, QrBindPanel, SettingsSection, AccountInspector, PlatformCard },
      },
      apply(ctx) {
        const api = createApi()
        const store = createStore(api)
        const styleTagId = 'dsh-im-style'
        const openSession = createOpenSession(ctx)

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

        // ①b 设置导航图标：DSH 0.3+ 原生 settings.section.icon 槽位（旧宿主无此槽位时自动退回宿主默认图标）
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'im',
          order: 42,
          locale: NS,
        }, ImPanelIcon))

        // ② 主栏 IM 频道（与侧栏 panellist 的 id 对应）
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'im-channels',
          locale: NS,
          inject: () => ({ store, openSession }),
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
