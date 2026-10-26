# 飞书 / Lark 渠道（M1）

> 适配器实现：[`lib/channels/feishu.js`](../lib/channels/feishu.js) · 离线测试：[`scripts/test-feishu.mjs`](../scripts/test-feishu.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

一个适配器同时服务**飞书**与 **Lark**：平台 id 固定 `feishu`，展示名由 `label` 决定；`config.domain = 'lark'` 时走 `https://open.larksuite.com`，默认走 `https://open.feishu.cn`。连接方式为**出站 WebSocket 长连接**，不需要公网 webhook、不做扫码建应用。

## 能力范围（M1）

| 项 | 行为 |
|---|---|
| 连接 | `@larksuiteoapi/node-sdk` 的 `WSClient` 建立长连接（SDK 懒加载、可选依赖） |
| 启动校验 | 显式换一次 `tenant_access_token`（验 appId + appSecret）→ `GET /open-apis/bot/v3/info` 拿机器人 `open_id` / 名字并缓存 |
| 入站 | `im.message.receive_v1`：`text`、`post`（富文本递归取 text、标题作首行）、`image`（下载并校验）、`file`（只识别不下载） |
| 群聊判定 | `message.mentions[].id.open_id === 机器人的 open_id` 才算 addressed；私聊恒为 true |
| 图片 | `im.messageResource.get` 下载 → `normalizeImageMedia()`（PNG/JPEG/GIF/WebP、≤10 MiB、单条最多 4 张） |
| 出站 | 纯文本 `im.message.create`（`msg_type=text`，`receive_id_type=chat_id`，上限 4000 由引擎分片） |
| 按钮 | `sendChoices` 发卡片（markdown 正文 + action 按钮，`value.token`）；卡片被明确拒收时降级纯文本 + 编号 |
| 回调 | `card.action.trigger` 归一化成 `ImMessage.actionToken`（chatId/userId/messageId/kind 还原） |
| 状态表情 | `addStatusReaction`：处理中 `OnIt` / 完成 `DONE` / 失败 `ERROR`，失败只记日志 |
| 诊断 | `probe()` 只读：`credentials` / `bot` / `long-connection` 三项，不建新连接、不发消息 |
| 未做 | 文件入站下载、文件出站、typing、编辑消息、话题/线程路由（M2 起） |

## 开放平台接入步骤

1. **建应用**：飞书开放平台 → 开发者后台 → 创建「企业自建应用」，拿到 `App ID`（`cli_…`）与 `App Secret`。Lark 在 `open.larksuite.com` 走同样的流程。
2. **开启机器人能力**：应用能力 → 添加「机器人」。没有这一步 `bot/v3/info` 拿不到 `open_id`，适配器仍能启动但群聊 @ 不会响应（status 会提示）。
3. **申请权限（至少）**：
   - `im:message`（读取用户发给机器人的消息）
   - `im:message:send_as_bot`（以机器人身份发消息）
   - `im:message.reactions:write`（状态表情，可后补）
   - 下载消息资源复用 `im:message` / `im:resource` 相关权限；发按钮卡片的回调需要在「事件与回调」里订阅 `card.action.trigger`。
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
- **图片失败不丢文字**：下载失败 / 格式不支持 / 超限 / 超过 4 张都会回一句提示，并把同一条消息里的文字（post 标题等）继续投递；图片-only 失败不会投递空消息。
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
| `media` | 图片：`{ kind:'image', data:Uint8Array, mediaType }`；文件：`{ kind:'file', name }`（不下载） |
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

## 已知限制（M1）

- **未真机联调**：只做了离线单测（假 SDK），真实开放平台建应用 / 长连接 / 卡片回调尚未实测。
- 文件消息只识别元数据（`kind=file`，无 `data`），M2 再下载；文件出站未实现。
- 卡片按飞书卡片 1.0 结构发送（与 im-connect 实测一致）；未做表格数量拆分（`FEISHU_CARD_MAX_TABLES`）、流式更新、`message.patch` 收尾。
- 群聊判定只认 `mentions` 里的 `open_id`；回复机器人消息（reply）不算 addressed（飞书事件里没有稳定的 reply-to-bot 语义）。
- 长连接首次连接失败直接让 `start()` 失败（并关闭客户端），不做后台静默重试；运行中断线才交给 SDK 自动重连。
- `probe` 与 `start` 各自会显式换一次 `tenant_access_token`（SDK 内部还会缓存一份），多一次只读请求。
- 卡片回调的 `kind`（dm/group）优先取按钮 `value.group`，其次用入站消息缓存的 `chatId → kind`；两者都没有时按 `dm` 处理（重启后点旧卡片可能落到 dm）。
- 不做扫码建应用、不做多租户、不做公网 webhook。

## 测试

```bash
node --test scripts/test-feishu.mjs
```

全部用注入的假 SDK（`Client` / `EventDispatcher` / `WSClient` + 假流），**不触网、不读真实凭据**。覆盖：契约字段、start/stop 幂等与重启、凭据 / bot info / 长连接失败、bot 缺 open_id 降级、text/post/image/file 归一化、群 @ 三种情形、图片下载 / 格式 / 超限 / 数量上限 / 失败回提示、send payload 与 400/429/5xx/网络错误分类、业务码限流、appSecret 脱敏、按钮卡片结构与回调归一化、卡片降级与限流、状态表情、probe 只读、缺 SDK 错误。
