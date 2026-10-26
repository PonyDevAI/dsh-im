# 钉钉渠道（M3 + M4 出站文件）

> 适配器实现：[`lib/channels/dingtalk.js`](../lib/channels/dingtalk.js) · 离线测试：[`scripts/test-dingtalk.mjs`](../scripts/test-dingtalk.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

钉钉渠道走 **Stream 模式**（出站长连接，不需要公网 webhook）：用 `dingtalk-stream` 的 `DWClient` 连钉钉网关，注册机器人消息回调 `TOPIC_ROBOT` 与卡片回调 `TOPIC_CARD`。回复优先用入站事件里的 `sessionWebhook`，没有可用 webhook 时走主动发送 API 兜底。SDK 懒加载、可选依赖（约 68 KB，另依赖 `ws` / `axios`）。

## 能力范围（M3 + M4）

| 项 | 行为 |
|---|---|
| 连接 | `dingtalk-stream` 的 `DWClient({ clientId, clientSecret, autoReconnect: true })` → `registerCallbackListener(TOPIC_ROBOT / TOPIC_CARD)` → `connect()` |
| 启动校验 | 先只读换 `access_token`（验 Client ID / Secret，也预热缓存），再建 Stream；首次连接失败即 `start()` 失败 |
| 入站 | `text`、`richText`（逐行拼接文本 + 图片）、`picture`（下载并校验）、`file`（下载，kind=file） |
| 群聊 | 钉钉只把 @ 机器人的群消息推给机器人，因此收到即 `addressed=true`（私聊同理） |
| 图片 | `robot/messageFiles/download` 换临时 URL → 下载 → `normalizeImageMedia()`（PNG/JPEG/GIF/WebP、≤10 MB、单条最多 4 张） |
| 文件入站 | 同一接口下载，≤20 MB；`media=[{kind:'file', data, name}]`，文件名只留 basename |
| 文件出站 ✅ | `sendFile`：data → 临时文件（0600）→ `oapi.dingtalk.com/media/upload?type=file`（multipart）换 `media_id` → 主动发送 `msgKey=sampleFile`；≤20 MB |
| 回复 | 有 `sessionWebhook`：先发 markdown，被明确拒收降级纯文本；无 webhook：主动发送 API（私聊 `oToMessages/batchSend` / 群聊 `groupMessages/send`），同样 markdown → text 降级 |
| 按钮 | `sendChoices` 投放互动卡片（请求型按钮，`id=token`），点击经 `TOPIC_CARD` 归一化成 `actionToken` |
| 状态表情 | `addStatusReaction` 调 `robot/emotion/reply`（处理中/完成/失败），失败只记日志 |
| 诊断 | `probe()` 只读：`credentials`（换 access_token）/ `bot`（应用身份）/ `stream`（本地连接状态），不建连接、不发消息 |
| 不做 | AI Card 流式回复、typing、语音转写、独立文件上传进度 |

## 钉钉开放平台接入步骤

1. **建应用**：钉钉开放平台 → 开发者后台 → 创建「企业内部应用」，在「凭证与基础信息」拿 `Client ID`（AppKey）与 `Client Secret`（AppSecret）。
2. **开启机器人能力**：应用能力 → 添加「机器人」，配置机器人名称 / 头像并发布。`robotCode` 与 Client ID 同值，适配器用它发消息。
3. **申请权限（至少）**：
   - `机器人发送消息`（`Robot.Message.Write`）
   - `机器人接收消息` / 消息读取（Stream 订阅机器人消息回调）
   - `机器人下载消息文件`（图片 / 文件下载走 `robot/messageFiles/download`）
   - `机器人上传媒体文件`（出站文件走 `oapi.dingtalk.com/media/upload`，需要媒体上传权限；旧版 openapi 与新版 OpenAPI 权限包可能分开申请）
   - 状态表情（`robot/emotion/reply`）与互动卡片（`card/instances`、`card/instances/deliver`）按需开通；卡片回调还需要「互动卡片」权限与 Stream 回调。
4. **切换 Stream 模式**：应用 → 事件与回调 → 回调配置选 **Stream 模式**（不是 HTTP 推送）。本插件不做公网 webhook。
5. **发布 / 可见范围**：发布应用版本；把机器人可见范围设到需要的成员 / 群。私聊需要用户先给机器人发消息（主动发送 API 才拿得到目标），群里需要先把机器人拉进群。
6. **添加账号**：DSH Web → 设置 → **IM** → 添加钉钉，填 `Client ID` + `Client Secret`。Secret 进凭据库，`accounts.json` 只存引用；适配器不落盘、不打印明文。
7. **私聊准入**：私聊默认只有「已批准」用户能驱动 agent；群里必须真的 @ 机器人。

## 运行时行为

- **Stream 兜底**：`DWClient.connect()` 在 `autoReconnect` 下会吞掉首次连接失败并后台重试；适配器在 `await connect()` 后检查 `connected / registered`，没连上就 `disconnect()` 并让 `start()` 失败，避免「status 显示已连接、实际收不到消息」。运行中断线由 SDK 自动重连（status 显示「Stream 重连中」）。
- **回调 ACK**：收到机器人消息 / 卡片回调后立刻 `socketCallBackResponse(messageId, …)`，避免服务端 60s 后重推；业务处理在 ACK 之后异步进行。
- **事件顺序**：同一 `chatId` 的消息 / 卡片回调走串行队列，媒体下载 / 慢 handler 不会打乱顺序；跨会话并发。
- **会话目标**：每条入站消息把 `sessionWebhook`（带过期时间）和发送目标（私聊 userId / 群聊 openConversationId）记在适配器内存 Map（上限 1000，LRU 淘汰），按 `chatId` 索引。
- **图片 / 文件失败不丢文字**：下载失败 / 格式不支持 / 超限 / 图片超过 4 张都会回一句提示，并把同一条消息里的文字（richText 文本等）继续投递；媒体-only 失败不会投递空消息。
- **不支持的消息类型**（audio / video 等）记一行日志后忽略，不回复。

### 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `正在连接` | `start()` 换 token / 建 Stream |
| `Stream 已连接` | 正常运行 |
| `Stream 重连中` / `Stream 断开：<摘要>` | 运行中断线、SDK 正在重连 |
| `错误：<摘要>` | 启动失败 / 连接终态失败 |
| `已停止` | `stop()` 之后 |

## 入站归一化

| `ImMessage` 字段 | 钉钉来源 |
|---|---|
| `chatId` | 群聊 = `conversationId`；私聊 = `senderStaffId`（回退 `senderId`） |
| `userId` | `senderStaffId`（回退 `senderId`） |
| `text` | `text.content`；`richText` → 各 `type=text` 片段按行拼接；动作卡片回调为空串 |
| `kind` | `conversationType === '2'` → `group`，其余 → `dm` |
| `addressed` | 恒 `true`（平台只在 @ 机器人或私聊时推送机器人消息） |
| `messageId` | `msgId` / `msgid` / `msgIdEnc` |
| `media` | 图片：`{ kind:'image', data:Uint8Array, mediaType }`；文件：`{ kind:'file', data, name }` |
| `context` | `{ conversationId, messageType }`；卡片回调为 `{ conversationId }` |

> `sessionWebhook` **不进** `ImMessage.context`：它是带签名的临时 URL（含 token），只留在适配器内存里用于回复。

## 发送与错误语义

`send(chatId, text)` 两条路径：

1. **有可用 `sessionWebhook`**（未过期）：`POST <sessionWebhook>`，先 `{ msgtype:'markdown', markdown:{ title, text } }`；被平台明确拒收时降级 `{ msgtype:'text', text:{ content } }`。
2. **没有 webhook**：主动发送 API —— 私聊 `POST /v1.0/robot/oToMessages/batchSend`（`userIds:[userId]`），群聊 `POST /v1.0/robot/groupMessages/send`（`openConversationId`），header `x-acs-dingtalk-access-token`；`msgKey` 先 `sampleMarkdown`，被明确拒收降级 `sampleText`。

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| HTTP 400 / 403、webhook `errcode != 0`（非限流） | `DeliveryRejected` | 平台明确拒收；允许自动退避重试 / 补发 |
| HTTP 429 或限流码 `130101` / `410100` | `DeliveryRejected`，尽量带 `retryAfterMs`（HTTP `Retry-After`） | 限流；不降级（降级重发只会继续被限流） |
| HTTP 5xx | 普通 `Error` | 平台可能已受理 → **送达未知**，绝不自动重发 |
| 网络错误 / 超时 | 普通 `Error` | **送达未知**，绝不自动重发 |
| 空正文 / 空 chatId / 没有会话目标 | 普通 `Error`（不发请求） | 调用方 bug 或用户还没给机器人发过消息 |

`sendChoices(chatId, text, buttons)`：投放互动卡片（模板 `382e4302-551d-4880-bf29-a30acfab2e71.schema`，`outTrackId=dsh_<uuid>`，卡片的 `msgButtons[].id = token`、`request: true`），再用 `card/instances/deliver` 投到私聊（`dtv1.card//IM_ROBOT.<userId>`）或群（`dtv1.card//IM_GROUP.<conversationId>`）。卡片被**明确拒收**时降级为纯文本（正文 + `1. label` 编号 + 「回复序号选择。」）；**限流 / 网络失败**不降级（可能已投放，重复发会出现双份）。点按钮后 `TOPIC_CARD` 回调信封里的 `outTrackId` + `cardPrivateData` 令牌要匹配已登记卡片且未过期，命中后归一化成 `{ text:'', actionToken, chatId, userId, messageId:'card:<回调id>', kind, addressed:true }`；伪造 / 过期令牌只记日志、不派发。

`sendFile(chatId, { name, data }, signal?)`：先把 `data` 写成临时文件（`os.tmpdir()` 下 `dsh-dingtalk-upload-*` 目录里固定名 `upload.bin`，0600），用 `openAsBlob` 以流方式 `POST https://oapi.dingtalk.com/media/upload?access_token=<token>&type=file`（multipart 字段 `media`）换 `media_id`，再走主动发送 API 发 `msgKey=sampleFile`（`msgParam={ mediaId, fileName, fileType }`，私聊 `userIds` / 群聊 `openConversationId`）。无论成功失败，临时目录都在 `finally` 里删除。文件名只保留 basename 并截断到 120 字符，落盘文件名固定（用户文件名只用于上传/展示）。≤20 MB，超限 / 空文件 / 空 chatId / 没有会话目标都在本地直接拒绝（普通 `Error`，不发请求）。错误分类同 `send`：上传或发送任一步的 400/403/429/业务码 → `DeliveryRejected`（429 带 `retryAfterMs`）；5xx / 网络错误 → 普通 `Error`（送达未知）。`signal` 取消只放弃等待，不取消底层 HTTP。

> `sessionWebhook` 只支持 text / markdown / link / actionCard / feedCard，**没有文件能力**，所以出站文件固定走主动发送 API；会话目标仍来自该聊天的入站消息（私聊 userId / 群聊 openConversationId）。没有目标时返回明确错误，提示先在钉钉里给机器人发一条消息。

`addStatusReaction(msg, state)`：`POST /v1.0/robot/emotion/reply`，用 `context.conversationId` + `messageId` 给原消息加文字表情（`processing`→处理中、`success`→完成、`error`→失败），失败只记日志、不影响正文。

## 诊断（`probe(signal)`）

| `id` | 通过条件 | 失败 / 未验证原因码 |
|---|---|---|
| `credentials` | `POST /v1.0/oauth2/accessToken` 返回 `accessToken` | `unauthorized` / `forbidden` / `rejected` / `rate-limited` / `network-error` / `sdk-missing` / `aborted` |
| `bot` | Client ID 已配置且 token 可用（钉钉没有「机器人信息」只读接口，`robotCode = clientId`） | `credentials-unavailable` / `invalid-client-id` |
| `stream` | 运行中且 `DWClient.connected / registered` 为真（只读本地状态） | `not-started` / `stopped` / `reconnecting` / `connect-failed` |

`probe` 不建 Stream 连接、不发消息，只回稳定原因码。

## 安全

- `clientSecret` / `accessToken` / `sessionWebhook` 只在适配器内存里：不写盘、不进 status、不进日志、不进错误 message / cause、不进 `ImMessage.context`。
- access token 缓存带过期时间（`expireIn - 120s`），`stop()` 时清空；每次请求用 `x-acs-dingtalk-access-token` header，不把 token 拼进 URL。
- 日志 / 错误统一 `redact()`：抹掉 secret、内存里的 token、URL 里的 `access_token` / `ticket` / `signature` 等参数；媒体下载只记 host，不记带签名的完整 URL。
- 下载地址安全校验：只接受公网 HTTPS、禁止 userinfo / 非 443 端口 / IP 字面量 / 内网后缀；HTTP 重定向一律拒绝，避免把凭据带到别的域名。
- 文件名只保留 basename 并去掉控制字符（防路径穿越）；图片 MIME 按字节魔数推断，不信任文件名 / Content-Type。

## 已知限制（M3 + M4）

- **未真机联调**：只做了离线单测（假 `DWClient` + 假 fetch），真实钉钉 Stream / 卡片投放 / 图片下载均未实测。
- 出站文件 ≤20 MB（本地阈值；钉钉 `media/upload` 平台上限依应用权限与媒体类型而定），超限由 engine 转成用户提示。
- 出站文件固定走主动发送 API（`sessionWebhook` 无文件能力），因此需要已有会话目标；文件大小 / 上传进度不可见（没有流式进度回调）。
- 卡片按钮依赖钉钉「互动卡片」模板权限与 Stream 回调；按钮模板是官方请求型按钮模板，未做 AI Card / 流式卡片（`card/instances` 的 500ms 合帧、`card/streaming` 更新）。
- 主动发送兜底依赖「用户先给机器人发过消息」拿到 userId / openConversationId；没有目标时只能报错。
- 群聊 `addressed` 依赖平台只推送 @ 机器人的消息，适配器不再二次校验 `isInAtList`。
- audio / video / markdown 等消息类型暂不识别（记日志忽略）；`richText` 文本按行拼接，会丢失部分内联样式。
- 限流码仅覆盖自定义机器人常见的 `130101` / `410100`，OpenAPI 其它风控码会按 4xx `DeliveryRejected` 处理。
- 不做扫码建应用、不做多租户、不做公网 webhook。

## 测试

```bash
node --test scripts/test-dingtalk.mjs
```

全部用注入的假 `DWClient` + 假 fetch，**不触网、不读真实凭据**。覆盖：契约字段、start/stop 幂等与重启、连接失败 / 未真正连上 / token 失败、入站 text / richText / picture / file 归一化与 ACK、图片 / 文件下载与 10 MB / 20 MB / 4 张上限、坏图提示、webhook markdown→text 降级、无 webhook 主动发送与 sampleMarkdown→sampleText 降级、429/403/5xx/网络错误分类、互动卡片 payload 与回调归一化（伪造令牌忽略）、卡片拒收降级 / 限流不降级、状态表情、probe 只读、clientSecret / token / sessionWebhook 脱敏、sendFile 成功（上传 multipart + sampleFile payload、私聊/群聊路径）、20 MB / 空文件 / 无目标本地拒绝、上传/发送 400/403/429/5xx/网络错误分类与临时文件清理、signal 取消、缺 SDK 错误。
