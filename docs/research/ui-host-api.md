# dsh-im-connect UI 与 DSH 宿主 API 逆向笔记（只读证据）

> 证据来源 A：`~/.dsh/profiles/web/node_modules/@michengai/dsh-im-connect`（v1.0.9，Apache-2.0）。
> 证据来源 B：已安装宿主 `~/.local/share/dsh-versions/0.2.1-rc.2/lib/node_modules/@deepseek-ai/dsh`（下称 `$DSH`）。
> `src/…`、`client.js:N` 相对包根；`$DSH/node_modules/@deepseek-ai/<pkg>/lib/types/…` 为宿主 .d.ts。
> `client.js` 是手写 UI bundle（3765 行，行号基准）；宿主实际加载 `lib/client.js`（4085 行 = 内联 `src/plugin-update-ui.js` 321 行 + `client.js`），故 `lib/client.js:N = client.js:N-321`（抽样 7 处一致）。
> 未联网、未改 `~/.dsh`、未读凭据值；查不到即写「未找到证据」。

## 0. 结论速览

| # | 结论 | 证据 |
|---|---|---|
| 1 | **`sidebar.channels` 在 0.2.1-rc.2 不存在**：宿主全部 `@deepseek-ai/*` 与已装全部插件中，该槽名只出现在 im-connect 自己的 bundle 里，无人 `declare`。所以 `ctx.slots.inject("sidebar.channels", …)` **永不执行**（死注册），「任务/频道」两页签不是它做的 | `client.js:3587`；`grep -rn "sidebar.channels" $DSH/node_modules/@deepseek-ai/*/lib` 与 `~/.dsh/profiles/web/node_modules` 均只命中 im-connect；槽契约无此名（`dsh-client-ui-sidebar/.../contract/slots.d.ts`、`dsh-client-ui-workspace/.../contract/slots.d.ts`） |
| 2 | 频道页签真身是**替换 `sidebar.workspaces` 的 occupant 组件**：把官方 `WorkspaceBrowser` 的 `entry.component` 换成自己的壳，壳内再渲染宿主原组件并喂过滤/合成的 `useSessions`/`useWorkspaces` 快照；配套 CSS 打 `data-row-key`、MutationObserver 注入菜单项 | `client.js:3614-3752`、`:2519-2565`、`:2619/2687/2752` |
| 3 | 设置页用官方 `settings.section`（list/root）；导航只读 `id`/`order`/`label`，**没有 icon 字段**，im-connect 传的 `icon:"chat"` 被忽略，另用 MutationObserver 往 `[role="dialog"] nav button` 塞 mask 图标 | `client.js:3571-3585`；`dsh-client-ui-settings-general/lib/client.js:305-320`；`dsh-client-ui-settings/.../contract/slots.d.ts:73-85`；图标 hack `client.js:3484-3569` |
| 4 | 交互接管**不调宿主方法，而是拦 waterfall 事件**：`user-questions/request`、`approval/request`（`global:true, prepend:true`）；旧路径才 `ctx.get('userQuestions', false)` 包 `service.ask` | `src/engine/gateway.ts:226-248, 849-880`；`dsh-user-questions/lib/types/types.d.ts:145`；`dsh-user-approval/lib/types/types.d.ts:75` |
| 5 | HTTP 鉴权用 `connection.requestRejection(req)`（`401｜403｜undefined`），不是 `admit`；缺该方法直接 503「宿主认证服务尚未就绪或版本不支持」 | `src/manager.ts:734-745`；`dsh-client-connection/lib/types/rpc-host.d.ts:37-39`、`rpc.d.ts:82` |
| 6 | 版本门**不是 im-connect 实现的**：包内无任何 0.2.x 版本比较；由宿主 `evaluatePluginCompatibility()`（有 `engines.dsh` 只看它，否则逐个校验 `@deepseek-ai/dsh*` peers）+ `plugin-manager` 安装期拒绝构成 | `package.json`（无 `engines.dsh`、7 条 peer）；`dsh-app-boot/lib/types/plugin-compatibility.d.ts:18-26`；`dsh-plugin-manager/lib/index.js:1759/2041/2286` |

**对 DESIGN.md 的纠正**：§0「三个原生槽位：`settings.section`、`sidebar.channels`、`sidebar.session.row.leading`」中的第二个不存在，替代方案见 §7-A。

---

## 1. 设置页信息架构与组件

### 1.1 注册（唯一入口）

```js
ctx.slots.inject("settings.section", () => ctx.slots.register({
  name: "settings.section", id: "im-assistant", order: 40,
  label: () => t("settings.label"), icon: "chat", locale: IM_LOCALE_NS,
  inject: () => ({ createWorkspace: i => ctx.workspaces.create(i),
                   pickDirectory: () => pickHostDirectory(ctx), permissionT, modelT, presetT }),
}, LocalizedSettingsPage));
```
`client.js:3571-3585`；`LocalizedSettingsPage` 用 `useSyncExternalStore(subscribeLocale, localeSnapshot)` 在切语言时重渲染（`:3487-3490`）。

- 槽契约：`kind:'list'`，`scope:'root'`，owner props **只有 `{ close(): void }`** —— 设置页没有别的入场券，数据必须自取（`dsh-client-ui-settings/lib/types/client/contract/slots.d.ts:144-156`）。
- 导航行只读 `{id, order, label}`（`dsh-client-ui-settings-general/lib/client.js:305-320`）；`label` 可为 getter：`resolveSlotLabel = e => typeof e === "function" ? e() : e`（`$DSH/.../dsh-web-frontend/dist/assets/index-CN7NIWNw.js:120`）。
- 每个槽组件都能拿到渲染器注入的标准 props：全局 `useSessions`/`useWorkspaces`、per-session hooks、`renderSlot`、locale 的 `t`（`dsh-client-ui-renderer/lib/client.js:726-748`）。im-connect 的 `props.useWorkspaces(...)`（`client.js:2151`）走的就是这条正路。

### 1.2 页面分区

| 区块 | 内容（含证据） |
|---|---|
| 标题行 `.ima-title-row` | `h2` + GitHub/反馈两枚 `primitives.Button`；`.ima-title-links` 是自更新 UI 的 DOM 注入锚点（`client.js:2254-2272`；`src/plugin-update-ui.js:234-321`） |
| 说明 + 错误条 | `settings.description`；`NoticeBar type=error`（`:2272-2274`） |
| 待批准 | warning `role=region` + 每用户一行：`用户名 · 账号名` + 批准/拒绝（`:2276-2293`） |
| 渠道分组 | 每个渠道一块：品牌 Logo（内联 SVG）+ 名称 + 「N 个账号」+「添加账号」+ 折叠箭头；展开为账号行（`:2297-2330`） |
| 账号行 | 名称备注（内联编辑）、状态 `Tag`（已连接/连接中/未连接/已停止/接收已暂停）、「接收消息」`Switch`、「设置」按钮（`:2308-2328`） |
| 账号设置 Modal | 720px，`zIndex:1100`，`layerOwner:"settings-account"`（`:2332-2345`） |
| 添加账号 Modal | 快捷绑定（扫码）/ 手动配置两 tab；手动 = 按渠道凭据字段 + 工作区/模型/权限必选（`:1383-1604`） |
| 二维码 | QR 图 + 倒计时 + 「已扫码请确认」+ 重新生成；2s 轮询状态（`:1459-1473`） |
| 连接诊断 | `AccountConnectionCheck`：检查时间 + 每项 `strong(localized id)` + `Tag(passed/failed/unverified)` + reason + `durationMs/HTTP xxx/Code xxx` + 「未发测试消息」声明（`:1910-1932`） |

设置页导航依赖 DOM：`openImSettingsPage()` 用 `document.querySelectorAll('[role="dialog"] nav button' …)` 文案匹配点击（`client.js:457-583`；`SETTINGS_CODEX_PAGE_SELECTOR="[data-dcu-settings-page]"`，`:423`）——宿主改 DOM 即失效。

### 1.3 账号设置 Modal 字段（两列网格）

工作区 `Select`（footer 项「添加工作区…」→ 原生目录选择器）｜Agent 预设 `Select`｜模型 `Select`（按 provider 分组 + reasoning 标注）｜推理强度 `Select`｜权限 `Select`（`danger-full-access` 需二次确认勾选）｜私聊准入（仅已批准/所有人）｜发送方式（排队/插话）｜私聊+群聊命令开关。
证据：`client.js:1740-1898`；权限二次确认 `:1858-1884`；命令权限 `:1887-1901`。

### 1.4 宿主 primitives

只 `require` 三样：`react`、`react-dom`、`@deepseek-ai/dsh-client-ui-primitives`（`client.js:9-12`）。用到 `Button / Menu / Modal / Modal.useModal / SegmentedTabs / Select / Switch / Tag / Checkbox` + 大量 `Icon*Regular|Medium`（`pickHostIcon` 带旧名回退，`:26-49`）；`Button` 是 forwardRef 对象（`typeof==='object'`），故有 `isHostComponent()` 判定（`:17-19`）。
primitives 完整导出面无常驻 .d.ts（见 §8），可从 shell bundle 的冻结命名空间读出（约 150+ 项，含 `MenuItemButton / HoverCard / StateDot / Toast / Tooltip / SettingsForm / SegmentedControl / PermissionIcon*`）：`index-CN7NIWNw.js:188`（`const zU=Object.freeze(Object.defineProperty({__proto__:null,…})`）。

### 1.5 i18n

- 客户端 NS `im-connect`（`client.js:591`），`ctx.locale.register(NS, IM_LOCALES)`（`:3442`）；zh/en **各 255 键**（脚本去重统计，两语完全对齐）。
- 复用宿主通用 NS：`permission.access`、`model`、`settings.agentPreset`（`client.js:3453-3455`；声明分别在 `dsh-client-ui-permission-presets/lib/types/client/locales.d.ts:3`、`dsh-client-ui-model-selection/.../index.d.ts:9-12`、`dsh-client-ui-agent-preset/.../index.d.ts:24`）。
- 包内 `locale/zh.json|en.json` **只有 `meta.title/description`**，是插件展示层，与 UI 字典无关（宿主读取见 `dsh-app-boot/lib/types/profile.d.ts:138-146`：`dsh.bundle.patch` + `icon` + `./locale/*.json`）。

---

## 2. 工作区频道 / 会话行 UI

### 2.1 四个注册点，两个是真的

| 注册 | 0.2.1-rc.2 是否存在 | 实际效果 |
|---|---|---|
| `settings.section` | 是（list） | 设置→IM助理（§1） |
| `sidebar.channels` | **否** | inject 永不触发，`LocalizedChannelRail` 从未挂载；`client.js:3468-3473` 注释自认「只当页签占用信号…保留占位」 |
| `sidebar.session.row.leading` | 是（list/root） | 频道会话行 16px 品牌标（2.2） |
| `sidebar.workspaces` | 是（single/root，已被 ui-workspace 占用） | 不是注册而是**劫持**（2.3） |

### 2.2 `sidebar.session.row.leading`（唯一「正统」频道 UI 接入点）

```js
ctx.slots.inject("sidebar.session.row.leading", () => ctx.slots.register({
  name: "sidebar.session.row.leading", id: "im-connect-session-channel", order: 10,
}, ({ sessionId }) => { const ch = channelIdOfSession(sessionId); return ch ? h("span", {className:"ima-session-channel-icon"}, h(Logo,{id:ch,small:true})) : null; }));
```
`client.js:3602-3612`。宿主契约限制：`kind:'list'`, `scope:'root'`，owner props **只有 `{sessionId}`**；座位在标题前 16px 状态点单元，**有待审批/新消息/运行中时状态点顶替**，仅 idle 行渲染；archived 行留空（`dsh-client-ui-workspace/.../contract/slots.d.ts:112-136`、`SessionRowScheduleOwnerProps` `:100-110`）。
同文件另有更可用的槽：`sidebar.session.row.hover`（悬停卡片中段，同 owner）、`sidebar.workspaces.session.menu.item`（会话「…」菜单，owner `{sessionId, displayTitle}`，`order` 插进 shipped 的 100/200/300/400/450）、`sidebar.workspaces.session.row.action`（行尾悬停按钮）。

### 2.3 频道页签的真实机制（劫持 `sidebar.workspaces`）

1. 取当前 occupant（ui-workspace 的 `WorkspaceBrowser`）：`entriesOfSlot("sidebar.workspaces")`，跳过已带 `__dshNativeTab*`/`__imConnect*` 标记者（`client.js:3393-3411`）。
2. 自建私有页签注册表 `__dshNativeTabs`（`version:1`，`getTabs/insert/subscribe/addSessionFilter/addSessionOpener`），挂到 occupant 与包装组件上（`:3104-3156`）。
3. 把 `official.component` 换成 `DshNativeTabWorkspaceShell`，内部渲染 `LocalizedSessionSwitcher`（官方组件 + 自己的 t/回调 + 页签条）（`:3693-3712`）。
4. 插「频道」页签：`registry.insert({id:"channels", label:t("rail.channels"), order:20, matchSession:isChannelSession, render})`（`:3661-3680`）。
5. `subscribe("sidebar.workspaces")` + `subscribe("sidebar")` + `window` 事件 `dsh-native-sidebar-change` + 20×250ms 重试处理加载顺序（`:3740-3752`）。
6. 兜底 `ImSidebarFallbackBoundary`：渲染异常回落宿主原组件，避免「左侧会话列表整块空白」（`:3370-3393`）。

「频道」页**不重写列表**，而是给官方任务树喂过滤后的快照：`useChannelSessions` 按 `memberIds` 过滤 `ids/byId`；`useChannelWorkspaces` 在「按频道」时合成伪 workspace，其余分组保留真实 workspace 但过滤 `sessionIds`；替换 `useSessions/useWorkspaces` 后交给 `Official`（`client.js:2519-2565, 2899-2955, 3060-3068`）。

### 2.4 频道会话识别

- id 前缀 `im:<accountInstance>:<dm|group>:<13 位时间戳>:<chatId>`，DSH 会话头不写 `origin=im`（`src/engine/session-id.ts:2-4, 45-52`）。
- `isChannelSession(id) = id.startsWith("im:") || channelSessionIds.has(id)`（`client.js:902`）；`channelIdOfSession` 兼容「已接入的普通 id」映射（`:891-900`）。
- 每次 `/channels` 的 `groups` 刷新映射并触发一次宿主 `sessions.refresh()`（`:867-889, 3412-3440`）。

### 2.5 绕过官方 API 的 DOM/CSS 手段（照抄需谨慎）

| 手段 | 目的 | 证据 |
|---|---|---|
| CSS 覆盖 `[data-row-key="workspace:<id>"] > span:first-child` | 品牌标替换文件夹图标并压住 hover chevron | `client.js:2619-2685` |
| MutationObserver 注入第 4 个分组菜单项「按频道」 | 官方「分组方式」无扩展位 | `:2687-2750` |
| MutationObserver 往设置导航行 prepend mask 图标 | `settings.section` 无 icon | `:3484-3569` |
| `ReactDOM.createRoot/flushSync` 把 React 树渲成 HTML 字符串再注入 | 生成 data-URL 图标 | `:2583-2605` |
| 私有 `__dshNativeTabs`、`__imConnectWrapped` 标记 | 与自家其它插件页签互操作 | `:3104-3175, 3393-3411` |

---

## 3. client ↔ host 通信

### 3.1 形态：same-origin fetch + 轮询，**无推送**

```js
const API_BASE = "/api/dsh-im-connect";
const api = (path, opts) => {
  const request = { ...opts, credentials: "same-origin", cache: "no-store" };
  if (method !== "GET" && method !== "HEAD") {
    request.headers = { "content-type":"application/json", ..., "x-dsh-im-connect-client":"1" };
    if (request.body === undefined) request.body = "{}";
  }
  return fetch(API_BASE + path, request).then(r => r.json())…
};
```
`client.js:588, 938-951`。鉴权复用宿主登录 Cookie，客户端不持 token；`x-dsh-im-connect-client:1` 是 CSRF 兜底（宿主侧 `src/manager.ts:746-747`）。响应统一 `{ok, error?, …}`，`{ok:false}` 由 `serverText()` 翻 i18n 键（`client.js:1136-1145`）。
**客户端零 SSE/WebSocket**（`grep EventSource|WebSocket client.js` 无命中）；host→client 无推送通道。

### 3.2 轮询策略（值得借鉴）

- `/channels` 单例 store `createChannelRefreshStore`：单飞请求、失败退避 `min(4000·2^n, 60000)`、`visibilityState==="hidden"` 停表、恢复可见立刻刷、最后订阅者退订即 abort（`client.js:953-1024`）；变更后 `invalidate()` 等旧请求落地再发（`:999-1005`）。
- QR 状态 2s `setInterval`，成功后 800ms 关闭（`:1459-1473`）；自更新一次性 GET（`src/plugin-update-ui.js:36-60`）。

### 3.3 非 HTTP 桥

| 桥 | 用途 | 证据 |
|---|---|---|
| `localStorage["dsh-im-connect.settings.selected-account"]` | 记住选中账号 | `client.js:590, 1029-1035` |
| `sessionStorage` + `CustomEvent("dsh-im-connect:open-channel-settings")` | 侧栏「频道设置」跳设置页定位账号 | `:420-441, 2200-2224` |
| `window.__dshSessionsOpen(id)` | 打开会话兼容捷径 | `:1323, 3491` |
| `globalThis.__DSH_DIRECTORY_PICKER__.pick()` | 原生目录选择器（优先于 `uiWorkspace.pickDirectory`） | `:1255-1273` |
| `ctx.get(name)` 宽探测 | 跨宿主版本找 `sessions/uiWorkspace/dialog/workspaces` | `:1170-1185` |

`dialog` 服务名在 0.2.1-rc.2 的 `@deepseek-ai/*` .d.ts 里**未找到声明**，属兜底探测；正常路径 `uiWorkspace.pickDirectory()`。

### 3.4 host 侧消费的 DSH 事件（IM 语义都挂这里）

`agent/inbox/{inserted,claimed,discarded}`（投递确认/进度）、`session/event`、`agent/assistant-stream`（新版增量）、`session/disposed`、`api-session/removed`、`approval/request`（waterfall，prepend）、`user-questions/request`（waterfall，prepend）、`internal/service`（迟到注册的 `userQuestions`）——全部 `{global:true}`，证据 `src/engine/gateway.ts:198-248`。

---

## 4. bundle 加载与打包约定

### 4.1 页面侧协议

`client.js:4` 即全部：`window.__ModuleLoader__.load({ id:"@michengai/dsh-im-connect", factory:(require)=>{ … return module.exports } })`。
权威类型（`dsh-client-modules/lib/types/client/manifest.d.ts`）：`ClientBundleRegistration={id, chunk?, factory(require)}`；`DshWindow={__DSH_BOOT__?, __ModuleLoader__?}`，`__ModuleLoader__` 先 `queue` 后 `live`；脚本执行只**注册工厂**，模块体副作用（含 CSS 注入）在 factory 内、首次 import 物化并记忆化。

### 4.2 `package.json.dsh` 字段（im-connect 实际值）

```json
"dsh": { "bundle": { "patch": "./cordis.patch.yml" },
         "client": { "inject": ["@deepseek-ai/dsh-client-locale","@deepseek-ai/dsh-client-ui-slots",
                                "@deepseek-ai/dsh-client-ui-primitives","@deepseek-ai/dsh-client-ui-settings"],
                     "platform": "web" } }
```

宿主语义（`dsh-package-manifest/lib/types/types.d.ts:88-124`）：

| 字段 | 真实含义/限制 |
|---|---|
| `dsh.bundle.patch` | 一个或有序多个 patch 文件（相对包根），由 profile 启动器叠加 |
| `dsh.profile.bundles` | profile 自身有序 bundle 层列表 |
| `dsh.client.platform` | **必填**；只认 `"web"`，否则该行被忽略（`dsh-client-modules/lib/index.js:733`） |
| `dsh.client.inject` | **信息性**包名依赖边（工厂到达 + Cordis 条目组合），**不是** Cordis 服务注入（`types.d.ts:104-108` 原文 "not Cordis service injection"） |
| `dsh.client.immediately` | 第一阶段预取；缺省 = 共享 application 批次。im-connect **未设** |
| `dsh.client.external` | 超出客户端基线的模块表请求；缺省 = 仅基线。im-connect **未设** |

解析链：读 `dsh.client` → `parseDshClient()` 校验 → `platform!=="web"` 跳过（`client-modules/lib/index.js:728-741`）→ 必须能从 `exports["./client"]` 解析 bundle，否则报 `declares dsh.client but exports no "./client" bundle`（`:171-181, 738`）。im-connect 的 `exports["./client"]="./lib/client.js"` ⇒ **真正加载的是 `lib/client.js`**。服务路径 `/plugins/<pkg>/client.js`，多包合并成 combo `??a/client.js,b/client.js&rev=<rev>`（`:205`）。

### 4.3 客户端基线模块表（11 个词条，bundle 里 `require` 只能用这些 + 自留 external）

`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。
证据：`$DSH/.../dsh-web-frontend/dist/assets/index-CN7NIWNw.js:190` 的 `function SZ(){return{…}}`（静态模块表 → `create({staticModules})`）。

### 4.4 槽位注册 API（`@deepseek-ai/dsh-client-ui-slots`）

该包**未随安装落盘**（`$DSH/node_modules/@deepseek-ai/` 无此目录；devDependency + shell 静态表）。运行时导出可从 shell bundle 精确读出：
`{ SlotCore, SlotOwnershipError, StaleAuthorizationError, resolveSlotLabel, standardHookPropName }`（`index-CN7NIWNw.js:120`）。

`SlotCore.register(options, component) → disposer` 的真实校验（同处 `$I=class`）：

- 共用选项：`name`（必须已被某父条目 `children` 声明，否则抛 `slot "x" is not declared`）、`key`（keyed 必填）、`id`（list 必填）、`order`、`label`、`priority`（默认 0）、`select`（chain 必填）、`inject`、`children`、`store`、`locale`、`registrant`。
- `single`：同 `priority` 只能一个（重复抛错），**priority 更低者渲染**；改 priority 可 shadow。
- `keyed`：`key` 必填，`(key,priority)` 唯一。`list`：`id` 必填，`(id,priority)` 唯一，按 `(priority, order)` 升序。
- `entriesOfSlot(key)`：每 cell（list=`id`/keyed=`key`/single=单 cell）返回**第一个 live 条目**；`entries(key)` 返回原始数组（含被 shadow 者）。

`SlotRegistry` 层（`dsh-client-ui-renderer/lib/types/client/registry.d.ts`）：`register`、`registerFactory`、`inject(key, cb)`（声明存在时执行、消失时回滚、随插件 fiber 卸载）、`entries`、`entriesOfSlot`、`subscribe(key, fn)`、`getVersion(key)`、`spec(key)`、`install/renderSlot/installLocale/provideRoot/installScope`、`snapshot`、`onEntryError`。
**`inject()` 的关键行为：槽未被声明时回调不执行、也不报错** —— 这就是 `sidebar.channels` 静默失效的原因。

### 4.5 bundle 组装顺序

`~/.dsh/profiles/web/cordis.yml` 首行注释：空数组，树由 patch 组合——`dsh.profile.bundles` 每层 → `cordis.patch.yml` → 任意 `--patch` 覆盖层。im-connect 的 bundle 层只有：

```yaml
- insert:
    - id: im-connect
      name: '@michengai/dsh-im-connect'
```
（`cordis.patch.yml`；patch 类型 `cordis-plugin-include/lib/types/index.d.ts:27-39`：`{id?, insert?: EntryOptions[], name?, config?, group?, disabled?, inject?, intercept?, isolate?}`，同列表后续 patch 可再命中 `insert` 进来的条目。）
profile 当前 8 个 bundles（`~/.dsh/profiles/web/package.json`），pnpm 安装 + `dependencies`（本地插件用 `link:`）。

---

## 5. DSH 宿主 API 清单（签名 + 来源）

缩写：`C=<pkg>/lib/types/<file>.d.ts`，`pkg` 均在 `$DSH/node_modules/@deepseek-ai/`。

### 5.1 HTTP / 连接

| API | 签名 | 来源 |
|---|---|---|
| `ctx.webServer.register` | `register({kind:'exact'\|'prefix'; path; handler(req,res): void\|Promise<void>}): () => void`；重复 `(kind,path)` 抛错 | `C=dsh-host-webserver/index.d.ts`（`WebRoute`、`WebServer.register`） |
| `ctx.webServer.registerUpgrade / registerFallback / tapIndex` | `registerUpgrade({path, handler(req,socket,head)})`；`registerFallback(handler)` 单占位；`tapIndex(html=>html)` | 同上 |
| `ctx.connection.requestRejection` | `(request: ConnectionTrustRequest) => 401\|403\|undefined`，做 Host/Origin 围栏 + 要求已认证 live Peer。**管理面首选** | `dsh-client-connection/rpc-host.d.ts:37`；`rpc.d.ts:77-82` |
| `ctx.connection.admit` | `(request) => {peer}\|{rejection:401\|403}`，把请求对到 Peer，不做围栏 | `rpc-host.d.ts:39`；`rpc.d.ts:93-98` |
| `ctx.connection.admitConnection` | `(request) => {peer, release()}\|{rejection:401\|403\|409}`，用于 socket upgrade | `rpc-host.d.ts:41` |
| `ctx.connection.fetch.register` | `register({path, methods, requestBody:'buffered'\|'streaming', fetch(Request)=>Promise<Response>}): () => Promise<void>`，挂 `/api` exact 路由，**比裸 webServer 更省心** | `rpc.d.ts:107-141` |

### 5.2 Agent / 模型 / 预设 / 会话

| API | 关键成员 | 来源 |
|---|---|---|
| `ctx.agents` | `create({sessionId, meta?:{cwd,parentSession,isSeeded,origin,delegationDepth,agentPreset}, agentOptions?:{provider,model,reasoningEffort}, seed?, setup?(agentCtx,agent?)}): Promise<AgentHandle>`；`resume({resumeSessionId, …})`；`get(id): Agent\|undefined`；`withoutInitiator(op)` | `dsh-agent/index.d.ts:48-100, 253, 278-286, 343` |
| `installModelSelection` | `(agentCtx, selection: ModelSelectionRef) => () => void`（im-connect 仅旧宿主用，`src/optional-modules.d.ts`） | `dsh-agent/model-selection.d.ts:49` |
| `ctx.agentPresets` | `mount(ctx, id?): Promise<AgentPreset>`；`list()`；`defaultId`；`register(def)`；`inspectCompositions()` | `dsh-agent-preset-registry/index.d.ts:45-100` |
| `ctx.agentDefaultModel` | `currentSelection(): ModelSelection`；`saveSelection(next): Promise<void>` | `dsh-agent-default-model/index.d.ts` |
| `ctx.llm` | `registerAdapter(providers, adapter)`；`models(provider)`；`catalog()` | `dsh-llm/index.d.ts:30, 258-370` |
| `ctx.permissionPresets` | `names`、`catalog()`、`current(session)`、`resolve(name)`、`optionOf(name)`、`set(session,name)`、`registerAuto(admit)`；配置项 `defaultPreset` | `dsh-permission-presets/index.d.ts:95-190` |
| `ctx.sessionController` | `resolveAgent(sessionId): Promise<ApiSessionAgentResult>`、`inspect`、`list`、`search`、`create`、`rename`、`fork`、`prompt`、`attachment`、`cancel`、`page`、`follow`、`projections`、`modelCatalog` | `dsh-api-session-controller/index.d.ts:46-218` |
| `ctx.sessionPersistence` | `create(header, opts?): Promise<SessionHandle>`、`open(id, access, opts?)`、`flush()`、`stat(id)`、`list(opts?)`；`SessionHandle` 负责 append/read/close | `dsh-session-persistence/index.d.ts:78-160` |

im-connect 用法：`src/engine/router.ts:555-585`（create）、`:528-552`（resume）、`:700`（`agentPresets.mount`）、`:707-713`（`permissionPresets.set`）、`:519`（`agents.get`）、`:504-512`（`sessionController.resolveAgent`，仅 adopted 会话）。

### 5.3 凭据 / 文件

| API | 关键成员 | 来源 |
|---|---|---|
| `ctx.credentials` | `resolve(ref)`/`describe(ref)`/`set(ref,v)`/`unset(ref)`/`readRecord(key)`/`describeRecord(key)`/`listRecords()`/`modifyRecord(key,mutate)`/`deleteRecord(key)`；构造器 `credentialRef(value)`、`credentialKey(scope,id)` | `dsh-credentials/index.d.ts:18-220`（abstract `CredentialProvider`） |
| `ctx.attachments` | `saveFile`/`saveFileStream`/`readFileStream`/`saveImage(s)`/`readImage`/`admitPromptContent`/`imageHostPath` | `dsh-attachment/index.d.ts:17-140` |
| `ctx.fileUploads` | `uploadStream({sessionId, data: AsyncIterable<Uint8Array>, signal?, name?}) => {receiptId,…}`；`upload(agent,req,signal)`；`resolve(agent,receiptId)`；`bindPrompt(agent,receiptIds,requestId)`；`retirePrompt` | `dsh-client-file-upload/index.d.ts:48-100` |
| `ctx.workspaceFiles` | `read(scope,path,range,signal)`、`readAll/readBytes(scope,path,…,signal)`、目录列举/订阅；`WorkspaceFileScope={sessionId, workspaceRoot}`；配置上限 `maxBytes/maxFileBytes/maxLines/maxEntries` | `dsh-api-workspace-files/index.d.ts:30-120` |

im-connect：`src/engine/file-input.ts:12`（`host.get('fileUploads').uploadStream` → `{type:'file', receiptId}` 作 prompt part）、`src/engine/file-delivery.ts:154-162`（`workspaceFiles.readAll/readBytes`）。凭据层自己做了「宿主服务 → 文件保险箱」双轨（`src/engine/credentials.ts`）。

### 5.4 交互接管（最关键的宿主 API）

**提问（waterfall）**
```ts
'user-questions/request'(this: Scoped<Agent>, request: AskUserQuestionRequestEvent,
                         next: () => Promise<AskUserQuestionAnswer>): Promise<AskUserQuestionAnswer>
```
`request={questions, agent?, signal?, wait?:{callId, timed?}}`；**返回答案即认领，调 `next()` 交下一个 answerer**；scope 过滤，`{global:true}` 收全部 agent。来源 `dsh-user-questions/types.d.ts:117-146`。服务本体：`ctx.userQuestions.ask(request)`、`askTimed(req&{agent}, callId, timeoutMs)`、`answer(agent,callId,answer)`、`attachWait(agent,callId,signal)`（`dsh-user-questions/index.d.ts:59-115`）。

**审批（waterfall）**
```ts
'approval/request'(this: Scoped<Agent>, req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome>
```
`req={agent, toolName, callId?, reason?, displayReason?, signal?}`（`dsh-user-approval/types.d.ts:54-80`）。

**im-connect 实际做法**（两代并存）：
1. 新版：`ctx.on('user-questions/request', (req,next)=>this.onUserQuestions(req,next), {global:true, prepend:true})`（`src/engine/gateway.ts:237-241`）；审批同理 `:232-236`。
2. 旧版：`ctx.get('userQuestions', false)` 取服务 → 读 `service.ask` 的 own descriptor → `Reflect.defineProperty` 换成 wrapper，并用 `Symbol` 标记防重复包装（`gateway.ts:849-880`）。
3. 迟到服务：监听 Cordis 内置事件 `ctx.on('internal/service', (name, value)=>…)`（`cordis/lib/types/events.d.ts:228`）+ 最多 8 次重试定时器（`gateway.ts:236, 830-847`）。日志「已接管 userQuestions service」出自此路径，失败才打「暂未发现」。

### 5.5 客户端服务

| 服务 | 关键成员 | 来源 |
|---|---|---|
| `ctx.slots` | 见 §4.4 | `dsh-client-ui-renderer/registry.d.ts` |
| `ctx.locale` | `register(ns, {zh,en})` 或 `register(ns, locale, dict)`；`bind(ns)`；`subscribe(fn)`；`getSnapshot()`；`setLocale(id)`；`addLanguage({id,label,fallback})` | `dsh-client-locale/index.d.ts:136-230` |
| `ctx.sessions` | `list: ObservableSnapshot<SessionListState>`；`retain(target,opts)`；`using(id,{source},fn)`；`binding(id)`；`fork(opts)`；`list.getSnapshot()` | `dsh-api-session-controller/contract/sessions.d.ts:45-160` |
| `ctx.workspaces` | `list`；`create({path})`；`rename/delete/insertBefore/archiveSession/unarchiveSession` | `dsh-api-workspace-controller/service.d.ts:38-126` |
| `ctx.uiWorkspace` | `openSession(target)`；`forkSession(id,…)`；`connectWorkspace`；`startSession`；`archiveSession(id,{stopActivity})`；`unarchiveSession`；`pin/unpinSession`；`pickDirectory(): Promise<string\|null>`；`listDirectory`；`createDirectory` | `dsh-client-ui-workspace/navigation.d.ts:20-110` |
| `ctx.layout` | `selectPanel(id: MainPanelId\|null)`；`panelInfo`；sidebar 开合 | `dsh-client-ui-layout/service.d.ts:14-60` |

---

## 6. 版本门机制

### 6.1 im-connect 声明了什么

- `package.json`：`engines={node:"^22.19.0 || >=24.0.0"}` —— **只有 node，无 `engines.dsh`**。
- 7 条 `peerDependencies` 同一联合范围 `0.2.0-rc.1 || 0.2.0-rc.2 || 0.2.1-rc.1 || 0.2.1-rc.2`：`@deepseek-ai/dsh-agent`、`dsh-client-locale`、`dsh-client-ui-primitives`、`dsh-client-ui-settings`、`dsh-client-ui-slots`、`dsh-host-webserver`，加 `@deepseek-ai/cordis@^4.0.2`。
- 包内**无版本比较代码**：`grep -rn "0\.2\.[01]" src/ lib/` 只命中 IPv4 掩码常量；也无 semver 依赖。

### 6.2 真正的判定在宿主

`evaluatePluginCompatibility(manifest, exemptions?, runtimeVersion?)`（`dsh-app-boot/lib/types/plugin-compatibility.d.ts:18-26`）：
- **声明了 `engines.dsh` 就只看它**，peerDependencies 被忽略；否则逐个校验 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` peers 是否满足当前 runtime；预发布参与 range；`workspace:^|~|*` 指当前 runtime；空/非法 range 视为不满足。
- **profile 启动**：不满足的 bundle 记入 `SkippedBundle{packageName, reason}`（`dsh-app-boot/lib/types/profile.d.ts:79-84, 240`）⇒「插件不运行，配置仍留在 profile」，与 README 描述一致。
- **安装/升级**：`plugin-manager` 抛 `ManagementFailure('incompatible-version', [IncompatiblePlugin…])`（`dsh-plugin-manager/lib/index.js:1759, 2041, 2286`；类型 `.../types/types.d.ts:8-31`），`requirements` 的键就是 `engines.dsh` 或 peer 包名。

### 6.3 im-connect 自己的运行时**能力探测**（不是版本号）

| 探测 | 行为 | 证据 |
|---|---|---|
| `ctx.get('connection')?.requestRejection` 缺失 | 前缀路由一律 503「宿主认证服务尚未就绪或版本不支持」 | `src/manager.ts:734-745` |
| 诊断返回体 `diagnostics.version !== 1` 或缺 `checks` | 前端提示 `connection.restartRequired`「前后端版本不一致，请重启 DSH」 | `client.js:1972-1978`，i18n 键 `connection.restartRequired` |
| 逐个 `typeof` 探测 `sessions.retain/open/fork`、`uiWorkspace.*`、`workspaces.pickDirectory`、`agents.*` | 缺失则降级或显式报错（如「当前 Host 无法新增工作区」） | `client.js:1232-1310`；`src/engine/router.ts:299, 528, 555` |

### 6.4 给 @ponydev/dsh-im 的建议

用**单一 `engines.dsh`** 表达兼容（如 `">=0.2.1-rc.1 <0.3.0"`），不要撒 7 条 peer：peer 列表易漏包，且一旦有 `engines.dsh`，peer 完全不参与判定。运行时仍需「能力探测 + 明确 503/提示」兜底——版本门只挡安装/启动，挡不住能力漂移。

---

## 7. 两张清单

### A. 可直接复用的 DSH 能力

| 能力 | 用哪个 API | 备注 |
|---|---|---|
| 设置页 | `settings.section`（list）注册 `{id, order, label}` | **无 icon**；图标只能画在页面里 |
| 设置页头部动作 | `settings.action`（list） | 比 im-connect 往 `.ima-title-links` 塞 DOM 干净 |
| 会话行 IM 标识 | `sidebar.session.row.leading`（owner `{sessionId}`） | 16px，仅 idle 行，状态点优先 |
| 会话行悬停信息 | `sidebar.session.row.hover`（同 owner） | 悬停卡片中段 |
| 会话菜单/行尾按钮 | `sidebar.workspaces.session.menu.item` / `.row.action`（owner `{sessionId, displayTitle}`） | `order` 插进 100/200/300/400/450 |
| **IM 会话独立主面板 + 侧栏图标** | `main`（keyed，`key=PANEL_ID`）+ `sidebar.panellist`（list，`id=PANEL_ID`）+ `ctx.layout.selectPanel(id)` | **官方先例** `dsh-client-ui-schedule/lib/client.js:7474-7494`；这是替代「劫持 sidebar.workspaces」的正路 |
| 侧栏底部入口 | `sidebar.footer.action`（list，owner `{wide}`） | 只给列宽 |
| 全局浮层（状态灯/Toast） | `shell.overlay`（list，点击穿透） | `dsh-client-ui-layout/index.d.ts:81-96` |
| 会话页头部工具 | `conversation.session.header.utilities/.actions/.leading/.corner` | `dsh-client-ui-conversation/.../contract/slots.d.ts:211-260` |
| 右侧栏页签（诊断面板） | `ctx.sidebarRightTabs.register(def)` + `sidebar.right.pane.tab` / `.title` | 先例 `dsh-client-ui-schedule/lib/client.js:7466-7480` |
| 表单控件 | `primitives.Select/Switch/Tag/Modal/Button/Menu/SegmentedTabs/Checkbox` | 基线模块表内 |
| 语言 | `ctx.locale.register(ns, {zh,en})` + `bind(ns)` | 双参形式要求两语键集一致 |
| 创建/恢复会话 | `ctx.agents.create/resume` + `agentPresets.mount` + `permissionPresets.set` | 顺序照 `router.ts:500-585, 690-715` |
| 接管审批/提问 | `approval/request` + `user-questions/request` waterfall（`{global:true, prepend:true}`） | 返回即认领，必须处理 `signal` |
| 收文件 / 发文件 | `ctx.fileUploads.uploadStream` → `{receiptId}`；`ctx.workspaceFiles.readAll/readBytes` | `file-input.ts:12`、`file-delivery.ts:154` |
| 凭据 | `ctx.credentials`（set/unset/describe/modifyRecord…） | 文件保险箱需自己写 |
| HTTP 管理面 | `webServer.register({kind:'prefix'})` + `connection.requestRejection`；或 `connection.fetch.register` | §5.1 |
| 插件展示 | `dsh.bundle.patch` + `locale/{zh,en}.json.meta` + `icon` | 两层 i18n 别混 |

### B. 必须自己实现 / 不要照抄

| 项 | 原因 |
|---|---|
| **频道列表 UI** | 没有 `sidebar.channels`；官方侧栏只有「按工作区/单列表」。要么用 `main`+`sidebar.panellist` 独立面板，要么自己劫持 `sidebar.workspaces`（= 300+ 行 hack + 4 处 DOM/CSS 注入 + 私有协议） |
| 消息↔会话映射、准入、队列、合并、投递三态 | DSH 不提供（见 `research/core-engine.md`） |
| 各平台适配器、凭据校验/诊断、二维码绑定 | DSH 只存凭据，不判可用性；QR 全自研（`src/channels/qr/`，见 `research/channels.md`） |
| 插件自更新 | DSH 无此 API；im-connect 自带 `/api/michengai/…/update` + 信任判定 + pnpm/CLI（`src/plugin-updater.ts`）。MVP 建议不做 |
| 设置页导航图标 | `settings.section` 无 icon，只能 mask 图标 + MutationObserver（脆） |
| 侧栏分组菜单扩展、会话分组图标替换 | 均无扩展位，只能 MutationObserver / CSS `data-row-key`（脆） |
| 前后端版本一致性校验 | DSH 无现成机制；im-connect 用「诊断体 version 字段」自建。同包发布时可用同一个 `package.json.version` 注入 index 或 `/assistant` 响应，前端比对后提示重启 |
| 会话 id 命名空间 | 宿主不校验，`im:` 前缀只是约定（`src/engine/session-id.ts:2-4`） |

---

## 8. 未找到证据 / 未验证

| 项 | 状态 |
|---|---|
| `dsh-client-ui-slots` / `-ui-primitives` / `-ui-dockkit` 的 `.d.ts` | **未找到**：三者是 devDependency，安装态只有 shell bundle 运行时命名空间（§4.4、§1.4 的导出以 bundle 为准，别指望类型提示） |
| `sidebar.channels` 槽 | **不存在**；DESIGN.md 需改 |
| `ctx.dialog` 服务 | **未找到**声明（仅 im-connect 兜底探测） |
| `settings.section` 的 `icon` 选项 | 契约里**没有**；宿主导航只读 id/order/label |
| `agent/inbox/*`、`agent/assistant-stream` 的宿主 .d.ts | 本次未逐一定位（仅 im-connect 侧核对）；精确签名需再查 `dsh-agent`/`dsh-session` 的事件契约 |
| 运行时 UI 截图/实测 | 未做（无浏览器自动化；纯静态证据） |
| `lib/client.js` 与 `client.js` 全量等价性 | 仅抽样 7 处偏移一致（+321），未做全文件语义审计 |
