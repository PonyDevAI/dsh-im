# dsh-im · 宿主扩展面与证据（architecture-surfaces）

> 给 [DESIGN.md](DESIGN.md) 的“事实附录”：本文件只记录**可核对的宿主扩展点与 API**，不重复设计。所有结论来自 DSH `0.2.1-rc.2` 安装态与 `@michengai/dsh-im-connect@1.0.9` 源码的只读逆向；逆向明细见 [research/ui-host-api.md](research/ui-host-api.md)、[research/core-engine.md](research/core-engine.md)、[research/channels.md](research/channels.md)。
>
> 路径缩写：
> - `$DSH` = `~/.local/share/dsh-versions/0.2.1-rc.2/lib/node_modules/@deepseek-ai/dsh`
> - `$PKG` = `$DSH/node_modules/@deepseek-ai`（宿主随附包）
> - `$CAT` = `$PKG/dsh-cordis-client-runner/lib/client.js`（运行时生成的 slot 目录，行号为实测）
> - `$IM` = `~/.dsh/profiles/web/node_modules/@michengai/dsh-im-connect`（对照实现）

---

## 0. 三条关键结论

1. **`sidebar.channels` 在 0.2.1-rc.2 不存在**。`$PKG` 全部包与已装插件均无声明；`$IM/client.js:3587` 的注册永不执行（`ctx.slots.inject` 在槽未声明时静默跳过）。「IM 会话列表」必须另找位置。
2. **官方正路是「独立主面板」**：`main`（keyed）+ `sidebar.panellist`（list，id 与 main 的 key 对齐）+ `sidebar.session.row.leading`（会话行标识）。先例是宿主自带 schedule 插件（`$PKG/dsh-client-ui-schedule/lib/client.js:7473-7490`）。
3. **交互接管用 waterfall 事件**，不是服务方法：`approval/request`、`user-questions/request`（`{global:true, prepend:true}`），返回答案即认领，`next()` 交回下一个 answerer。不要学 im-connect 旧路径去 wrap `userQuestions.ask`。

---

## 1. 客户端槽位（`ctx.slots`）

### 1.1 本插件要用的槽（均为 0.2.1-rc.2 实存）

| 槽位 | 基数 / 作用域 | 注册选项 | Owner props | 声明方 | 备注 |
|---|---|---|---|---|---|
| `settings.section` | list / root | `id`（必填）、`order`、`label` | `{ close() }` | `sidebar.settings` 的条目（client-ui-settings-general） | 设置页正文列；**没有 icon 选项**（`$CAT:5292`） |
| `main` | keyed / root | `key`（必填，新 key 即新面板） | — | `root`（client-ui-layout） | 中央面板；占用的 key 会被替换（`$CAT:4324`） |
| `sidebar.panellist` | list / root | `id`（必填）、`order`、`label` | `{ size, active }` | `sidebar`（client-ui-sidebar） | `id` 自动对应 `main` 的同名 key，侧栏负责按钮与切换（`$CAT:5700`） |
| `sidebar.session.row.leading` | list / root | `id`、`order`、`label` | `{ sessionId }` | `sidebar.workspaces`（client-ui-workspace） | 标题前 16px 格；**仅 idle 行渲染**，状态点/新消息会顶替（`$CAT:6353`） |
| `sidebar.session.row.hover` | list / root | 同上 | `{ sessionId }` | 同上 | 悬停卡片中段 |
| `sidebar.workspaces.session.menu.item` | list / root | `id`、`order` | `{ sessionId, displayTitle }` | 同上 | 会话「⋯」菜单行；`order` 插在官方 100/200/300/400/450 之间 |
| `conversation.session.header.utilities` | list / session | `id`、`order` | 会话上下文 | `conversation`（client-ui-conversation） | 会话头部工具区（`$CAT:3999`） |
| `sidebar.footer.action` | list / root | `id`、`order` | `{ wide }` | `sidebar` | 设置旁的小入口（如在线状态点）（`$CAT:5652`） |
| `shell.overlay` | list / root | `id`、`order` | — | `root` | 全局浮层（Toast/状态胶囊），点击穿透 |
| `sidebar.right.pane.tab` / `.title` | keyed / session | `key` | — | `rightbar.session`（client-ui-sidebar-right） | 右侧栏页签（详情/诊断），`$CAT:5748` |

注册方式（官方先例写法）：

```js
ctx.slots.inject('settings.section', () => ctx.slots.register(
  { name: 'settings.section', id: 'im-assistant', order: 40, label: () => t('settings.label'), locale: 'dsh-im' },
  SettingsPage,
))
ctx.slots.inject('main', () => ctx.slots.register(
  { name: 'main', key: 'im-channels', locale: 'dsh-im' }, ChannelsPage,
))
ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
  { name: 'sidebar.panellist', id: 'im-channels', order: 10, label: () => t('panel.label'), locale: 'dsh-im' }, ChannelsIcon,
))
ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register(
  { name: 'sidebar.session.row.leading', id: 'im-badge', order: 10 }, ImBadge,
))
```

槽服务关键行为（`$PKG/dsh-client-ui-renderer/lib/types/client/registry.d.ts` 与 shell bundle 的 `SlotCore.register`）：

- `inject(key, cb)`：**槽被声明时才执行**，声明消失自动回滚；随插件 fiber 卸载。→ 不存在的槽不报错，这也是可选的 Codex UI 兼容点。
- list：`id` 必填，`(id, priority)` 唯一，按 `(priority, order)` 渲染；single：同 priority 只能一个；keyed：`key` 必填。
- `name` 必须是父条目已声明过的槽，否则抛 `slot "x" is not declared`。
- 每个槽组件都能拿到标准 props：`useSessions` / `useWorkspaces` / `useSessionStatus` / `renderSlot` / locale `t` 等（`$PKG/dsh-client-ui-renderer/lib/client.js:726-748`）。

### 1.2 明确不可用 / 不要用

| 做法 | 结论 |
|---|---|
| `sidebar.channels` | 不存在；除非装 Codex UI（那是它的私有槽），不作为依赖 |
| 劫持 `sidebar.workspaces` 的 occupant（换 `entry.component`） | im-connect 的做法（`$IM/client.js:3614-3752`）；依赖官方组件内部结构 + CSS `data-row-key` + MutationObserver，宿主改版即碎 |
| `settings.section` 传 `icon` | 契约无此字段，被忽略；im-connect 用 MutationObserver 往导航塞图标（脆） |
| 侧栏「分组方式」菜单加项 | 无扩展位；im-connect 用 MutationObserver（脆） |
| `ctx.dialog` 服务 | 宿主无此声明；目录选择用 `ctx.uiWorkspace.pickDirectory()` |

---

## 2. Host 侧服务与事件

### 2.1 HTTP / 连接

| API | 签名（摘自 `.d.ts`） | 来源 |
|---|---|---|
| `ctx.webServer.register` | `({kind:'exact'\|'prefix', path, handler(req,res)}) => () => void`；重复 `(kind,path)` 抛错 | `$PKG/dsh-host-webserver/lib/types/index.d.ts` |
| `ctx.connection.admit` | `(req:{headers}) => {peer} \| {rejection:401\|403}` | `$PKG/dsh-client-connection/lib/types/rpc.d.ts:93-98` |
| `ctx.connection.requestRejection` | `(req) => 401 \| 403 \| undefined`（Host/Origin + 登录态） | `rpc.host.d.ts:37`、`rpc.d.ts:77-82` |
| `ctx.connection.fetch.register` | `({path, methods, requestBody:'buffered'\|'streaming', fetch(Request)=>Promise<Response>}) => () => Promise<void>`，挂 `/api` 下 exact 路由，自带信任/认证 | `rpc.d.ts:107-141` |

**本插件选择**：`webServer.register({kind:'prefix', path:'/api/dsh-im'})` + `connection.admit`（与 `dsh-phone` / `dsh-system-hud` / `dsh-tailscale` 一致）。im-connect 用的是等价的 `requestRejection`。二选一，不混用。

### 2.2 Agent / 会话 / 预设 / 模型

| API | 签名要点 | 来源 |
|---|---|---|
| `ctx.agents.create` | `create({ sessionId, meta?:{cwd, agentPreset, parentSession, isSeeded, origin, delegationDepth}, agentOptions?:{provider, model, reasoningEffort}, seed?, setup?(agentCtx, agent?) }) => Promise<AgentHandle>` | `$PKG/dsh-agent/lib/types/index.d.ts:278` |
| `ctx.agents.resume` | `resume({ resumeSessionId, agentOptions, setup }) => Promise<AgentHandle>` | 同上 `:286` |
| `ctx.agents.get` | `get(id) => Agent \| undefined` | 同上 `:343` |
| `ctx.agents.withoutInitiator` | `withoutInitiator(fn)`，创建/恢复时避免继承调用者身份 | 同上 `:253` |
| `ctx.agentPresets.mount` | `mount(ctx, id?) => Promise<AgentPreset>`（在 `setup` 里挂预设） | `$PKG/dsh-agent-preset-registry/lib/types/index.d.ts:91` |
| `ctx.permissionPresets` | `names` / `catalog()` / `optionOf(name)` / `set(session, name)` / `defaultSettings.defaultPreset` | `$PKG/dsh-permission-presets/lib/types/index.d.ts` |
| `ctx.agentDefaultModel` | `currentSelection()` / `saveSelection(next)` | `$PKG/dsh-agent-default-model/lib/types/index.d.ts` |
| `ctx.llm` | `catalog()` / `models(provider)` 等，设置页模型目录用 | `$PKG/dsh-llm/lib/types/index.d.ts` |
| `ctx.sessionController` | `prompt({requestId, sessionId, mode:'queue'\|'steer', content}, signal)` / `cancel(request)` / `follow(request, signal)` / `modelCatalog()` / `selectModel(request)` | `$PKG/dsh-api-session-controller/lib/types/{index,commands,history}.d.ts` |
| `ctx.sessionPersistence` | `list(options?) => Promise<readonly SessionPersistenceSnapshot[]>` | `$PKG/dsh-session-persistence/lib/types/index.d.ts:159` |
| `ctx.commands` | `register(definition) => () => void` / `list(agent) => readonly CommandDescriptor[]` / `execute(agent, line, submittedAttachments, signal) => Promise<CommandExecution \| undefined>`；IM 侧 `/help` 列宿主命令、未知命令透传 | `$PKG/dsh-commands/lib/types/index.d.ts:94-142` |

> 注入顺序照 im-connect 验证过的路径：`agents.create`（或 `resume`）→ 首条消息记录 `model/selection` → `setup` 里 `agentPresets.mount` + `permissionPresets.set`（`$IM/src/engine/router.ts:555-585, 690-715`）。

### 2.3 凭据 / 附件 / 文件

| API | 用途 | 来源 |
|---|---|---|
| `ctx.credentials` | `set/unset/describe/readRecord/resolve`，平台 token/appSecret 存这里 | `$PKG/dsh-credentials/lib/types/index.d.ts` |
| `ctx.attachments` | 图片落盘与 prompt 内容准入（`saveImage` / `admitPromptContent` / `validateImage`） | `$PKG/dsh-attachment/lib/types/index.d.ts` |
| `ctx.fileUploads` | `uploadStream({sessionId, data, name}) => {receiptId}`，作为 prompt 的 file part | `$PKG/dsh-client-file-upload/lib/types/index.d.ts` |
| `ctx.workspaceFiles` | `readAll/readBytes(scope, path, signal)`，出站文件回传 | `$PKG/dsh-api-workspace-files/lib/types/index.d.ts` |

### 2.4 交互接管（waterfall 事件）

```ts
// 审批：返回 ApprovalOutcome 即认领；调 next() 交回宿主
'approval/request'(this: Scoped<Agent>, req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome>
// req = { agent, toolName, callId?, reason?, displayReason?, signal? }

// 提问：返回 AskUserQuestionAnswer 即认领
'user-questions/request'(this: Scoped<Agent>, request: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>): Promise<AskUserQuestionAnswer>
// request = { questions, agent?, signal?, wait?: {callId, timed?} }
```

来源：`$PKG/dsh-user-approval/lib/types/types.d.ts:81`、`$PKG/dsh-user-questions/lib/types/types.d.ts:145`。
订阅方式：`ctx.on(name, handler, { global: true, prepend: true })`；**只在 sessionId 有 IM 绑定时接管**，否则 `next()`。

### 2.5 出站事件

| 事件 | 用途 | 来源 |
|---|---|---|
| `session/event` | 持久化会话事件（assistant 消息、`turn/end`、标题） | `$PKG/dsh-session/lib/types/index.d.ts:61` |
| `agent/assistant-stream` | 过程内增量（不进持久化事件），流式回复用 | `$PKG/dsh-agent/lib/types/runtime-types.d.ts:366` |
| `agent/inbox/{inserted,claimed,discarded}` | 队列/投递进度 | `$IM/src/engine/gateway.ts:198-214`（宿主类型未逐一核对） |
| `session/disposed` / `api-session/removed` | 清理映射 | 同上 `:225-231` |

---

## 3. 打包与加载

| 项 | 事实 | 来源 |
|---|---|---|
| 客户端入口 | `package.json.exports["./client"]` 必须指向真实 bundle；本插件用 `./lib/client.js`（无构建、手写） | `$PKG/dsh-client-modules/lib/index.js:171-181, 738` |
| `dsh.client.platform` | **必填且只认 `"web"`**；其它值整行被忽略 | `$PKG/dsh-package-manifest/lib/types/types.d.ts`、`dsh-client-modules/lib/index.js:728-741` |
| `dsh.client.inject` | 信息性包依赖边（决定工厂到达顺序），**不是 Cordis 注入** | 同上 `types.d.ts` |
| `dsh.client.external` | 允许 `require()` 超出「基线 11 词条」的模块；本插件不需要 | 同上 |
| 基线模块表（11） | `react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit` | `$DSH/.../dsh-web-frontend/dist/assets/index-*.js`（`staticModules`） |
| bundle 形态 | `window.__ModuleLoader__.load({ id, factory(require){…; return module.exports} })`；脚本执行只注册工厂，副作用首次 `require` 时物化 | `$PKG/dsh-client-modules/lib/types/client/manifest.d.ts` |
| Host bundle 补丁 | `package.json.dsh.bundle.patch`（一个或有序多个）+ profile 的 `cordis.patch.yml`；profile 组合顺序 = `dsh.profile.bundles` 各层 → `cordis.patch.yml` → `--patch` | `~/.dsh/profiles/web/cordis.yml` 首行注释、`$PKG/cordis-plugin-include/lib/types/index.d.ts:27-39` |
| 两层 i18n | `locale/{zh,en}.json` 只用于**插件展示**（`meta.title/description`）；UI 文案走 `ctx.locale.register(ns, {zh,en})` | `$PKG/dsh-app-boot/lib/types/profile.d.ts:138-146`；`$IM/client.js:3442` |

---

## 4. 版本门（宿主机制，不在插件里自己比版本）

- 宿主 `evaluatePluginCompatibility(manifest, exemptions?, runtimeVersion?)`：
  - **声明了 `engines.dsh` → 只看它**，peerDependencies 不参与；
  - 否则逐个校验 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 的 peerDependencies；
  - 预发布版本参与 range 比较；空/非法 range 视为不满足。
- 落地点：profile 启动时把不满足的 bundle 记为 `SkippedBundle`（插件不运行、配置保留）；`plugin-manager` 安装/升级期抛 `incompatible-version`。
- 来源：`$PKG/dsh-app-boot/lib/types/plugin-compatibility.d.ts:18-26`、`dsh-app-boot/lib/types/profile.d.ts:79-84`、`$PKG/dsh-plugin-manager/lib/index.js:1759/2041/2286`。
- **本插件结论**：只声明一个 `engines.dsh = ">=0.2.1-rc.2 <0.5.0-0"`，不撒 7 条 peer；运行时仍保留能力探测（缺服务 → 503/横幅），因为版本门只挡安装/启动，挡不住能力漂移。

---

## 5. client ↔ host 通信

- 同源 `fetch`（带 Cookie），**没有 SSE/WebSocket 推送**；状态变化靠轮询。
- 写请求：`content-type: application/json` + `x-dsh-im-client: 1`（CSRF 兜底）+ 1 MiB 上限。
- 轮询建议（照抄 im-connect 的成熟做法，`$IM/client.js:953-1024`）：
  - 单例请求（`flight`）+ 订阅者计数；
  - 失败指数退避 `min(4000·2^n, 60000)`；
  - `document.visibilityState === 'hidden'` 停表，恢复可见立刻刷新；
  - 变更后 `invalidate()` 等旧请求落地再发新请求，避免读到旧值；
  - 最后一个订阅者退订时 abort。
- 前后端版本一致性：宿主无现成机制；本插件在 `/state` 响应带 `contractVersion`，客户端不一致就提示重启（比 im-connect 的"诊断版本字段"更早暴露）。

---

## 6. 脆点清单（写代码时逐条对照）

| # | 脆点 | 应对 |
|---|---|---|
| 1 | `settings.section` 无 icon，导航项只能纯文字 | 接受无图标；图标画在页面标题行，不玩 MutationObserver |
| 2 | `sidebar.session.row.leading` 只对 idle 行渲染，运行中会被状态点顶替 | 图标只是辅助识别；不承担状态展示 |
| 3 | `main` 的 key 被占用会替换占用者 | 用命名空间 key（`im-channels`），注册前可 `entriesOfSlot('main')` 自检 |
| 4 | `ui-slots` / `ui-primitives` 无 `.d.ts`（devDependency，只有 shell 运行时命名空间） | 按运行时导出写；CI 里用 `test-render.html` 抓控制台错误 |
| 5 | 槽位/服务跨版本漂移 | 全部读 `.d.ts` + 安装态核对；缺能力降级，不静默 |
| 6 | 宿主事件签名未全部在 `.d.ts` 里（`agent/inbox/*` 等） | 用 `$IM` 的用法 + 宿主运行时事件表交叉验证；只用需要的最小字段 |
| 7 | 管理面无推送，状态延迟 | 轮询 + 短 TTL；IM 侧状态不受影响（IM 消息是即时驱动） |

---

## 7. 一句话

**UI 全走原生槽位（设置页 + 独立主面板 + 会话行标识），数据全走同源 fetch，交互接管只碰公开 waterfall 事件，版本兼容只声明 `engines.dsh`；不劫持组件、不猜 DOM、不 wrap 宿主服务。**
