# 飞书 / Lark 渠道（M1 · M2 文件 · M5 渲染）

> 适配器实现：[`lib/channels/feishu.js`](../lib/channels/feishu.js) · 离线测试：[`scripts/test-feishu.mjs`](../scripts/test-feishu.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

一个适配器同时服务**飞书**与 **Lark**：平台 id 固定 `feishu`，展示名由 `label` 决定；`config.domain = 'lark'` 时走 `https://open.larksuite.com`，默认走 `https://open.feishu.cn`。连接方式为**出站 WebSocket 长连接**，不需要公网 webhook、不做扫码建应用。

## 能力范围（M1 + M2 文件 + M5 渲染）

| 项 | 行为 |
|---|---|
| 连接 | `@larksuiteoapi/node-sdk` 的 `WSClient` 建立长连接（SDK 懒加载、可选依赖） |
| 启动校验 | 显式换一次 `tenant_access_token`（验 appId + appSecret）→ `GET /open-apis/bot/v3/info` 拿机器人 `open_id` / 名字并缓存 |
| 入站 | `im.message.receive_v1`：`text`、`post`（富文本递归取 text、标题作首行）、`image`（下载并校验）、`file` / `audio` / `media` / `video`（`messageResource.get(type:'file')` 下载，≤20 MB） |
| 群聊判定 | `message.mentions[].id.open_id === 机器人的 open_id` 才算 addressed；私聊恒为 true |
| 图片 | `im.messageResource.get(type:'image')` 下载 → `normalizeImageMedia()`（PNG/JPEG/GIF/WebP、≤10 MiB、单条最多 4 张） |
| 出站文本 | 短纯文本 `im.message.create`（`msg_type=text`，`receive_id_type=chat_id`）；长文 / 表格 / 代码自动改发 interactive markdown 卡片（见「渲染」） |
| 出站文件 | `sendFile`：`im.file.create` 上传（`file_type=stream`，≤30 MB）拿 `file_key` → `im.message.create`（`msg_type=file`） |
| 按钮 | `sendChoices` 发卡片（markdown 正文 + action 按钮，`value.token`）；卡片被明确拒收时降级纯文本 + 编号 |
| 回调 | `card.action.trigger` 归一化成 `ImMessage.actionToken`（chatId/userId/messageId/kind 还原） |
| 状态表情 | `addStatusReaction`：处理中 `OnIt` / 完成 `DONE` / 失败 `ERROR`，失败只记日志 |
| 诊断 | `probe()` 只读：`credentials` / `bot` / `long-connection` 三项，不建新连接、不发消息 |
| 未做 | typing、编辑消息、话题/线程路由、文件预览/流式下载（M3 起） |

## 开放平台接入步骤

1. **建应用**：飞书开放平台 → 开发者后台 → 创建「企业自建应用」，拿到 `App ID`（`cli_…`）与 `App Secret`。Lark 在 `open.larksuite.com` 走同样的流程。
2. **开启机器人能力**：应用能力 → 添加「机器人」。没有这一步 `bot/v3/info` 拿不到 `open_id`，适配器仍能启动但群聊 @ 不会响应（status 会提示）。
3. **申请权限（至少）**：
   - `im:message`（读取用户发给机器人的消息）
   - `im:message:send_as_bot`（以机器人身份发消息）
   - `im:resource`（上传 / 下载消息资源：入站图片与文件下载、出站文件上传都依赖它）
   - `im:message.reactions:write`（状态表情，可后补）
   - 发按钮卡片的回调需要在「事件与回调」里订阅 `card.action.trigger`；文件上传接口的平台上限是 30 MB，下载消息资源接口支持到 100 MB（本插件入站收紧到 20 MB）。
4. **订阅事件（关键）**：
   - 事件订阅方式选 **使用长连接接收事件**（不是「将事件发送至开发者服务器」，本插件不做公网 webhook）。
   - 添加事件 `im.message.receive_v1`（接收消息）。
   - 「回调」里添加 `card.action.trigger`（卡片按钮回调），否则按钮点击不会到达本机。
5. **发布 / 可用范围**：创建版本并发布，把应用可见范围设到需要的成员 / 群；机器人只有被加入群后才能收群消息。
6. **添加账号**：DSH Web → 设置 → **IM** → 添加飞书（或 Lark），填 `App ID` + `App Secret`。Secret 进凭据库，`accounts.json` 只存引用；适配器不落盘、不打印明文（日志 / 错误 / status / probe 全部脱敏）。
7. **私聊准入**：私聊默认只有「已批准」用户能驱动 agent；群里必须真的 @ 机器人。

## 运行时行为

- **长连接兜底**：`start()` 在 SDK `start()` 返回后检查 `getConnectionStatus()`，首次没连上就关闭客户端并抛错（避免「status 显示已连接、实际收不到消息」）。运行中断线由 SDK 自动重连；期间 `status()` 显示「长连接断开 / 重连中」，`canDeliverDeferred()` 只在 `running` 时为 true。
- **事件处理顺序**：同一 `chat_id` 的事件走串行队列，图片下载 / 慢 handler 不会打乱消息顺序；跨会话并发。事件 handler 不阻塞 SDK 的帧循环（否则一张大图会拖住所有人的消息）。
- **入站忽略项**：机器人 / 其它应用自己发的消息（`sender_type === 'app'` 或 `open_id` 等于本 bot）、未知 `message_type`、缺少 `chat_id` / `message_id`、`deleted` 消息。飞书的长连接事件本身不投递「已编辑」消息。
- **未 addressed 的群消息仍交给 engine**，由 `engine/access.js` 统一忽略（不回复、不记录）；适配器不替引擎做准入决策。
- **图片 / 文件失败不丢文字**：下载失败 / 格式不支持 / 超限 / 图片超过 4 张都会回一句提示，并把同一条消息里的文字（post 标题等）继续投递；只有媒体、没有文字的消息失败后不会投递空消息。
- **入站文件**：`file` / `audio` / `media` / `video` 统一走 `messageResource.get({ type:'file' })` 下载（≤20 MB，超限直接回提示不拉取）；`media` 的 `kind` 记为 `file`，`name` 取 `basename(file_name || file_key)`，没有 `file_key` 时只保留元数据。
- **无 cursor 文件**：长连接事件没有 offset 游标，不需要 `cursor.json`；去重由 engine 的 `seen`（`accountId:messageId`）负责。

### 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `正在连接` | `start()` 校验凭据 / 建长连接 |
| `长连接已建立` | 正常运行 |
| `长连接已建立（未取得机器人 open_id，群聊 @ 不响应）` | bot info 成功但缺 `open_id` |
| `长连接重连中` / `长连接断开：<摘要>` | 运行中断线、SDK 正在重连 |
| `错误：<摘要>` | 启动失败 / 长连接终态失败 |
| `已停止` | `stop()` 之后 |

## 入站归一化

| `ImMessage` 字段 | 飞书来源 |
|---|---|
| `chatId` | `message.chat_id`（群聊 = 群 id，私聊 = 会话 id） |
| `userId` | `sender.sender_id.open_id` |
| `text` | `text` → `content.text`；`post` → 标题 + 逐行递归 text（本 bot 的 @ 去掉，别人的 @ 换成 `@名字`） |
| `kind` | `chat_type === 'group'` → `group`，`p2p` → `dm` |
| `addressed` | 私聊恒 `true`；群聊 = `mentions[]` 里有本 bot 的 `open_id` |
| `messageId` | `message.message_id` |
| `media` | 图片：`{ kind:'image', data:Uint8Array, mediaType }`；文件 / 音频 / 视频：`{ kind:'file', data:Uint8Array, name }`（≤20 MB） |
| `context` | `{ chatType, messageType, eventId?, threadId? }` |

`post` 的图片也会按 `image_key` 下载（同样受 4 张 / 10 MiB 限制）。

## 发送与错误语义

`send(chatId, text)` 用 `im.message.create`：`params.receive_id_type = 'chat_id'`，`data = { receive_id, msg_type:'text', content:JSON.stringify({text}) }`。不启用卡片（纯文本最稳），避免 Markdown 解析失败整条丢消息。

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| HTTP 400 / 403、业务码非 0（非限流） | `DeliveryRejected` | 平台明确拒收；允许自动退避重试 / 补发 |
| HTTP 429 或限流码 `230020` / `11232` / `99991400` | `DeliveryRejected`，尽量带 `retryAfterMs`（HTTP `Retry-After`） | 限流；按平台给的等待时间退避，无头时 `retryAfterMs = 0` 由引擎决定 |
| HTTP 5xx | 普通 `Error` | 平台可能已受理 → **送达未知**，绝不自动重发 |
| 网络错误 / 超时 | 普通 `Error` | **送达未知**，绝不自动重发 |
| 空正文 / 空 chatId | 普通 `Error`（不发请求） | 调用方 bug |

`sendFile(chatId, { name, data }, signal?)`：先 `im.file.create({ data:{ file_type:'stream', file_name, file:Buffer } })` 上传拿 `file_key`，再发 `msg_type=file`（`content = JSON.stringify({ file_key })`）。文件名只保留 basename（防路径穿越），空文件 / 空 chatId / 超过 30 MB 在本地直接拒绝（不发请求）。错误分类与 `send` 相同：上传或发消息任一步的 400/403/429/业务码 → `DeliveryRejected`（可安全重试）；网络 / 5xx → 普通 `Error`（送达未知）。上传成功但响应缺 `file_key` 时按 `DeliveryRejected` 处理（文件消息肯定没发出去）。`signal` 取消只放弃等待，不取消底层 HTTP。

### 渲染：text 还是 interactive 卡片

`send(chatId, text)` 内部按内容自动选择渲染方式（签名不变）：

| 内容 | 发送方式 |
|---|---|
| 短纯文本（无表格、无代码围栏、≤800 字符） | `msg_type=text` 纯文本（稳定、省事） |
| 含 Markdown 表格（连续 ≥2 行 `|...|`）/ 代码围栏（```` ``` ````）/ 长度 >800 字符 | `msg_type=interactive` 卡片，1.0 结构：`config.wide_screen_mode` + `elements:[{ tag:'markdown', content }]`；不加标题/header |

卡片分段保护：

- **表格数量**：飞书一张卡片最多 5 个 table 元素，正文超过 5 个表格时按表格边界拆成多条卡片逐条发送（不会把表格切一半）。
- **单卡长度**：每张卡正文 ≤20000 字符（保守值），超出按行拆分；尽量不在代码围栏中间截断（围栏内到达上限会补闭合围栏、下一段重新开围栏）。

降级与错误分类（沿用现有 `mapSendError`）：

| 情况 | 行为 |
|---|---|
| 某段卡片被平台**明确拒收**（400/403/业务码，非限流） | 该段**改发纯文本**，不重发卡片；其余段继续发送 |
| 卡片**限流**（429 / 230020 / 11232 / 99991400） | 抛 `DeliveryRejected`（尽量带 `retryAfterMs`），交给引擎退避；不降级（降级重发只会继续被限流） |
| 卡片网络错误 / 5xx | 抛普通 `Error`（送达未知），绝不自动重发；不降级（卡片可能已送达） |

注意：多卡拆分时若中途限流，引擎按整条消息退避重试，可能出现「前面已发的卡片重复一次」；只有单条消息里超过 5 个表格 / 超 20000 字符才会触发，正常 4000 字符分片基本不会遇到。日志只记段长度与是否降级，不记正文。

`sendChoices(chatId, text, buttons)`：优先发 `msg_type=interactive` 卡片（`config.wide_screen_mode` + markdown 正文 + 每个按钮一个 `action` 元素，`value = { token, group }`）。按钮 label 截断到 60 字符。卡片被**明确拒收**时降级为纯文本（正文 + `1. label` 编号 + 「回复序号选择。」）；**限流**时不降级、直接抛 `DeliveryRejected`（再发纯文本只会继续被限流）；**网络错误**也不降级（卡片可能已送达）。按钮点击经 `card.action.trigger` 归一化成 `{ text:'', actionToken, chatId, userId, messageId, kind, addressed:true }`。

## 诊断（`probe(signal)`）

| `id` | 通过条件 | 失败 / 未验证原因码 |
|---|---|---|
| `credentials` | 显式换到 `tenant_access_token` 且 code = 0 | `unauthorized` / `forbidden` / `rejected` / `rate-limited` / `network-error` / `sdk-missing` / `aborted` |
| `bot` | `/open-apis/bot/v3/info` 返回 `bot.open_id` | `invalid-response` / `unauthorized` / `rejected` / `credentials-unavailable` |
| `long-connection` | `status` 为运行中且长连接在线（只读本地状态） | `not-started` / `stopped` / `reconnecting` / `connect-failed` |

`probe` 不建 WebSocket、不发消息，只回稳定原因码，不回平台正文。

## 安全

- `appSecret` 只在适配器内存里：不写盘、不进 status、不进日志、不进错误 message / cause、不进 probe 结果。
- SDK 自带 logger 被替换成静音实现（错误只记一行「敏感详情已隐藏」），防止 axios 把含 `app_secret` 的请求配置写进日志；HTTP client 关闭重定向跟随、固定 30s 超时。
- 文件名只保留 basename 并去掉控制字符（防路径穿越）；图片 MIME 一律按字节魔数推断，不信任 `Content-Type` / 文件名。

## 已知限制（M1 + M2 + M5）

- **未真机联调**：只做了离线单测（假 SDK），真实开放平台建应用 / 长连接 / 卡片回调 / 文件上传下载均未实测。
- 入站文件上限 20 MB、出站上传上限 30 MB（均为本地阈值；平台下载接口支持到 100 MB，如确需更大文件可再调）。
- 卡片按飞书卡片 1.0 结构发送（与 im-connect 实测一致）；`send()` 已做表格数量 / 长度拆分，但**未做**流式更新、`message.patch` 收尾、卡片 header/主题色。`sendChoices` 的卡片结构独立，不受渲染策略影响。
- 群聊判定只认 `mentions` 里的 `open_id`；回复机器人消息（reply）不算 addressed（飞书事件里没有稳定的 reply-to-bot 语义）。
- 长连接首次连接失败直接让 `start()` 失败（并关闭客户端），不做后台静默重试；运行中断线才交给 SDK 自动重连。
- `probe` 与 `start` 各自会显式换一次 `tenant_access_token`（SDK 内部还会缓存一份），多一次只读请求。
- 卡片回调的 `kind`（dm/group）优先取按钮 `value.group`，其次用入站消息缓存的 `chatId → kind`；两者都没有时按 `dm` 处理（重启后点旧卡片可能落到 dm）。
- 出站文件按 `file_type='stream'` 上传，不区分 pdf/doc 等类型（飞书按 stream 也能发）；不做图片压缩、不解析文件内容。
- 不做扫码建应用、不做多租户、不做公网 webhook。

## 测试

```bash
node --test scripts/test-feishu.mjs
```

全部用注入的假 SDK（`Client` / `EventDispatcher` / `WSClient` + 假流），**不触网、不读真实凭据**。覆盖：契约字段、start/stop 幂等与重启、send 渲染（短文本 text / 长文·表格·围栏卡片 / 6 表格拆卡 / 20000 字符拆卡 / 卡片拒收降级纯文本 / 限流仍 DeliveryRejected / 多卡中途降级）、、凭据 / bot info / 长连接失败、bot 缺 open_id 降级、text/post/image/file/audio/video 归一化、群 @ 三种情形、图片下载 / 格式 / 超限 / 数量上限 / 失败回提示、文件下载与 20 MB 超限 / 失败提示、send payload 与 400/429/5xx/网络错误分类、业务码限流、sendFile 两段调用与上传/发消息错误分类、appSecret 脱敏、按钮卡片结构与回调归一化、卡片降级与限流、状态表情、probe 只读、缺 SDK 错误。
