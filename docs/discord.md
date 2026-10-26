# Discord 渠道（M4）

> 适配器实现：[`lib/channels/discord.js`](../lib/channels/discord.js) · 离线测试：[`scripts/test-discord.mjs`](../scripts/test-discord.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

Discord 官方机器人（Bot Token + Gateway v10 WebSocket），零第三方依赖（Node 内置 `fetch` + `WebSocket`）。不需要公网 webhook。

## 能力范围

| 项 | M4 行为 |
|---|---|
| 连接 | `GET /gateway/bot` 拿 wss 地址 → WebSocket → op2 Identify → READY；断线用 session 续连 |
| 心跳 | 按 Hello 的 `heartbeat_interval` 发 op1（`d` = 最近序列号）；上一拍未收到 op11 就 `close(4000)` 重连 |
| 续连（resume） | READY 的 `session_id` / `resume_gateway_url` / 序号持久化到 `cursorDir/discord-gateway.json`（0600）；重连先 op6 Resume，失败再重新 Identify |
| 重连 | 1s / 3s / 5s / 10s / 30s 退避；READY 后重置计数；4004（Token 无效）、4013/4014（intents 未开）不重连，直接报错 |
| 入站 | `MESSAGE_CREATE`：私聊、频道里 @bot、**机器人自己创建的 thread** 内免 @；引用消息取文本前缀 |
| 附件 | 图片 ≤10MB、文件 ≤20MB；单条最多 8 个附件、最多 4 个有效媒体；有界下载成 `media` |
| 出站 | 纯文本 ≤2000 字符（引擎已分片）；`allowed_mentions: { parse: [] }` 防误 @ |
| 按钮 | `components` 行式按钮（每行 ≤5、总计 ≤25，`custom_id`=引擎 token）；点击回调先 ACK 再归一化 |
| 文件 | multipart `/channels/{id}/messages`（`payload_json` + `files[0]`），≤20MB |
| 状态 | typing（`typingIntervalMs: 8000`）+ 消息表情回执（👍/👎/🤔/👀） |
| 诊断 | `probe()` 只读校验 `GET /users/@me` + `GET /gateway/bot` |
| 不支持 | 流式编辑（不实现）、斜杠命令注册、自动建 thread、reaction 移除 |

## 接入步骤

1. 打开 [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**。
2. 左侧 **Bot** → **Reset Token** 拿 Bot Token（只显示一次，立即保存）。
3. 同一页 **Privileged Gateway Intents** 里开启 **MESSAGE CONTENT INTENT**（不开收不到正文；群/频道消息只会有空 content）。
4. **OAuth2 → URL Generator**：勾选 `bot` scope，机器人权限至少包含 View Channels、Send Messages、Send Messages in Threads、Read Message History、Attach Files、Add Reactions，生成邀请链接把机器人拉进服务器。
5. DSH Web → 设置 → **IM** → 添加 **Discord**，粘贴 Bot Token。凭据进凭据库，`accounts.json` 只存字段引用。
6. 保存后 Host 会校验 token、连网关；账号行显示连接状态，诊断按钮给出 `bot` / `gateway` 两项结论。

> 私聊：需要在与机器人的 DM 里直接发消息（Discord 客户端「消息」入口）。私聊准入仍由 engine 按白名单处理。

## 运行时行为

- **Gateway 帧**：op10 Hello → 起心跳 + op2 Identify（`token`、`intents = GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT | DIRECT_MESSAGES`、`properties`）→ op0 READY（记录 `session_id` / `resume_gateway_url` / 序号）。op11 是心跳 ACK；op7（服务端要求重连）与 op9（会话失效）都会关闭旧连接走统一重连。
- **心跳超时**：每拍 op1 前检查上一拍是否 ACK；未 ACK 直接 `close(4000)`，由退避逻辑重连。心跳间隔取 Hello 的值（官方约 41250ms），低于 10ms 视为异常帧并断开（防止恶意/损坏帧造成忙循环）。
- **续连**：断线后优先用持久化的 session + 序号 Resume；`RESUMED` 视为就绪。Resume 失败（会话过期）就清游标重新 Identify，不把失效 session 反复重试。
- **游标落盘**：`cursorDir/discord-gateway.json`，内容 `{ version, sessionId, resumeUrl, sequence }`，原子写 0600；READY / 关闭 / stop 强制落盘，序号变化按 2s 节流。
- **stop**：幂等；置停止标记 → abort 在途请求 → 清心跳/重连定时器 → `close(1000)` → 落盘游标。`stop()` 之后不会再发起请求。

### 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `连接中` | 校验 token / 取网关 / WebSocket 握手 / Identify |
| `已连接` | READY 或 RESUMED |
| `重连中：<摘要>` | 连接失败或断开，正在退避重连 |
| `已断开：<摘要>` | 刚断开、重连定时器已排上（瞬时状态） |
| `错误：<摘要>` | 启动失败（token 无效 / intents 未开 / 网关地址非法） |
| `已停止` | `stop()` 之后 |

## 入站归一化

| `ImMessage` 字段 | Discord 来源 |
|---|---|
| `chatId` | `channel_id`；thread 里就是 thread channel id |
| `userId` | `author.id` |
| `username` | `member.nick` → `author.global_name` → `author.username` |
| `text` | `content` 去掉 `<@botId>` / `<@!botId>` mention；引用消息以 `[引用 作者: 内容]` 作前缀；只有附件时尝试用附件 `description` 当 caption |
| `kind` | 无 `guild_id` → `dm`；否则 `group` |
| `addressed` | 私聊恒 `true`；频道消息仅当 `mentions` 含 bot，或属于「机器人自己创建 / 已参与」的 thread 时为 `true` |
| `messageId` | `String(message.id)`；按钮回调为 `interaction:<id>` |
| `media` | 附件有界下载后 `{ kind:'image'|'file', data, name, mediaType }` |
| `context` | `{ messageType: 'c2c' | 'guild' }` |

忽略项：`author.bot === true`（含机器人自己）、`type === 21`（THREAD_STARTER_MESSAGE 系统消息）、无 `id`/`channel_id`/`author` 的消息。未 addressed 的频道消息仍交给 engine（`addressed:false` 由 access 层忽略），且**不下载附件**。

thread 判定：Gateway 缓存（`GUILD_CREATE` 的 channels/threads、`THREAD_CREATE`/`THREAD_UPDATE`/`THREAD_LIST_SYNC`）里 `type ∈ {10,11,12}` 且 `owner_id === botId`，或该频道在「已参与」集合里（机器人发过消息/收到过自己的消息）。缓存缺失时只读 `GET /channels/{id}` 查一次；查询失败按未 addressed 处理并缓存占位，避免每条消息都打 API。

附件约束（失败只丢该附件，不丢文字正文）：

- 只从 `cdn.discordapp.com` / `media.discordapp.net` 下载（https、禁止重定向、禁止 URL 内凭据/异常端口）；
- 图片 ≤10MB 且必须能通过魔数嗅探（PNG/JPEG/GIF/WebP），否则跳过；
- 文件 ≤20MB，累计 ≤20MB；
- 整条消息只有附件且全部失败时，回一条纯文本提示让用户重发。

## 出站

**文本**：`POST /channels/{id}/messages`，`{ content, allowed_mentions: { parse: [] } }`。引擎按 `maxMessageLength = 2000` 分片；适配器再做一次码点裁剪兜底。

**按钮**：`sendChoices(chatId, text, buttons)` → `components`：

```json
[{ "type": 1, "components": [{ "type": 2, "style": 1, "label": "按钮", "custom_id": "<token>" }] }]
```

每行最多 5 个、总计最多 25 个；`custom_id` 超过 100 字符直接本地报错（截断会永远匹配不上引擎 token）。按钮点击（`INTERACTION_CREATE`，type 3）先回 `{ "type": 6 }`（DEFERRED_UPDATE_MESSAGE，2.5s 超时、不带 Bot token），再归一化成 `actionToken = custom_id`、`text = ''`、`messageId = interaction:<id>` 的入站消息。

**文件**：multipart，`payload_json` 带 `attachments:[{id:0,filename}]`，`files[0]` 是文件字节；≤20MB，超限本地拒绝。

**typing / 表情**：`POST /channels/{id}/typing`；`PUT /channels/{id}/messages/{msgId}/reactions/{emoji}/@me`。两者失败都只记日志，不影响正文投递；`interaction:` 伪消息跳过表情。

### 错误语义

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| HTTP 400 / 403 / 其它 4xx | `DeliveryRejected` | 平台明确拒收；允许自动退避重试 / 补发 |
| HTTP 429 | 先按 `retry_after` 重试一次；仍 429 抛 `DeliveryRejected`（带 `retryAfterMs`） | 限流 |
| HTTP 5xx | 普通 `Error` | 平台可能已受理 → **送达未知**，绝不自动重发 |
| 网络错误 / 超时 | 普通 `Error` | **送达未知**，绝不自动重发 |
| 空正文 / 非法 channelId / 超大文件 | 普通 `Error`（不发请求） | 调用方或本地前置条件问题 |

## 诊断（`probe(signal)`）

只读：`GET /users/@me` + `GET /gateway/bot`，**不建 WebSocket、不发消息**。`reason` 只用稳定原因码，不回平台正文，也不回 Gateway URL。

| `id` | 通过条件 | 失败原因码 |
|---|---|---|
| `bot` | `/users/@me` 返回 `bot: true` 且有 `id` | `unauthorized` / `forbidden` / `not-found` / `rate-limited` / `rejected` / `invalid-response`；网络类为 `unverified` + `network-error` / `timeout` / `aborted` |
| `gateway` | `/gateway/bot` 返回合法 `wss://*.discord.gg` | `invalid-response` / `rejected` / `unauthorized`；bot 失败时为 `unverified` + `bot-unavailable` |

## 安全

- Bot Token 只在内存：不写盘（游标文件只有 session/序号）、不进 status、不进日志、不进错误 message。
- 所有对外文本先脱敏：Token 原值 → `***`，`Bot <token>` → `Bot ***`，任何 `ws://`/`wss://` 地址（含 `resume_gateway_url`）→ `wss://***`，`authorization: Bot ...` 形态兜底打码。
- `Error.cause` 挂载前也会脱敏；入站附件 URL（CDN 签名链接）从不写日志，只记失败原因；附件只从固定 CDN 主机下载。
- interaction ACK 请求**不带** Bot 认证头（Discord 只认 URL 里的 interaction token）。
- 请求一律 `redirect: 'error'`（特殊接口除外），避免凭据跟随重定向。

## 已知限制（M4）

- 必须在 Developer Portal 开启 **MESSAGE CONTENT INTENT**，否则频道/私聊正文收不到（只能看到空 content）。
- 不自动创建 thread：只有「机器人自己创建或已参与」的 thread 内免 @；普通频道必须 @ 机器人。
- 未注册斜杠命令；Discord 客户端里 `/` 开头的内容发不出去（引擎命令需要在消息里以文本触发，如 `/new`；被 Discord 拦截时可让用户改用其它前缀或私聊）。
- 不实现流式编辑（消息逐段发送）、reaction 移除、自动建 thread。
- 附件只接受 Discord 官方 CDN 主机；平台换域名需要同步 `ASSET_HOSTS`。
- 同一 Bot Token 多实例同时连网关会互相抢事件/重复响应，不建议。
- 未做真机联调：适配器与测试均为离线假网关（帧格式按 Gateway v10 语义模拟）。

## 测试

```bash
node --test scripts/test-discord.mjs
```

15 个用例，全部注入假 `fetch` / 假 `WebSocket`，不触网、不读真实凭据：契约字段、身份 → gateway → identify → 心跳、start 幂等与 stop 清理、心跳 ACK / 超时断开、op7 与异常断线重连、resume（游标读取 + op6 + RESUMED）、MESSAGE_CREATE 私聊/频道 @/thread/引用/附件/超限/忽略项、send 载荷与 2000 裁剪、429 重试一次与 400/403/5xx/网络错误分类、sendChoices components、interaction ACK(type 6) 与动作令牌归一化、sendFile multipart、typing/表情失败不抛、probe 只读、token 与 wss 全程脱敏。
