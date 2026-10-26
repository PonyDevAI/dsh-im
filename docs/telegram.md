# Telegram 渠道（M1：图片入站 + 按钮回调 + 状态反馈）

> 适配器实现：[`lib/channels/telegram.js`](../lib/channels/telegram.js) · 离线测试：[`scripts/test-telegram.mjs`](../scripts/test-telegram.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

M1 的 Telegram 渠道支持：让 DSH 通过一个 Bot **收文字/图片、回文字/按钮、给状态反馈**。不做文件发送、不做流式编辑（`beginReply` 留到后续里程碑）。

## 能力范围

| 项 | M1 行为 |
|---|---|
| 连接 | 出站长轮询（`getUpdates`，`timeout=25`），无需公网 webhook |
| 启动校验 | `getMe` 拿 bot id / username → `getWebhookInfo`；已配 webhook 直接失败并提示先删除 |
| 入站 | `message.text` / `message.caption`；私聊、群组、超级群；论坛 topic 自动带 thread；`callback_query` 按钮回调 |
| 群聊判定 | 回复 bot 的消息，或 entities / caption_entities 里的 `@本bot` mention（大小写不敏感） |
| 图片入站 | `photo` 取像素面积最大一档；`mime_type: image/*` 的 `document`。`getFile` → 下载（禁止重定向、≤10MB、按魔数校验）→ `media[{ kind:'image', data, mediaType, name? }]` |
| 其它媒体 | 只识别元数据（voice/audio/video/animation/非图片 document → `ImMedia`），**不下载**，`data` 留空 |
| 出站 | 纯文本 `sendMessage`（不启用 `parse_mode`、关闭链接预览）；支持 `chatId:threadId` |
| 按钮 | `sendChoices` → `inline_keyboard`，`callback_data = token`，每行最多 2 个 |
| 状态反馈 | `sendAction('typing')` + `addStatusReaction`（👀 / 🤔 / 👍 / 👎 / 移除），`typingIntervalMs = 5000` |
| 诊断 | `probe()` 只读校验 credentials / bot / webhook 三项 |
| 不支持 | `sendFile`、流式编辑同一条消息、`edited_message`、自定义 reaction 选择 |

## 接入步骤

1. **建 bot**：找 [@BotFather](https://t.me/BotFather) `/newbot`，拿到 `<token>`（形如 `123456789:AA...`，只显示一次）。
2. **删除 webhook**：长轮询要求 webhook 为空，否则 `getUpdates` 返回 409。命令里的 token 建议走环境变量，避免进 shell history：
   ```bash
   export TG_TOKEN='<token>'
   curl -sS "https://api.telegram.org/bot${TG_TOKEN}/deleteWebhook?drop_pending_updates=false"
   ```
   同样可以 `getWebhookInfo` 确认 `"url": ""`。
3. **群聊可见性**：Bot 默认开启 Privacy Mode，群里只能收到 @它或回复它的消息。需要收全部消息就在 BotFather `/setprivacy` → Disable，然后把 bot 移出群再重新拉入（否则旧状态不刷新）。
4. **状态表情权限**：群里 `setMessageReaction` 需要 bot 有相应管理权限；没有权限时只是「状态不显示」，日志记一条，不影响回复。
5. **添加账号**：DSH Web → 设置 → **IM** → 添加 **Telegram**，粘贴 `<token>`。凭据进凭据库，`accounts.json` 只存 `<field>Ref`。
6. **私聊准入**：按引擎规则，私聊默认仅「已批准」用户可驱动 agent（群里必须 @ 或回复）。

## 运行时行为

- **长轮询**：`getUpdates` 服务端 `timeout=25`，本地请求超时 35s（25s + 10s 网络余量）。请求失败固定 **3s** 退避重试，不热循环。
- **拉取类型**：`allowed_updates: ['message', 'callback_query']`；`edited_message` 等其它类型不拉取（也就不会入站）。
- **offset 游标**：`update_id + 1`，从 `$DSH_HOME/im/accounts/<accountId>/cursor.json` 恢复；文件 0600，`tmp + fsync + rename` 原子写，只存 `{ "offset": number }`。
- **处理顺序**：先交给 handler（handler 抛错按单条隔离、只记日志）→ 再推进 offset 并落盘。因此是 **at-least-once**：进程崩溃最多重复一条已处理消息，不会漏消息。图片下载发生在 handler 之前，属于同一条消息的处理过程。
- **start 幂等**：重复 `start()` 不会重复校验身份、不会起第二个轮询（并发调用复用同一个启动 promise）。**同一 token 不要同时跑两个实例**，否则两个进程会互相抢 update 并覆盖游标。
- **stop 干净退出**：置停止标记 → abort 在途请求 → 等轮询任务结束 → 落盘最后 offset；`stop()` 之后不再发起任何请求。

### 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `正在连接` | `start()` 等待 getMe / getWebhookInfo |
| `已连接 @username` | 轮询运行中且无错误 |
| `轮询中` | 运行中但 bot 没有 username |
| `轮询异常：<摘要>` | 单轮请求失败、正在退避重试（`canDeliverDeferred()` 仍为 true） |
| `错误：<摘要>` | 启动失败（token 无效 / webhook 冲突 / 网络错误） |
| `已停止` | `stop()` 之后 |

## 入站归一化

| `ImMessage` 字段 | Telegram 来源 |
|---|---|
| `chatId` | `String(chat.id)`；论坛 topic 为 `${chat.id}:${message_thread_id}` |
| `userId` | `String(from.id)` |
| `username` | `from.username`，否则 `from.first_name` |
| `text` | `message.text` 或 `message.caption`；去掉正文里 `@本bot` 的 mention（只对合法 username 做替换）；按钮回调为 `''` |
| `kind` | `private` → `dm`；`group`/`supergroup` → `group` |
| `addressed` | 私聊恒为 `true`；群聊 = 回复 bot 的消息 **或** mention `@本bot`；按钮回调恒为 `true` |
| `messageId` | 消息：`String(message.message_id)`；按钮回调：`String(callback.message.message_id)` |
| `actionToken` | 仅按钮回调：`callback_query.data`（原样透传，不做解释） |
| `media` | 图片带 `data` + 魔数推断的 `mediaType`；其它媒体只有元数据 |
| `context` | `{ updateId, chatType }`；按钮回调额外带 `callbackQueryId`；图片下载失败额外带 `imageError: true` |

忽略项：`edited_message`、其它 update 类型；`from.is_bot` 的消息/点击；无正文且无媒体的系统消息（加群、置顶等）。**未 addressed 的群消息仍会交给 engine**，由 `engine/access.js` 的 `decideAccess` 统一忽略（不回复、不记录），适配器不替引擎做准入决策。

## 图片入站

要把图片交给宿主，适配器必须在入站时同步下载字节：

1. **选源**：`photo` 取宽高乘积最大的一档（Telegram 不保证数组顺序）；没有 photo 时取 `mime_type` 为 `image/*` 且有 `file_id` 的 `document`。
2. **`getFile`**：拿 `file_path` / `file_size`。`file_path` 由平台给出但仍严格校验（只允许 `A-Za-z0-9_/-` + 扩展名，禁止空段 / `.` / `..`）。
3. **下载**：`GET https://api.telegram.org/file/bot<token>/<file_path>`，`redirect: 'error'`——**绝不跟随重定向**，避免带 token 的 URL 被转到第三方；超时 30s。
4. **大小**：声明大小（`photo.file_size` / `document.file_size` / `getFile.file_size`）先卡一次；读取响应时再按 `content-length` 与累计字节二次卡 `MAX_IMAGE_BYTES`（10MB），没有 `content-length` 也不会超限。
5. **格式**：按字节魔数判断（`normalizeImageMedia` → PNG/JPEG/GIF/WebP），**不信任** `mime_type` / 文件名。
6. **失败回提示、不丢文字**：下载失败 / 超限 / 格式不符时，适配器给用户回一条固定文案（不含 URL、token），同一条消息的正文照常交给 engine；消息只有一张坏图、没有文字时只回提示、不投递给 engine。`context.imageError: true` 便于排查。
7. **不下载的场景**：群里没 @bot 的消息不下载、不回提示，只保留 M0 的元数据语义（`media[0].data` 为空），交给 engine 判准入——避免为无关消息消耗带宽和 API 配额。

失败原因码（内部）：`too-large` / `unsupported` / `download-failed`；日志只记脱敏摘要，错误对象不带下载 URL。`MAX_INPUT_IMAGES`（4 张）由 engine 的媒体准入负责，本适配器单条消息最多产出 1 张图。

## 按钮与回调

### 发送（`sendChoices(chatId, text, buttons)`）

- `buttons = [{ label, token }]`（契约 `ChoiceButton`）；`token` 原样写入 `callback_data`，适配器不解释语义（映射在 Host 的 `ChoiceStore`）。
- `callback_data` ≤ **64 字节**（UTF-8）。超长**直接抛错**而不是截断——截断后的 token 永远匹配不上，只会制造「点了没反应」。
- 按钮文字按 64 字节截断（中文按整字符，不会切出半个字）。
- 每行最多 **2** 个按钮（`inline_keyboard` 分组），支持 `chatId:threadId` → `message_thread_id`；返回 `Promise<void>`。
- 错误分类与 `send` 完全一致：400/403/429 → `DeliveryRejected`（可退避重试），5xx / 网络 → 「送达未知」不自动重发。参数校验失败（空 buttons、缺 label/token、token 超长、空正文）是本地调用方错误，不发请求。

### 接收（`callback_query`）

每个回调的处理顺序：

1. 先 `answerCallbackQuery({ callback_query_id })` 关掉用户按钮上的转圈；**失败只记日志**，继续处理。
2. 归一化成 `ImMessage`：`chatId` / `kind` 来自 `callback.message.chat`（含 `message_thread_id`），`userId` / `username` 来自 `callback.from`，`messageId = String(callback.message.message_id)`，`text = ''`，`actionToken = callback_query.data`，`addressed = true`。
3. 交给 handler（抛错按单条隔离，只记日志）。

忽略：`callback.data` 为空、缺 `callback.message`（无法锚定会话）、`from.is_bot` 的点击——仍会先回执，然后跳过。`skipMerge` 没有打开：合并窗口由引擎按普通消息处理，回调的消息体靠 `actionToken` 区分。

## 状态反馈

| 方法 | 行为 |
|---|---|
| `sendAction(chatId, 'typing')` | `sendChatAction`；支持 topic；失败只记日志、**不重试**；非 `typing` 动作直接忽略 |
| `addStatusReaction(msg, state)` | `setMessageReaction`；`queued`/`processing` → 👀，`waiting` → 🤔，`success` → 👍，`error` → 👎，`cancelled` → 移除 reaction（`reaction: []`） |
| `typingIntervalMs` | `5000`（Telegram 的 chat action 约 5s 自动消失，引擎据此心跳） |

`addStatusReaction` 的硬性要求：必须带 `message_id` + `chat_id`；`msg.messageId` 缺失（或不是数字锚点，如 `callback:<id>`）**直接跳过**；未知 state 跳过；接口失败只记日志，不抛错——状态反馈是锦上添花，不能影响 agent 主流程。返回值是实际使用的 emoji（`cancelled` 为 `undefined`）。

## 发送与错误语义

`send(chatId, text)`：纯文本发送，**不启用** `parse_mode`（模型输出常带 Markdown/HTML 残片，解析失败会整条 400 丢消息）；`disable_web_page_preview: true`；`chatId` 形如 `-1001:7` 时自动带 `message_thread_id: 7`。

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| HTTP 400 / 403 | `DeliveryRejected` | 平台明确拒收（chat 不存在、被拉黑、无权限）；允许自动退避重试 / 补发 |
| HTTP 429 | `DeliveryRejected`，`retryAfterMs = retry_after × 1000` | 限流；按平台给的等待时间退避。响应未带 `retry_after` 时 `retryAfterMs = 0`，由引擎自己决定退避 |
| HTTP 5xx | 普通 `Error` | 平台可能已受理 → **送达未知**，绝不自动重发 |
| 网络错误 / 请求超时 | 普通 `Error` | **送达未知**，绝不自动重发 |
| 空正文 / 按钮参数非法 | 普通 `Error`（不发请求） | 调用方 bug |

> 已知副作用：内容超长（`message is too long`）也是 400 → 归为 `DeliveryRejected`，引擎会按拒收退避重试直到次数上限；引擎已按 `maxMessageLength = 4000` 分片，正常路径不会触发。

## 诊断（`probe(signal)`）

只读调用 `getMe` + `getWebhookInfo`：不建长轮询、不发消息、不消耗 update。`reason` 只回稳定原因码，不回平台正文。

| `id` | 通过条件 | 失败原因码 |
|---|---|---|
| `credentials` | 适配器内已有 token（创建时校验） | `missing-token` |
| `bot` | `getMe` 返回 `is_bot: true` 且有 `id` | `unauthorized` / `forbidden` / `not-found` / `rejected` / `invalid-response`；网络类为 `unverified` + `network-error` / `timeout` / `aborted` |
| `webhook` | `getWebhookInfo.url` 为空 | `webhook-configured`；bot 项失败时 `unverified` + `bot-unavailable` |

## 安全

- `token` 只在适配器内存里：不写盘（`cursor.json` 只有 offset）、不进 status、不进日志、不进错误 message、不进 probe 结果。
- 所有对外文本先做脱敏：`bot<token>` → `bot***`，裸 token → `***`，并兜底匹配任意 `<digits>:<30+ 字符>` 形态；网络错误的 `cause.message` 也会先脱敏再挂到 `Error.cause`。
- **图片下载**：只允许由 `getFile` 返回的 `file_path` 拼下载 URL（不信任 update / 调用方给的任何 URL）；`redirect: 'error'` 禁止跟随重定向（防止 token 被转发）；下载失败的错误只带固定文案，日志里的 URL 也会被 `redact()`。
- 按钮回调只信任 `callback_query.data` 里的 token，`from` / `message` 只用来定位会话与操作者；语义映射和一次性校验在 Host（`engine/choices.js`）。
- 诊断只回静态原因码（不把 Telegram 的 `description`、用户内容带进设置页）。

## 已知限制（M1）

- **相册/多图**：Telegram 把相册拆成多条独立 update，适配器逐条处理 → 每条最多 1 张图；单条消息 4 张的 `MAX_INPUT_IMAGES` 由 engine 侧对 `media` 数组负责，适配器不会合并相册。
- **状态表情依赖群权限**：群里没有 reaction 管理权限时，`setMessageReaction` 会被平台拒绝（只记日志，回复不受影响）；`cancelled` 用「空 reaction 数组」清除，能否清除同样受权限限制。
- **图片失败提示可能多一条**：提示由适配器直接发出（引擎此时只收到文字）。若该消息随后被引擎的准入规则忽略（如未批准的私聊），用户会先看到一条图片失败提示——比丢图更容易理解，但属于已知的重复提示。
- **未 addressed 群图片不下载**：`media[0].data` 为空，只交给引擎判准入；如果将来引擎要在准入前预览图片，需要把下载时机后移。
- **没有 `sendFile` / 流式编辑**：文件回传、同一条消息反复编辑（`beginReply`）不在 M1。
- 不处理 `edited_message`（编辑后的消息不会重新入站）。
- 同一 token 只能有一个轮询实例，多实例会抢 update / 覆盖 `cursor.json`。
- `messageId` 按契约取 `message.message_id`，而 Telegram 的 `message_id` 只在单个聊天内唯一；引擎去重键目前是 `<accountId>:<messageId>`，不同聊天出现相同 `message_id` 时会被误判为重复（建议引擎改用 `<accountId>:<chatId>:<messageId>`，适配器已额外提供 `context.updateId` 可用）。
- 单条消息串行处理：handler 慢会延迟后续消息；轮询循环在 handler 返回后才继续下一轮 `getUpdates`。图片下载也在这条串行链路上（正常情况下数百毫秒）。
- 群聊是否真的能被唤醒取决于 Bot 的 Privacy Mode（见接入步骤 3），适配器只能看到 Telegram 投递过来的消息。

## 测试

```bash
node --test scripts/test-telegram.mjs
```

**29 个用例**，全部用注入的假 `fetchImpl` 驱动，不触网、不读真实凭据：

- 原有 14 个（M0）：契约字段、start 幂等、stop 干净退出、webhook 冲突、私聊/群回复/@mention/topic/媒体归一化、`edited_message` 忽略、handler 隔离、offset 落盘与恢复、3s 退避、纯文本发送与 topic thread、429/400/403/5xx/网络错误的分类、token 脱敏、probe 只读与三项检查。
- 新增 15 个（M1）：photo 最大档下载 + `redirect:'error'` + 魔数定类型、image document 流式下载 + 非图片 document 不下载、声明大小超限、`content-length` 超限、下载失败（不重试/文字不丢/token 不入日志）、魔数不符回提示、非法 `file_path`（穿越/无扩展名/空段）拒绝下载、群里未 @ 不下载、按钮回调私聊/群聊归一化 + 回执先于业务、回执失败与无效回调、`sendChoices` payload（行宽 ≤2 / token 原样 / topic / 参数校验 / 文字按字节截断）、`sendChoices` 错误分类、`sendAction` 不抛错、`addStatusReaction` 映射与跳过、M1 能力面。
