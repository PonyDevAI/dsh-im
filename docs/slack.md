# Slack 渠道（M4）

> 适配器实现：[`lib/channels/slack.js`](../lib/channels/slack.js) · 离线测试：[`scripts/test-slack.mjs`](../scripts/test-slack.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

M4 新增 Slack 渠道：**零第三方依赖**，只用 Node 内置 `fetch` + `WebSocket` 走 Socket Mode 长连接；支持文字 / 图片 / 文件入站，文字 / Block Kit 按钮 / 文件出站，状态表情与只读诊断。不需要公网 webhook。

## 能力范围

| 项 | M4 行为 |
|---|---|
| 连接 | Socket Mode：`POST /api/apps.connections.open`（App Token，`xapp-`）换 wss 地址 → 连接 → 收 `hello`；断线按 **1/3/5/10/30s** 退避重连；`disconnect` 帧主动重连 |
| 启动校验 | 先 `auth.test`（Bot Token，`xoxb-`）拿 bot `user_id`（群聊 @ 判定必需），再换 Socket Mode 地址；鉴权类错误直接失败，网络错误保留适配器自动重连 |
| 事件确认 | 每条事件帧带 `envelope_id`，**先回 `{envelope_id}` 再处理**（Slack 要求 3 秒内确认） |
| 入站 | `message`（子类型白名单：无 / `file_share` / `thread_broadcast`）与 `app_mention`；私聊直通；频道/群聊被 @ 后**在线程内回复**（`chatId = <channel>~<thread_ts>`） |
| 群聊归属 | `addressed`：被 @（`app_mention` 或正文含 `<@bot>`），或该线程已参与过（后续跟进不需要再 @） |
| 忽略项 | bot 自己、`message_changed` / `message_deleted` / `channel_join` 等其它子类型、`hidden` 消息、非 message/app_mention 事件 |
| 附件 | 单条最多 8 个；图片 ≤10MB（魔数校验）、文件 ≤20MB；只从 `files.slack.com` 下载（带 Bearer，禁止重定向） |
| 出站 | `chat.postMessage`（Block Kit 可选），`mrkdwn: true`、关闭链接/媒体展开；`chatId` 带线程时自动 `thread_ts`；**长文（>3000）用 section 分块**（M5） |
| 按钮 | `sendChoices` → Block Kit `section` + `actions`，按钮 `value = token`；`block_actions` 回调先 ack → `actionToken` |
| 文件 | `sendFile` 两步上传：`files.getUploadURLExternal` → multipart 上传 → `files.completeUploadExternal`（可带 `channel_id` / `thread_ts`），≤20MB |
| 状态表情 | `reactions.add`：处理中 👀（eyes）、成功 ✅（white_check_mark）、失败 ❌（x）、等待 🤔（thinking_face）；失败只记日志 |
| 诊断 | `probe()`：`auth.test` + 现有 Socket 连接状态，只读、不发消息、不建新连接 |
| 不支持 | typing、`beginReply` 流式编辑、slash commands（M5+） |

## 接入步骤

1. **建 Slack App**：api.slack.com → Create New App → From scratch，选 workspace。
2. **开 Socket Mode**：Settings → Socket Mode → Enable；生成 **App-Level Token**（`xapp-`，scope `connections:write`）。
3. **Bot Token 与权限**：OAuth & Permissions → Bot Token Scopes 至少：
   - `app_mentions:read`（接收 @ 事件）
   - `chat:write`（发消息）
   - `channels:history` / `groups:history` / `im:history` / `mpim:history`（接收消息与线程跟进）
   - `files:read`（下载附件）、`files:write`（上传文件）
   - `reactions:write`（状态表情）
   然后 Install to Workspace，复制 **Bot User OAuth Token**（`xoxb-`）。
4. **订阅事件**：Event Subscriptions → Subscribe to bot events：`app_mention`、`message.channels`、`message.groups`、`message.im`、`message.mpim`。
5. **添加账号**：DSH Web → 设置 → **IM** → 添加 **Slack**，填 Bot Token / App Token（都进凭据库，`accounts.json` 只存 `<field>Ref`）。
6. **私聊准入**：按引擎规则，私聊默认仅「已批准」用户可驱动 agent。

> 权限或事件订阅缺失时表现为「消息收不到 / 附件 403」，本渠道不会自行补权限；`probe()` 的 `bot` 项只校验 token 本身。

## Socket Mode 运行时

- **握手**：`auth.test` → `apps.connections.open`（App Token）→ 校验 wss 地址（只接受 `slack.com` 域、`wss:`、无凭据/端口）→ 连接 → 等 `hello`（20s 超时）。
- **确认**：收到事件帧立即 `send({envelope_id})`，然后把 `events_api` / `interactive` 交给业务处理；ack 失败只记日志。
- **断线重连**：`close` 事件按 **1s → 3s → 5s → 10s → 30s** 递增退避（成功后计数归零）；`disconnect` 帧（`refresh_requested` 等）主动关闭并重连；`link_disabled` 视为配置错误，停止重连并给出错误状态。
- **去重**：同一 `channel + ts` 的事件只处理一次（Slack 会同时投递 `app_mention` 与 `message`），窗口 5 分钟。
- **参与线程**：被 @ 建立线程后记录 `channel~thread_ts`（`cursorDir/slack-threads.json`，按 bot `user_id` 隔离，可重启恢复），线程内后续未 @ 的回复也会响应。
- **串行处理**：同连接内 handler 串行执行，单条失败只记日志（不影响后续事件）。
- **stop 幂等**：停止标记 → 清重连定时器 → 关闭 socket → 清状态；`stop()` 后不再处理事件，可重新 `start()`。

## 入站归一化

| `ImMessage` 字段 | Slack 来源 |
|---|---|
| `chatId` | 私聊 `channel`；频道/群聊 `<channel>~<thread_ts>`（线程根 = 消息 `ts` 或已有 `thread_ts`） |
| `userId` | `event.user` |
| `username` | `event.username`（有则带） |
| `text` | 正文 mrkdwn 还原：bot 提及去掉、其它 `<@U|名字>` → `@名字`、频道链接/特殊提及还原、`<url|label>` → Markdown 链接、`&amp;` 等实体反转义 |
| `kind` | `channel_type === 'im'` 或频道号以 `D` 开头 → `dm`；其余 → `group` |
| `addressed` | 私聊恒 `true`；群聊 = 被 @ 或已参与线程 |
| `messageId` | `event.ts`；按钮回调为 `interaction:<message.ts>` |
| `actionToken` | 仅 `block_actions`：按钮 `value`（缺省回退 `action_id`） |
| `media` | 附件下载结果（见下） |
| `context` | `{ type, subtype, channelType }` |

附件处理：

- 单条消息最多 **8 个**；图片最多 4 张（引擎媒体上限）、文件最多 4 个，超出部分忽略并提示。
- 图片：≤10MB，下载后 `normalizeImageMedia`（PNG/JPEG/GIF/WebP，按字节魔数，不信任 `mimetype`）。
- 文件：≤20MB，`{ kind:'file', data, name, mediaType? }`；`name` 取 `file.name` basename，缺失时回退 URL pathname。
- URL 只允许 `https://files.slack.com/*`，下载带 `Authorization: Bearer <bot token>`、`redirect: 'error'`；响应是 HTML（登录页/代理）视为失败。
- 失败（超限 / 下载失败 / 非可信域名）**不丢文字**：回一条固定提示，正文照常交给 engine；只有坏附件、没有文字时只回提示不投递。

## 发送（`send`）

`chat.postMessage` payload：

```json
{ "channel": "C123", "text": "*粗体*", "mrkdwn": true,
  "unfurl_links": false, "unfurl_media": false, "thread_ts": "1700000000.000400" }
```

- 出站前把通用 Markdown 转成 Slack mrkdwn：`**x**` → `*x*`、`[t](url)` → `<url|t>`、`~~x~~` → `~x~`、`# 标题` → 整行粗体、代码围栏内原样；`&`/`<`/`>` 做实体转义。
- `maxMessageLength = 4000`（registry 唯一事实源），超长由 engine 分片，适配器不再二次切分。
- 错误分类：

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| HTTP 400 / 403（含 Slack `ok:false` 明确拒绝） | `DeliveryRejected` | 平台明确拒收；允许退避重试 / 补发 |
| HTTP 429 / `ratelimited` | `DeliveryRejected`，`retryAfterMs` 来自 `retry-after` 头 | 限流；按平台时间退避 |
| HTTP 5xx / `internal_error` / 网络 / 超时 | 普通 `Error` | 送达未知，绝不自动重发 |
| 空正文 / chatId 格式错 | 普通 `Error`（不发请求） | 调用方 bug |

> `ok:false` 但 HTTP 200 的响应（如 `invalid_auth`）按「送达未知」保守处理——只有明确 400/403/429 才自动重试。

## 长文渲染（M5）

`send(chatId, text)` 的签名不变，行为按转换后的长度分两种：

| 转换后长度 | 发送方式 |
|---|---|
| ≤ 3000 字符 | 与之前完全一致：单条 `chat.postMessage`，`text` + 可选 `thread_ts` |
| > 3000 字符 | Block Kit `section` 分块：**一次** `chat.postMessage` 发 `blocks`，`text` 仍带 fallback 纯文本摘要（≤3000），`thread_ts` 照常保留 |

分块规则：

- 每块 `section` ≤ **3000** 字符（平台硬限制）；优先在**空行（段落）**处切，其次在换行处切，最后才按码点硬切超长单行。
- **不切断代码围栏**：短围栏整体留在同一个 section；单个围栏本身就超过 3000 时，按块**重新开闭**围栏（每块都是完整 fenced block，内容顺序不变），不会出现悬空围栏。
- 单条消息最多 **50** 个 block；超过时拆成多条消息（每批 ≤50 block），每条各自带 `thread_ts` 与 fallback 摘要，并**逐条分类错误**。
- 错误分类保持三态：400/403/429 → `DeliveryRejected`（429 带 `retryAfterMs`），5xx / 网络 → 普通 `Error`（送达未知）。**blocks 被拒（含 `invalid_blocks` 400）不会静默降级重发纯文本**，直接按拒收交给引擎提示用户。
- 多条消息时如果**已经送达部分**后某条失败：不会报 `DeliveryRejected`（否则引擎自动重发整条会造成重复刷屏），而是按「送达未知」抛出并记一条「N/M 条已送达」日志，由用户/`/delivery retry` 决定是否重试。
- 日志只记长度 / block 数 / 消息数（如 `长文分块发送：length=5200 blocks=2 messages=1`），**不记正文**；token 继续脱敏。

> 按钮卡片（`sendChoices`）的分块逻辑独立、不受本改动影响；单条按钮卡片的 section 仍按 2900 字符切分。

## 按钮（`sendChoices`）

- Block Kit：正文 `section`（每段 ≤2900 字符）+ `actions`（每行最多 5 个按钮）。
- 按钮：`type: 'button'`、`value = token`、`action_id = token`、`text` 为 `plain_text`（≤75 字符）。
- 上限 **25** 个按钮；token 超过 2000 字节直接抛错让引擎降级为文字菜单。
- 返回可选的 `close(status)`：通过 `chat.update` 把原消息改成纯 `section`（移除按钮块），避免旧按钮被重复点击；失败只记日志（引擎当前忽略返回值）。
- 回调：`interactive` envelope → **先 ack** → 归一化 `actionToken`（`value`，缺省 `action_id`）、`text=''`、`addressed=true`、`messageId=interaction:<ts>`，线程根取自 `message.thread_ts` / `container.thread_ts`。

## 文件（`sendFile`）

两步上传（≤20MB）：

1. `files.getUploadURLExternal`（`filename` + `length`）→ `upload_url` + `file_id`。
2. `POST upload_url`：`multipart/form-data`，字段名 `file`，文件名已做 basename / 控制字符清理 / 200 字符截断；上传地址必须 `*.slack.com` + `https` + 禁止重定向。
3. `files.completeUploadExternal`：`files: [{ id, title }]` + `channel_id` +（可选）`thread_ts`。

失败分类同 `send`；本地大小超限 / 空内容 / 非法 chatId 不发任何请求。上传完成但 `complete` 处于「送达未知」时不会自动重发。

## 状态表情与诊断

| 方法 | 行为 |
|---|---|
| `addStatusReaction(msg, state)` | `reactions.add`；`success`/`ended` → `white_check_mark`、`error` → `x`、`waiting` → `thinking_face`、其它 → `eyes`；`cancelled` / 非消息锚点（`interaction:` 等）跳过；失败只记日志 |
| `probe(signal)` | 只读 `auth.test`（`bot` 身份）+ 本地 Socket 状态（`connection`）；**不发消息、不建新连接** |

诊断 `reason` 只用稳定原因码：

| `id` | 通过条件 | 失败原因码 |
|---|---|---|
| `credentials` | 创建时已校验两个 token 非空 | —（创建期直接抛错） |
| `bot` | `auth.test` 返回 `user_id` | `unauthorized` / `rejected` / `invalid-response`；网络类为 `unverified` + `network-error` / `timeout` / `aborted` |
| `connection` | 本地状态 running 且已收到 hello | `connect-failed` / `reconnecting` / `not-connected`；`bot` 失败时 `unverified` + `bot-unavailable` |

## 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `连接中` | 换 wss / 等 hello |
| `长连接已建立` | hello 之后 |
| `重连中` / `重连中：<摘要>` | 断线退避或 `disconnect` 帧后 |
| `错误：<摘要>` | 鉴权失败 / token 前缀错 / `link_disabled` |
| `已停止` | `stop()` 之后 |

## 安全

- `token` / `appToken` 只在适配器内存：不写盘（`cursorDir` 只存参与线程 key）、不进 status / 日志 / 错误 message / probe 结果。
- 所有对外文本先过 `redact()`：两个 token、常见 `xox*/xapp*` 形态、`Bearer ...`、以及所有 `wss://`（Socket Mode 带一次性 ticket）一律抹成 `***`；`Error.cause` 也先脱敏再挂。
- 日志只记静态原因码 / 数量 / 长度；**不记平台正文**（消息原文、回复正文、文件 URL 都不落日志）。
- 附件与上传地址都做域名白名单 + `https` + 禁止重定向校验，Bot Token 不会跟着事件里的任意 URL 走。
- 诊断只回静态原因码，不回平台 `error` 原文。

## 已知限制（M4）

- **只实现 Socket Mode 与核心事件**：slash commands、view_submission / shortcut 等交互不在 M4（envelope 类型直接忽略）。
- **无 typing / 流式编辑**：Slack 没有稳定的 typing 回执；`beginReply` 未实现，长回复按 engine 分片发送。
- **状态表情需要 `reactions:write`**：缺 scope 时表情失败只记日志，不影响正文。
- **附件 8 个上限但受引擎媒体上限约束**：图片最多 4 张、文件最多 4 个，超出忽略并提示；模型不支持图片时由引擎提示。
- **Markdown 表格不做竖排改写**：Slack 不渲染表格，表格会以原始 `|` 文本显示（Slack mrkdwn 转换只覆盖粗体/链接/删除线/标题/代码）。
- **线程跟进依赖参与记录**：`cursorDir` 未配置时只在进程内记忆，重启后需要重新 @ 一次；记录文件按 bot `user_id` 隔离，换 bot 会清空。
- **同一 App 多实例会互相踢下线**：Socket Mode 每个 App 只允许有限连接，请勿同一 App 多开。
- **未做真机验证**：本渠道由离线测试（假 fetch / 假 WebSocket）覆盖，实际 workspace 权限与事件订阅需按「接入步骤」配置。
- **registry 能力旗标**：`capabilities.connection` 仍写作 `socket-mode`（README/DESIGN 里），与实现一致；`choices/files/reactions` 均为已实现能力。

## 测试

```bash
node --test scripts/test-slack.mjs
```

**38 个用例**，全部用注入的假 `fetch` + 假 `WebSocket` 驱动，不触网、不读真实凭据：

- 纯函数：chatId 编解码、入站 mrkdwn 还原、Markdown → mrkdwn；
- 契约/工厂、start 成功路径（凭证头、wss、hello）、token 前缀错、`auth.test` 鉴权失败、网络失败保留重连；
- Socket Mode：事件先 ack 后处理、断线 1s→3s 退避升级、`disconnect` 帧主动重连、stop 幂等与重启；
- 入站：私聊直通、频道 @ 线程化、未 @ 忽略、`app_mention`/`message` 去重、线程跟进、子类型白名单、
- 附件：图片/文件下载与 basename、Bearer + 禁止重定向、超限/非 Slack 域名/下载失败回提示且不丢文字、只有坏附件只回提示；
- 按钮：`block_actions` ack 与 actionToken、`sendChoices` Block Kit payload（value=token）与收口移除按钮块、超 25 个按钮降级；
- 出站：`chat.postMessage` payload（thread_ts/mrkdwn/unfurl）、Markdown 转换、429/400/403/5xx/网络分类与 token 脱敏；
- 文件：两步上传 payload 与 multipart 字段、>20MB 本地拦截、上传地址域名校验、complete 失败分类；
- 状态表情映射与失败降级、probe 各分支、脱敏（token / wss / 平台正文不进日志）；
- M5 长文渲染：≤3000 仍单 text、>3000 走 section 分块（块数/每块 ≤3000/fallback/thread_ts）、
  3001 边界、代码围栏不切断、超长围栏按块重新开闭且内容完整、段落优先切分、>50 block 拆多条消息、
  400 `invalid_blocks` 与 429 分类且不降级重发、部分送达按送达未知处理、日志不含正文。
