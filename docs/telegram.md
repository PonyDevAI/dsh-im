# Telegram 渠道（M0）

> 适配器实现：[`lib/channels/telegram.js`](../lib/channels/telegram.js) · 离线测试：[`scripts/test-telegram.mjs`](../scripts/test-telegram.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

M0 的 Telegram 渠道只做一件事：让 DSH 通过一个 Bot **收消息、回消息**。不做媒体下载、不做按钮回调、不做文件发送。

## 能力范围

| 项 | M0 行为 |
|---|---|
| 连接 | 出站长轮询（`getUpdates`，`timeout=25`），无需公网 webhook |
| 启动校验 | `getMe` 拿 bot id / username → `getWebhookInfo`；已配 webhook 直接失败并提示先删除 |
| 入站 | `message.text` / `message.caption`；私聊、群组、超级群；论坛 topic 自动带 thread |
| 群聊判定 | 回复 bot 的消息，或 entities / caption_entities 里的 `@本bot` mention（大小写不敏感） |
| 媒体 | 只识别元数据（photo/document/voice/audio/video/animation → `ImMedia`），**不下载**，`data` 留空 |
| 出站 | 纯文本 `sendMessage`（不启用 `parse_mode`、关闭链接预览）；支持 `chatId:threadId` |
| 诊断 | `probe()` 只读校验 credentials / bot / webhook 三项 |
| 不支持 | 按钮回调、文件发送、typing、编辑消息、reaction、`edited_message` 更新 |

## 接入步骤

1. **建 bot**：找 [@BotFather](https://t.me/BotFather) `/newbot`，拿到 `<token>`（形如 `123456789:AA...`，只显示一次）。
2. **删除 webhook**：长轮询要求 webhook 为空，否则 `getUpdates` 返回 409。命令里的 token 建议走环境变量，避免进 shell history：
   ```bash
   export TG_TOKEN='<token>'
   curl -sS "https://api.telegram.org/bot${TG_TOKEN}/deleteWebhook?drop_pending_updates=false"
   ```
   同样可以 `getWebhookInfo` 确认 `"url": ""`。
3. **群聊可见性**：Bot 默认开启 Privacy Mode，群里只能收到 @它或回复它的消息。需要收全部消息就在 BotFather `/setprivacy` → Disable，然后把 bot 移出群再重新拉入（否则旧状态不刷新）。
4. **添加账号**：DSH Web → 设置 → **IM 助理** → 添加 **Telegram**，粘贴 `<token>`。凭据进凭据库，`accounts.json` 只存 `<field>Ref`。
5. **私聊准入**：按引擎规则，私聊默认仅「已批准」用户可驱动 agent（群里必须 @ 或回复）。

## 运行时行为

- **长轮询**：`getUpdates` 服务端 `timeout=25`，本地请求超时 35s（25s + 10s 网络余量）。请求失败固定 **3s** 退避重试，不热循环。
- **offset 游标**：`update_id + 1`，从 `$DSH_HOME/im/accounts/<accountId>/cursor.json` 恢复；文件 0600，`tmp + fsync + rename` 原子写，只存 `{ "offset": number }`。
- **处理顺序**：先交给 handler（handler 抛错按单条隔离、只记日志）→ 再推进 offset 并落盘。因此是 **at-least-once**：进程崩溃最多重复一条已处理消息，不会漏消息。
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
| `text` | `message.text` 或 `message.caption`；去掉正文里 `@本bot` 的 mention（只对合法 username 做替换） |
| `kind` | `private` → `dm`；`group`/`supergroup` → `group` |
| `addressed` | 私聊恒为 `true`；群聊 = 回复 bot 的消息 **或** mention `@本bot` |
| `messageId` | `String(message.message_id)`（按渠道契约；注意 Telegram 的 message_id 是 **per-chat** 的，见「已知限制」） |
| `media` | 仅识别类型/文件名，`data` 不填 |
| `context` | `{ updateId, chatType }` |

忽略项：`edited_message`、`callback_query`、其它 update 类型；`from.is_bot` 的消息；无正文且无媒体的系统消息（加群、置顶等）。**未 addressed 的群消息仍会交给 engine**，由 `engine/access.js` 的 `decideAccess` 统一忽略（不回复、不记录），适配器不替引擎做准入决策。

媒体映射（M0 只识别不下载）：

| Telegram 字段 | `kind` | `mediaType` / `name` |
|---|---|---|
| `photo`（多档尺寸取一条记录） | `image` | `image/jpeg` |
| `document`（`mime_type: image/*`） | `image` | 原 mime / 文件名 basename |
| `document`（其它类型） | `file` | 原 mime / 文件名 basename |
| `voice` / `audio` / `video` / `video_note` / `animation` | `file` | 尽量给 mime / 文件名 basename |

文件名只保留 basename（防 `../` 路径穿越），媒体字段结构异常时吞掉异常、保留文字正文。

## 发送与错误语义

`send(chatId, text)`：纯文本发送，**不启用** `parse_mode`（模型输出常带 Markdown/HTML 残片，解析失败会整条 400 丢消息）；`disable_web_page_preview: true`；`chatId` 形如 `-1001:7` 时自动带 `message_thread_id: 7`。

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| HTTP 400 / 403 | `DeliveryRejected` | 平台明确拒收（chat 不存在、被拉黑、无权限）；允许自动退避重试 / 补发 |
| HTTP 429 | `DeliveryRejected`，`retryAfterMs = retry_after × 1000` | 限流；按平台给的等待时间退避。响应未带 `retry_after` 时 `retryAfterMs = 0`，由引擎自己决定退避 |
| HTTP 5xx | 普通 `Error` | 平台可能已受理 → **送达未知**，绝不自动重发 |
| 网络错误 / 请求超时 | 普通 `Error` | **送达未知**，绝不自动重发 |
| 空正文 | 普通 `Error`（不发请求） | 调用方 bug |

> 已知副作用：内容超长（`message is too long`）也是 400 → 归为 `DeliveryRejected`，引擎会按拒收退避重试直到次数上限；引擎已按 `maxMessageLength = 4000` 分片，正常路径不会触发。

## 诊断（`probe(signal)`）

只读调用 `getMe` + `getWebhookInfo`：不建长轮询、不发消息、不消耗 update。`reason` 只回稳定原因码，不回平台正文。

| `id` | 通过条件 | 失败原因码 |
|---|---|---|
| `credentials` | 适配器内已有 token（创建时校验） | `missing-token` |
| `bot` | `getMe` 返回 `is_bot: true` 且有 `id` | `unauthorized` / `forbidden` / `not-found` / `rejected` / `invalid-response`；网络类为 `unverified` + `network-error` / `timeout` / `aborted` |
| `webhook` | `getWebhookInfo.url` 为空 | `webhook-configured`；bot 项失败时 `unverified` + `bot-unavailable` |

## 安全

- `token` 只在适配器内存里：不写盘（`cursor.json` 只有 offset）、不进 status、不进日志、不进错误 message。
- 所有对外文本先做脱敏：`bot<token>` → `bot***`，裸 token → `***`，并兜底匹配任意 `<digits>:<30+ 字符>` 形态；网络错误的 `cause.message` 也会先脱敏再挂到 `Error.cause`。
- 诊断只回静态原因码（不把 Telegram 的 `description`、用户内容带进设置页）。

## 已知限制（M0）

- 媒体只识别不下载，宿主拿不到图片/文件字节；`MAX_INPUT_IMAGES` 之类的限制由后续里程碑实现。
- 没有 inline keyboard / callback_query（`actionToken`、`sendChoices` 留到 P1），也没有 `sendFile`、typing、reaction。
- 不处理 `edited_message`（编辑后的消息不会重新入站）。
- 同一 token 只能有一个轮询实例，多实例会抢 update / 覆盖 `cursor.json`。
- `messageId` 按契约取 `message.message_id`，而 Telegram 的 `message_id` 只在单个聊天内唯一；引擎去重键目前是 `<accountId>:<messageId>`，不同聊天出现相同 `message_id` 时会被误判为重复（建议引擎改用 `<accountId>:<chatId>:<messageId>`，适配器已额外提供 `context.updateId` 可用）。
- 单条消息串行处理：handler 慢会延迟后续消息；轮询循环在 handler 返回后才继续下一轮 `getUpdates`。
- 群聊是否真的能被唤醒取决于 Bot 的 Privacy Mode（见接入步骤 3），适配器只能看到 Telegram 投递过来的消息。

## 测试

```bash
node --test scripts/test-telegram.mjs
```

14 个用例，全部用注入的假 `fetchImpl` 驱动，不触网、不读真实凭据：契约字段、start 幂等、stop 干净退出、webhook 冲突、私聊/群回复/@mention/topic/媒体归一化、`edited_message` 忽略、handler 隔离、offset 落盘与恢复、3s 退避、纯文本发送与 topic thread、429/400/403/5xx/网络错误的分类、token 脱敏、probe 只读与三项检查。
