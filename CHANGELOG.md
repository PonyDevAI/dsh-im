# Changelog

## 0.11.3 — 2026-12-25

### 修复
- **DSH 0.4 工作区兼容**：0.4 起 `Workspace.path` 移除，目录改由 `defaultEnvironmentId` 指向的 environment 提供（`workspaceRegistry.environments.mainDirectory(id)`）。`/workspaces`、`/workspace` 切换、设置页工作区下拉与会话挂载工作区（`attachWorkspace`）现在兼容 0.4 与旧版 `workspace.path` 两种形状。

### 变更
- `engines.dsh` 上界放宽为 `<0.5.0-0`（`>=0.2.1-rc.2 <0.5.0-0`），纳入 DSH 0.4 系列（按 0.4.0-alpha.1 升级指南与类型定义核对；静态模块检查通过）。

### 测试
- 冒烟 +2（0.4 environment 形状的工作区挂载、设置页 catalog），命令单测 +1（`/workspaces` 与 `/workspace` 的 0.4 形状）。

## 0.11.2 — 2026-12-24

### 变更
- 插件管理页显示元数据：新增 `locale/zh.json` / `locale/en.json` 的 `meta.title`、`meta.description` 与 `icon.svg`（36×36），package.json 导出 `./locale/*.json` / `./icon` 并加入 `files`。此前插件页只显示包名，无图标与描述。标题：中文「IM 频道」/ English「IM channels」。

## 0.11.1 — 2026-12-23

### 修复（DSH 0.3 弹窗 UI）
- **宽弹窗被原语样式覆盖**：DSH 0.3 的 Modal CSS Module 规则 `dialog { width: min(380px, 100%) }` 与我们的 `.imc-modal-wide { width: 720px }` 同为单类选择器且后注入，导致「配置 微信 / Telegram …」等添加账号弹窗实际只有 380px 宽，两列下拉被挤窄、选中项文字截断（「排队（等当前回合…」）。改为 `.imc-modal-wide.imc-modal-wide` 提权（720px，窄屏 `min(720px, 100vw - 48px)`），并加 `max-height: calc(100vh - 48px); overflow-y: auto` 作为矮视口可滚动兜底。
- **弹窗内容溢出被裁**：`.imc-modal-content` 覆写 `padding: 12px` 与原语 content 的 `width: 100%` 叠加，内容实际宽 380+24 被 dialog `overflow: hidden` 裁切；去掉 padding 覆写，布局交回原语 header/body/footer 的 24px 内边距。
- **添加账号设置网格**：补上「群聊准入」后 7 个下拉在 2 列网格留下孤项；现将「发送模式」与「私聊命令 / 群聊命令」开关排在同一行；对仅私聊平台（微信 `groupMention: 'none'`）在添加账号弹窗与账号 inspector 中隐藏「群聊准入」「群聊命令」。
- render-test 141 → 143 项断言（宽弹窗提权、content 不覆写 padding、矮视口滚动、仅私聊平台隐藏群聊设置）。

## 0.11.0 — 2026-12-22

### 新增
- **Telegram 论坛话题标题同步**：会话标题由宿主生成（`session/title` 事件）或用户 `/rename` 后，调用 `editForumTopic` 把话题名改为会话标题（压缩空白、截断 128 字符）；只对 `<chatId>:<threadId>` 的论坛话题生效，普通群不调用，失败只记日志。
- **群聊发送者身份**：群聊消息进入会话时，若渠道提供了 `username`（Telegram 等），正文前加 `[用户名] ` 前缀，模型在多人群聊里能分清谁说的；私聊不加。`username` 里的换行/方括号会被清洗，最长 40 字符。

### 测试
- Telegram `setTopicTitle` 断言（论坛话题调用参数、普通群不调用）。单测 266 → 267。

## 0.10.0 — 2026-12-22

### 新增
- **Telegram 群聊触发策略**（账号 config，可选）：默认仍需 @ 或回复 bot；`mentionPolicy: always` 让该账号所有群免 @；`freeChatGroups: "-100123,-100456"` 只放宽指定群（逗号分隔）。只影响「是否算在对 bot 说话」，不改变群聊准入（`groupAccess`）与审批边界。
- **企业微信私有化部署**：账号 config 可选 `wsUrl`（WebSocket 地址，传给 SDK `WSClient({ wsUrl })`）；非 http(s)/ws(s) 地址启动时拒绝。
- 添加账号弹窗的手动配置表单会出现这两个可选字段（在平台 `fields` 里，`optional: true`）。

### 测试
- Telegram：`mentionPolicy=always` 与 `freeChatGroups` 的免 @ addressed 断言；企业微信：wsUrl 透传与非法地址拒绝。单测 264 → 266。

## 0.9.0 — 2026-12-22

### 新增（对齐 im-connect 1.0.67 的 P1 第一批）
- **只发送最终回复**（`skipInterimText`，账号级设置，默认关）：带工具调用的消息若只是过渡叙述（`正在检查…` / `准备执行…`），不投递正文；含数据或结论的文字仍保留。同时支持 `NO_REPLY` 静默协议（单独 NO_REPLY 不回复、尾部剥离）。
- **分段回复**（`segmentReply` + `segmentDelayMinSecs/MaxSecs`，默认 1–2 秒）：助手用独占一行的 `<<<MSG>>>` 分隔时，拆成多条短消息逐条发送；围栏代码块内的同名标记不切。默认关。
- **空闲后新会话**（`sessionIdleMinutes`，默认 0=关）：超过该分钟数没有往来消息，下次来消息自动开新会话（旧会话保留，`/sessions` 可接回）。
- 三个选项在 设置 → IM 频道 的账号「更多」与新账号默认设置里可改；Host 契约同步（`groupAccess` 之外补 `skipInterimText` / `segmentReply` / `segmentDelay*` / `sessionIdleMinutes`）。

### 变更（飞书 / Lark）
- 普通回复卡片改为 **Schema 2.0**（`body.elements`），新版飞书才会渲染 Markdown 表格；卡片字号手机端 `large`、桌面端 `normal`。
- **图片回传改走 IM 图片消息**（`im.image.create` → `msg_type=image`，聊天内联预览）；上传/发送失败自动回落为文件消息，不中断交付。

### 测试
- 新增 `lib/engine/segments.js`、`lib/engine/assistant-text.js`（纯函数）+ 冒烟断言；飞书图片消息与 Schema 2.0 断言；单测 264。

## 0.8.0 — 2026-12-21

### 新增
- **群聊准入**（`groupAccess`，账号级 + 默认值）：`all`（默认，@ 机器人即可）/ `approved`（仅已批准用户）/ `disabled`（不响应群聊）。设置页、添加账号弹窗与 Host 契约同步；老账号缺省为 `all`，行为不变。
- 设置导航图标改用 DSH 0.3 原生 `settings.section.icon` 槽位（旧宿主没有该槽位时自动退回宿主默认图标）。

### 修复
- **限时提问的倒计时**：带 `timeout.id` 的交互提问成功送达 IM 后调用宿主 `userQuestions.holdTimeout(agent, id)` 暂缓超时；宿主超时/取消时在原聊天里给出「该问题已超时/已取消，无需回复」的明确提示。
- **已归档 / 被回退替代的会话**：消息/媒体不再提交到只会得到 blocked 回合的会话，先给出可操作提示（`/sessions` 换会话、`/new` 或网页恢复）；判据是 `workspaceRegistry.archivedSessionIds`。
- **`/sessions` 与 `/session <ID>` 过滤附属会话**：排除 `origin` 为 `subagent` / `side` 的子代理与侧支会话，保留无 origin 与 `rewind`（替代原会话的顶层会话）。
- **微信单条出站上限 1200 → 4000 字符**（对齐微信官方标准，同上游 1.0.57）。
- **输出达到 token 上限**（`turn/end` 的 `reason.kind === 'max-tokens'`）时给用户一句明确提示：已返回内容保留，可发「继续」接续。

### 文档
- 参考基线从 `@michengai/dsh-im-connect@1.0.9` 更新到 **1.0.67**（DESIGN.md、research 说明）；README 安全边界补 groupAccess；api-contract 补 `groupAccess` 字段；README Roadmap 补 M7。
- 标注：0.7.x 设计初稿基于 1.0.9，1.0.10–1.0.67 的 P1 平台体验改进（只投递最终回复、分段回复、空闲自动新会话、飞书图片消息/卡片 2.0、Telegram 代理与进度占位等）仍在 roadmap 上，未在本版本实现。

格式：每个版本一个 `## <semver> — <YYYY-MM-DD>` 标题；GitHub Release 正文由 `scripts/release-notes.mjs` 从当前版本条目自动抽取，不手写。分类固定用：新增 / 变更 / 修复 / 移除 / 安全 / 已知限制（无内容的分类省略）。

## 0.7.3 — 2026-12-20

### 变更
- **首个 npm 发布版本**（`@ponydev/dsh-im`）。0.7.2 未在 registry 落地（首发时 2FA 中断、版本被占用），内容与 0.7.2 相同：DSH 0.3 路由鉴权兼容 + `engines.dsh` 放宽到 `>=0.2.1-rc.2 <0.4.0-0`。

## 0.7.2 — 2026-12-19

### 修复
- **DSH 0.3 兼容**：自挂 HTTP 路由改为 `register({ auth: 'required' })` 声明式鉴权。0.3 起 `connection.admit()` 会访问 `connection.authentication` 子服务，未注入该服务的 fiber 调用会抛 `cannot get property "connection.authentication" without inject`，导致前缀路由全部 400（前端表现为「加载失败」/空数据）。
- handler 内的 `admit()` 保留为 0.2.x 兜底：仅在命中该注入错误时回落到声明式鉴权；管理面其它异常仍按原路径返回 `{ ok: false, code: 'internal' }`（HTTP 200），行为不变。
- `engines.dsh` 放宽为 `>=0.2.1-rc.2 <0.4.0-0`（在 0.3.0-rc.4 上实测路由 200/401 正常）。

## 0.7.1 — 2026-10-26

设置页名称改为「IM 频道」。

### 变更

- 设置导航项与设置页标题由「IM」改为「IM 频道」（en: `IM channels`），与主面板名称一致；相关提示文案（如「请到 设置 → IM 频道 管理账号」）与 README / AGENTS / DESIGN 文档同步。
- i18n 仍 131 键 zh/en 一致；render-test 141 项断言通过。

## 0.7.0 — 2026-10-26

设置页最终对齐 PonyDev 其他插件与 im-connect（头部动作 / 下拉 / 空态）。

### 新增

- **设置页头部动作**（对齐 dsh-model-usage / dsh-system-hud）：`v{version}` 版本号、`GitHub`、`问题反馈`、`检查更新` 四个 outline 按钮，删除原「刷新」；打开页面静默检查更新（有新版时按钮带提示点，不自动弹窗）。
- **检查更新弹窗**：运行版本 / 最新版本 / 状态（已是最新 / 发现新版本 / 失败原因）/ 「本插件不提供自更新，请在 DSH 插件页更新」/ 可复制升级命令 / 重新检查。
- **Host API**：`state` 增加 `version` 与 `catalog`（providers/models、workspaces、permissions、agentPresets，15s 缓存）；新增 `update-check` 端点（npm registry，10 分钟缓存、8s 超时、只读、不自更新）。

### 变更

- **添加账号设置区**：工作区 / 模型 / 权限 / Agent 预设 / 私聊准入 / 发送方式全部改为 `catalog` 驱动的下拉（不再用文本输入或 SegmentedTabs）；两列 gap 12/16、容器 padding 16 / radius 12 / 1px 边框、控件 36px。
- **空态处理**：删除右栏「从左侧选择一个账号」虚线框；无选中时右栏空白；没有任何账号时整页单栏（平台列表占满）。
- i18n 新增 `action.github/issues/checkUpdate/...`、`update.*`、`option.default`（131 键 zh/en 一致）。

### 测试

- `render-test.mjs` 132 → **141 项断言**（头部四项、静默/强制检查与弹窗文案、6 个 catalog 下拉、无空态框、无账号单栏、间距/尺寸）；`npm run smoke` 39（含 update-check 纯函数/网络失败/API）；`npm test` 263；`npm run check` 全绿。

### 已知限制

- DSH 0.2.1-rc.2 无 `Select` primitive，下拉为原生控件 + token 样式；真实宿主视觉需重启回归；Lark 与飞书共用品牌图形；update-check 依赖 registry 网络（失败只提示，不影响其他功能）。

## 0.6.5 — 2026-10-26

「添加账号」弹窗按 im-connect 重做（间距 / 尺寸 / 文案对齐）。

### 变更

- **设置区上移**：绑定弹窗内新增浅底设置区（工作区 / 模型 / 权限 / Agent 预设 / 私聊准入 / 发送方式 + 私聊·群聊命令开关），预填默认设置并随 `account.create` / `qr.start` 提交。
- **标题与 Logo**：标题改「配置 {平台}」，左侧 24px 真实品牌 Logo。
- **二维码面板**：改 200×200 白底圆角图，删除 220px 虚线与占位文案；上方平台专属提示、下方倒计时 / 已扫码；失败或过期只显示映射后的友好红字（网络 / 过期 / 失败 / 不支持），单个 outline「重新生成二维码」，取消交给右上 X。
- **手动配置**：输入框 36px 高 / 13px / radius 8，标签 13px，footer「取消」+「添加」右对齐。
- **Tabs 紧凑化**：32px 容器 / 26px 项 / 13px 字号（受控例外，已写入 AGENTS UI 规范）。
- 门禁：`check-ui` 圆角白名单加入 `8`（DSH radius-sm，表单控件用）；`render-test.mjs` 新增 `#view=bind-qr|bind-manual` 截图入口与 132 项断言。
- i18n：新增 `qr.bindTitle` 等 7 键，删除旧弹窗键（113 键 zh/en 一致）。

### 测试

- `render-test.mjs` 120 → **132 项断言**；`npm test` 263/263；`npm run check` / smoke 37 全绿。

### 已知限制

- 离线预览用原生控件近似 primitives；真实宿主视觉需重启回归；Lark 与飞书共用同一品牌图形。

## 0.6.4 — 2026-10-26

设置页平台标识换成真实品牌 Logo。

### 变更

- **平台 Logo**：`lib/client.js` 内联 9 个平台的品牌 SVG（Telegram / 飞书 / Lark / 钉钉 / 企业微信 / 微信 / QQ / Discord / Slack），替换原字母徽标；`PlatformLogo` 尺寸限定 16 / 24 / 26（越界回退 24），wecom / discord 16px 用 compact viewBox，未知平台回退中性字母标；无外链图片与网络请求。
- Logo 使用点：左栏平台行、右栏 inspector 标题、添加账号弹窗、侧栏会话行徽标、IM 频道分组头；删除原字母徽标彩色底样式。
- 来源与合规：图标路径取自 `@michengai/dsh-im-connect`（Apache-2.0）的 `BrandMark`，集中放在 `#region brand-icons` 并附来源/商标声明；README 新增「品牌图标与商标」一节，AGENTS 补对应 UI 规则。
- `scripts/check-ui.mjs`：品牌色只在 `#region brand-icons` 内放行。

### 测试

- `render-test.mjs` 111 → **120 项断言**（9 平台 SVG、无 img/http、尺寸白名单、compact viewBox、region 与商标声明、五处使用点）；`npm test` 263/263；`npm run check` 全绿。

## 0.6.3 — 2026-10-26

设置页对齐 im-connect 布局 + 二维码不再依赖可选包。

### 修复

- **二维码「不可用」**：新增零依赖二维码编码器 `lib/engine/qr/qr-encode.js`（byte/UTF-8、纠错 M、v1–10 自动选版、RS 纠错+交织、8 掩码罚分、手写灰度 PNG + CRC32）。`render.js` 改为「已安装 `qrcode` 时优先用它 → 缺失或失败自动回落内置编码器」，本地 `link:` 安装 / 未装可选依赖时扫码也能出图；与 `qrcode@1.5.4` 对比 **170 组矩阵逐位一致**、1–213 字节版本选择全部一致。

### 变更

- **设置页改为 im-connect 式两栏**：左栏平台手风琴（平台标识 / 名称 / 「X 个账号 · Y 在线」/ 添加账号 / 展开箭头，账号行嵌套在平台内），右栏为选中账号的**内联 inspector**（工作区 / 模型 / 权限 / 私聊准入 / 接收开关 + 「更多设置」折叠推理强度、Agent 预设、发送方式、命令权限 + 检查连接 / 重新连接 / 移除接入）；删除原账号设置 Modal 与诊断 Modal；待批准私聊 warning 区块在两栏上方；「新账号默认设置」改为左栏底部入口 + Modal；窄容器（<720px）降单栏。
- i18n：新增 `inspector.*` / `account.statusDisconnected`，删除 9 个旧 Modal 键（113 键 zh/en 一致）。
- QR 失败占位文案改为可重试提示。

### 测试

- `scripts/test-qr.mjs` 24 → **30**（内置编码器矩阵 / PNG / 无依赖兜底）；`render-test.mjs` 105 → **111 项**（两栏、手风琴、inspector、空态、无旧 Modal）；`npm test` **263/263**；smoke 37。

### 已知限制

- 平台标识仍是字母徽标（不用第三方品牌图）；真实宿主视觉需重启回归一次；primitives 无 `Select`，枚举用 `SegmentedTabs`。

## 0.6.2 — 2026-10-26

设置页布局按 im-connect 结构重构（无功能变化）。

### 变更

- **去掉重复的账号列表**：删除平台卡下方独立的「账号」卡片；改为**平台卡内展开显示该平台的账号**（卡头：平台标识 / 名称 / 「N 个账号 · M 在线」/ 添加账号 / 展开箭头）；默认展开上次选中账号所在平台，支持点击与 Enter/Space 展开（`aria-expanded`）。
- **账号行简化**：列表行只保留备注（点击就地编辑）、状态 Tag（已连接 / 连接中 / 未连接 / 已停止 / 接收已暂停）、接收消息 Switch、设置按钮；模型/工作区等细节移入账号设置弹窗。
- **待批准私聊上移**：改为平台卡上方的 warning 区块（警示边框 + Tag + 「用户名 · 账号名 + 批准/拒绝」），无待批时不渲染。
- **诊断入口调整**：诊断/重连/删除从列表行移入账号设置弹窗。
- **新账号默认设置**：保留在页面底部，标题改为「新账号默认设置」并说明「新账号继承，可被单账号覆盖」。
- **i18n**：新增 `platform.counts` / `platform.noAccounts` 与 5 个账号状态键，删除 14 个不再使用的键（117 键 zh/en 一致）。

### 测试

- `render-test.mjs` 97 → **105 项断言**（平台分组嵌套、默认展开、五态状态、待批准顺序、无独立账号卡、诊断在弹窗内）；`npm run check` / smoke 37 / `npm test` 257 全绿。

### 已知限制

- 展开态不持久化（只默认展开上次选中平台）；诊断在弹窗内是切换而非叠加；离线预览用近似样式，真实宿主视觉需重启回归。

## 0.6.1 — 2026-10-26

UI / 插件规范审计与整改（无功能变化）。

### 变更

- **接入 DSH 官方 primitives**：`lib/client.js` 改为 `require('@deepseek-ai/dsh-client-ui-primitives')`，手写的 Btn / Switch / Tag / Input / Modal / SegmentedTabs 全部改为薄适配层委托官方组件；删除对应自定义控件几何样式（CSS 14545B → 9030B），度量按规范（卡片 13px 15px、组件 12px、列表行 44px、字号 11–16、圆角 12/16/999）。
- **移除 DOM 试错导航**：删除按文案 `querySelectorAll` 找设置入口、伪造 `KeyboardEvent` 快捷键、20×100ms 轮询点击的整段实现；主栏改为静态 i18n 提示「设置 → IM」。`client.js` 已无 `querySelectorAll` / `new KeyboardEvent` / `MutationObserver`。
- **i18n**：移除弃用的 `panel.openSettings`（125 键，zh/en 一致）。
- **新增仓库门禁 `scripts/check-ui.mjs`**：require 白名单（react / react-dom / primitives）、禁 `console.*`、颜色只允许 token+fallback、字号白名单、圆角白名单、四槽位注册、locale.register NS；已接入 `npm run check` 与 CI。
- **文档/元数据对齐其他插件**：README / AGENTS / CONTRIBUTING / RELEASE 更新到 0.6 现状（9 渠道、扫码、257 单测、check-ui、文档索引与结构树）；`package.json` 的 `dsh.client.inject` 补 `dsh-client-ui-workspace`；`.gitignore` 补 `*.log` / `npm-debug.log*`。

### 测试

- `render-test.mjs` 92 → **97 项断言**（primitives 委托、无手写控件标记、无 style 覆写度量、无 DOM 试错）；`npm run check`（含 check-ui）/ smoke 37 / `npm test` 257 全绿。

### 已知限制

- 会话列表行仍用原生 `<button>`（DSH 无 ListRow primitive）；未采用 `P.SettingsForm` 表单族；未在真实宿主做视觉回归（离线 render harness 验证）。

## 0.6.0 — 2026-10-26

M5：**渲染增强**（不做真机联调，全部离线验证）。

### 新增

- **飞书长回复卡片化**：`send` 按内容选择渲染方式——短纯文本仍走 `msg_type=text`；含 Markdown 表格（连续 ≥2 行）/ 代码围栏 / 长度 > 800 字符改走 `interactive` 1.0 卡片（markdown 元素 + wide_screen_mode）；表格 >5 按表格边界拆多卡、单卡 ≤20000 字符；某段卡片被明确拒收时该段降级 text（不重发卡片），限流仍 `DeliveryRejected`。
- **Slack 长文 Block Kit 分块**：mrkdwn 转换后 ≤3000 字符保持单条 text；>3000 按 `section` 分块（每块 ≤3000，优先段落/换行，代码围栏按块重新开闭不悬空），一次 `chat.postMessage` 发 blocks + fallback text + `thread_ts`；单条 ≤50 block，超出拆多条消息；部分送达后失败按「送达未知」处理，避免整条重发。
- **升级策略明确**：README 写明**不提供自更新**，升级只走 DSH Web「插件」页（官方 `pluginManager.installBundle` 流程）。

### 变更

- 版本升到 `0.6.0`；自更新与「9 套独立卡片皮肤」明确不做（官方插件页接管升级；各平台保留原生富文本/按钮能力，不做逐平台皮肤）。
- 仓库门禁新增 `scripts/check-ui.mjs` 并接入 `npm run check`：`lib/client.js` 只允许 require `react` / `react-dom` / `@deepseek-ai/dsh-client-ui-primitives`，禁止 `console.*`，裸色值必须包在 `var(--dsw-*, fallback)` / `var(--ds-*, fallback)` 里，字号只允许 9.5/11/12/13/14/16/20、圆角只允许 4/12/16/999（含 50%），四个槽位与 locale 注册必须存在。

### 测试

- 飞书 20 → **25**、Slack 27 → **38**；全量 `npm test` **257/257**；smoke 37、渲染断言 92。

### 已知限制

- 未做真机 / 真实开放平台联调（全部假 fetch / 假 SDK 离线验证）。
- 飞书仅单条 >5 表格或 >20000 字符触发多卡拆分；Slack 单条 fallback 文本超 3000 会截断（blocks 完整）、>50 block 的多条发送不是原子操作。
- 不做流式编辑 / AI Card 流式 / 9 平台独立皮肤。

## 0.5.0 — 2026-10-26

M4：**Discord / Slack + 全渠道文件出站**（仍不做真机联调，全部离线验证）。渠道覆盖与 `@michengai/dsh-im-connect` 对齐（9 个平台）。

### 新增

- **Discord 渠道**：Gateway v10（零依赖），identify/resume + 心跳 ack 检测、断线退避；私聊 / 频道 @bot / 自建 thread 免 @；附件（图片 ≤10 MB、文件 ≤20 MB）下载；`components` 按钮与 `MESSAGE_COMPONENT` 回调；`sendFile` multipart；typing 与表情回执；只读 probe。
- **Slack 渠道**：Socket Mode（零依赖），`apps.connections.open` + envelope ack + 重连退避；`message` / `app_mention`，频道被 @ 后在线程内回复、已参与线程免重复 @；附件（`files.slack.com` 白名单）；Block Kit 按钮与 `block_actions` 回调；两步 `sendFile` 上传；reactions 状态回执；只读 probe。
- **钉钉出站文件**：媒体上传（`media/upload`）→ 文件消息主动发送（`sessionWebhook` 无文件能力，固定走主动发送 API）；≤20 MB、临时文件清理、错误分类与脱敏。
- **企业微信出站文件**：`uploadMedia` → 优先回调帧 `replyMedia`，帧缺失/过期降级主动推送；≤20 MB。
- **微信出站文件**：`getuploadurl`（md5/PKCS7/随机 aeskey）→ CDN AES-128-ECB 上传 → `sendmessage` 媒体 item（图片/视频/文件三类）；≤20 MB、临时文件清理与脱敏。
- **测试**：Discord 15、Slack 27、企微 25→34、微信 26→34、钉钉 15→20；全量 `npm test` **241/241**。

### 变更

- 渠道注册表：Discord / Slack 启用；9 个平台全部可用。
- 版本升到 `0.5.0`；Discord / Slack 运行时零依赖（仅内置 fetch/WebSocket）。

### 安全

- Discord / Slack token 全程脱敏；Gateway resume 状态与 Socket 会话不落日志。
- 全渠道出站文件统一 ≤20 MB、文件名 basename 化、临时文件 0600 且用完即删。

### 已知限制

- 未做真机 / 真实开放平台联调（全部假 fetch / 假 WebSocket / 假 SDK 离线验证）。
- Discord 需开 Message Content Intent；Slack 需按文档配置 scopes 与事件订阅；两者均不做流式编辑 / slash commands。
- QQ 无按钮 / typing / reaction / 扫码；微信仅私聊、仅扫码。
- 同一 DSH 实例面向一个人（互信小团队群聊可用）；不做多租户、用户级配额与公网入口。

## 0.4.0 — 2026-10-26

M3：**国内四渠道 + 扫码绑定**（仍不做真机联调，全部离线验证）。

### 新增

- **钉钉渠道**：`dingtalk-stream` Stream 长连接（可选依赖），text / richText / picture / file 归一化，回复优先走收到的 `sessionWebhook`（拿不到时主动发送兜底），互动卡片按钮，消息表情状态回执，只读 probe。
- **企业微信渠道**：`@wecom/aibot-node-sdk` WebSocket 长连接（可选依赖），text / mixed / voice / image / file，回调通道 `skipMerge`（不等合并窗口），模板卡片按钮（5 秒更新窗口内），只读 probe。
- **微信 iLink 渠道**：纯 `fetch` + `crypto`（零依赖，仅官方协议、不逆向个人号），HTTP 长轮询 + `syncBuf` 持久化，文本 / 图片（CDN AES-128-ECB 解密）/ 语音 / 文件，仅私聊、单用户白名单，token 连续失效 3 次要求重扫。
- **QQ 渠道**：官方 WS 网关（零依赖），access token 提前 5 分钟刷新、op10→op2 identify、心跳与指数退避、C2C / 群 @、引用展开、附件有界下载（≤20 MiB）、markdown 永久降级、被动 `msg_id` 窗口 5 分钟、文件发送。
- **扫码绑定**：设置页「添加账号」支持扫码（飞书 / Lark / 钉钉 / 企微 / 微信；微信仅扫码）；Host 侧 `PairingHub` + 四个平台 connector，设备码协议全走出站 HTTP，二维码本地渲染（可选依赖 `qrcode`，不经外部服务）；API 新增 `qr.start / qr.status / qr.refresh / qr.cancel`，接口不回传凭据；状态机含 `saving` 阶段禁止取消、过期自动清码、重复 start 幂等。
- **测试**：新增钉钉 15、企微 25、微信 26、QQ 14、扫码 24；全量 `npm test` **177/177**；渲染断言 92 项。

### 变更

- 渠道注册表：钉钉 / 企业微信 / 微信 / QQ 从「即将支持」改为可用；微信字段补齐（botToken 等）供扫码落库。
- 版本升到 `0.4.0`；`optionalDependencies` 增加 `dingtalk-stream`、`@wecom/aibot-node-sdk`、`qrcode`。
- `/im` API 写操作集合增加 `qr.start / qr.refresh / qr.cancel`；客户端 i18n 126 键（新增 15 个 `qr.*`）。

### 安全

- 扫码接口只返回二维码与阶段，**不返回任何凭据**；二维码本地生成，禁止外部服务。
- 各渠道 token / appSecret / sessionWebhook / AES key / wss 票据全程脱敏；钉钉 sessionWebhook 按聊天保存但不进日志。
- 微信只走官方 iLink、建议专用小号、设置页明示风险。

### 已知限制

- 未做真机 / 真实开放平台联调（全部假 fetch / 假 SDK 离线验证）。
- QQ 无按钮 / typing / reaction / 扫码（手填凭据）；微信无群聊、无语义按钮。
- Discord / Slack 在 M4；扫码目前不含 QQ。
- 同一 DSH 实例面向一个人（互信小团队群聊可用）；不做多租户、用户级配额与公网入口。

## 0.3.0 — 2026-10-26

M2：**文件双向 + 导出 + 会话命令 + 限流**（仍不做真机联调，全部离线验证）。

### 新增

- **入站文件**：Telegram `document`、飞书 `file/audio/media/video` 下载（Telegram ≤20 MB、飞书 ≤20 MB，按声明+流式双重校验）→ `ctx.fileUploads.uploadStream` 换 `receiptId` → 作为 Chat 的 `file` part 提交；单条最多 4 个、累计 ≤20 MiB；失败回提示且不丢文字。
- **出站文件回传**：只回传本回合成功写入（`write` / `edit` / `str_replace_editor`）或 `deliverables/presented` 的文件；读取走宿主 `workspaceFiles`（回退 `fs`），单文件失败只提示该文件；Telegram `sendDocument`、飞书 `file.create` + `message.create`。
- **`/export`**：复用宿主已授权的 `/api/session.export` 内部路由，ZIP ≤32 MiB 直接发回聊天。
- **会话命令**：`/rename`、`/fork`、`/mute`、`/unmute`、`/unbind`、`/history`（最近 10 条对话）。
- **限流与配额**：每聊天每分钟消息数（默认 30，只提示一次）、每账号每日注入次数（默认 300，命令/交互不占额度）；均可经插件 config 配置。
- **补发绑定校验**：自动补发前校验会话仍绑定到原账号/聊天，换绑或解绑的 journal 记录标 `blocked`，不会把结果发到别的聊天。
- **测试**：Telegram 29 → 37、飞书 16 → 20、命令 11 → 16；离线 smoke 31 → 36（文件入站/回传、限流、导出）。

### 变更

- 版本升到 `0.3.0`；`cordis.patch.yml` 增加 `rateLimitPerMinute` 与 `dailyInjectCap`。
- `ChannelAdapter` 的 `sendFile` 由「M2 预留」改为正式能力；新增可选 `addStatusReaction` / `sendAction` 声明（M1 已实现）。
- 文件/图片注入统一走 `buildPromptContent`（文本 + image part + file part）。

### 安全

- 文件读取只通过宿主 `workspaceFiles`（或旧宿主 `fs` 服务），不接受 IM 侧传入的任意路径；文件名只保留 basename。
- 入站文件上限、出站 32 MiB 上限、ZIP 32 MiB 上限均在插件侧再校验一次，避免把平台/宿主限制之外的数据塞进内存。
- 补发前绑定校验，避免换绑后把旧会话结果发到新聊天。

### 已知限制

- 未做真机 / 真实开放平台联调（全部假 fetch / 假 SDK 离线验证）。
- 文件出站目前只有 Telegram / 飞书 / QR 支持；钉钉 / 企业微信 / 微信的出站文件在 M4 补（引擎会自动跳过不支持 sendFile 的渠道）。
- 不做图片生成/相册聚合、不做流式文件、不做文件预览；扫码不含 QQ（QQ 手填凭据）。
- 扫码接入在 M3；Discord / Slack 在 M4。
- 同一 DSH 实例面向一个人（互信小团队群聊可用）；不做多租户、用户级配额与公网入口。

## 0.2.0 — 2026-10-26

M1：**飞书 / Lark + 图片输入 + 按钮回调 + 命令补齐**（仍不做真机联调，全部离线验证）。

### 新增

- **飞书 / Lark 渠道**：`@larksuiteoapi/node-sdk` 懒加载（optionalDependency），WebSocket 长连接 + 事件分发；`im.message.receive_v1` 文本 / 富文本 / 图片 / 文件元数据归一化；群聊按机器人 `open_id` 判定 @；图片经 `messageResource` 下载并按魔数校验；长连接建立前只读校验凭据与 bot 身份；`probe()` 只读诊断。
- **Telegram 图片输入**：`photo`/图片文档 → `getFile` → 下载（禁重定向、≤10 MB、魔数校验）→ 与 Chat 共用图片准入提交。
- **图片注入管线**：图片消息绕开合并窗口，走 `sessionController.prompt` 的 `image` part（base64）；失败回固定提示、不丢文字。
- **按钮回调**：适配器 `sendChoices` + `actionToken` 归一化；审批「批准 / 拒绝」、提问选项、`/menu` 都可点按钮（Telegram inline keyboard、飞书交互卡片）；无按钮能力自动降级文字序号，回数字可回填命令。
- **命令补齐**：`/sessions`、`/session <n|id>`、`/workspaces`、`/workspace <n|path>`、`/models`、`/model <n|provider/model>`、`/reasoning [档位]`、`/menu`。
- **状态反馈**：`sendAction('typing')` 与消息表情（处理中/完成/失败），失败只记日志不影响正文。
- **测试**：Telegram 单测 14 → 29；新增飞书单测 16、命令单测 11；离线 smoke 28 → 31。

### 变更

- 渠道注册表：飞书 / Lark 从「即将支持」改为可用；`createChannel` 按平台把 `domain` 传给飞书适配器。
- 版本升到 `0.2.0`；`engines.dsh` 仍为 `>=0.2.1-rc.2 <0.3.0`。
- CI / Release 门禁统一跑 `npm test`（telegram + feishu + commands）。

### 安全

- 飞书 `appSecret` 全程不落日志/错误/状态/probe；图片下载只由平台返回的 `file_path` 拼接，禁止跟随重定向。
- 按钮 token 一次性、5 分钟过期，Host 侧映射，不信任平台回调里的其它字段；旧按钮失效有明确提示。

### 已知限制

- 未做真机 / 真实开放平台联调（全部假 SDK / 假 fetch 离线验证）。
- 文件收发、`/export`、限流、后台补发完整化在 M2；扫码接入在 M3。
- 飞书文件入站只识别元数据不下载；卡片不支持表格拆分/流式更新；重启后点旧卡片可能按私聊处理（回调缓存丢失）。
- 同一 DSH 实例面向一个人（互信小团队群聊可用）；不做多租户、用户级配额与公网入口。

## 0.1.0 — 2026-10-26

首个 M0 版本：**Telegram ↔ 本机 DSH** 的可靠闭环。

### 新增

- **Telegram 渠道**：HTTP 长轮询（`getUpdates` + offset 游标持久化）、入站去重、私聊/群聊 @ 判定、长回答按 4000 字符分片、只读连接诊断；检测到 bot 配置过 webhook 时拒绝启动并提示先删除。
- **IM 引擎**：准入（私聊默认仅已批准、群聊必须 @）、命令（`/help /id /status /stop /new /clear` + `/delivery` 查看与手动重试 + 宿主命令透传）、工具审批与交互提问接管（发起者校验、5 分钟超时按取消）、3 秒合并窗口、同一聊天串行队列、聊天 ↔ DSH 会话持久映射、三态投递 + 交付 journal。
- **设置 → IM**：账号增删 / 启停 / 重连 / 诊断，模型 / 工作区 / 权限预设 / 发送方式（排队或 steer），私聊准入与「待批准私聊」，命令权限（dm / group 两个开关），默认设置。
- **IM 频道主面板**与会话行平台标识：按平台聚合 IM 会话，点开即跳到对应 DSH 会话；会话行只在 idle 时显示平台图标。
- **i18n**：客户端字典 zh/en 键完全一致，NS `dsh-im`。
- **门禁与 CI**：`check-i18n` / `check-privacy`（本机路径、私有主机名、真实凭据、私钥）/ `check-shots`（截图必须离线 harness 生成并登记）三道门禁 + 离线 smoke + Telegram 单测。
- **发布链**：`v*` tag 触发，npm Trusted Publishing（OIDC，无 `NPM_TOKEN`）+ GitHub Release 正文自动取自本文件。

### 变更

- 状态目录统一为 `$DSH_HOME/im`（目录 0700、文件 0600、全部原子写）；配置项 `stateDir` / `cwd` / `mergeTimeoutSecs` / `provider` / `model` 通过 `cordis.patch.yml` 插入，插件 id `im`、管理面路由前缀 `/im`、i18n NS `dsh-im`。
- 平台注册表已列出全部 9 个平台：M0 只启用 Telegram，飞书 / Lark / 钉钉 / 企业微信 / 微信 / QQ / Discord / Slack 显示「即将支持」，不加载适配器。

### 安全

- 管理面 `/im` 全部走宿主 `connection.admit` 认证围栏，写操作额外要求 `x-dsh-im-client: 1`；请求体上限 1 MiB。
- 凭据优先宿主 `ctx.credentials`，无该服务时退到 `$DSH_HOME/im/secrets.json`（0600）；`accounts.json` 只存 `<field>Ref`，接口回包只给字段名，日志统一脱敏。
- 投递三态：只有平台明确拒收（`DeliveryRejected`）允许自动退避重试；**送达未知绝不自动重发**。
- 不需要公网 webhook：全部出站长连接；远程使用依赖宿主 `trustedHosts` + HTTPS 反代。

### 已知限制

- M0 只有 Telegram；飞书 / Lark 计划在 0.2.0，国内四家计划在 0.4.0，Discord / Slack 计划在 0.5.0。
- 文件收发、后台补发完整化、原生按钮菜单、`/export`、扫码接入在后续里程碑。
- 同一 DSH 实例面向一个人（互信小团队群聊可用）；不做多租户、用户级配额与公网入口。
