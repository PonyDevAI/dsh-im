# 企业微信渠道（M3 · M4 文件出站）

> 适配器实现：[`lib/channels/wecom.js`](../lib/channels/wecom.js) · 离线测试：[`scripts/test-wecom.mjs`](../scripts/test-wecom.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js) · 可选依赖：`@wecom/aibot-node-sdk`

M3 新增企业微信智能机器人渠道：通过 SDK 的 WebSocket 长连接收消息（文字 / 图文混排 / 语音 / 图片 / 文件）、回文字 / markdown / 模板卡片按钮，并支持只读诊断；M4 补齐**出站文件**（`sendFile`）。企业微信**不需要公网 webhook**，但回复语义与 Telegram / 飞书不同（见「回调帧与主动推送」）。

## 能力范围

| 项 | M3 行为 |
|---|---|
| 连接 | `@wecom/aibot-node-sdk` 的 `WSClient` 长连接（`authenticated` / `disconnected` / `reconnecting` 事件），出站连接、无需公网入口 |
| 启动校验 | 构造 `WSClient({ botId, secret })` → `connect()`；20s 内未完成认证即启动失败，鉴权类错误直接判定失败（`maxAuthFailureAttempts: 1`，不在后台无限重试） |
| 入站 | `text` / `mixed`（取 text 子项拼接 + image 子项）/ `voice`（平台转写文本进 `text`）/ `image` / `file`；群聊只在 @ 机器人时推送 |
| 入站图片 | 下载（HTTPS + 禁止重定向）→ API AES key 解密 → `normalizeImageMedia`（PNG/JPEG/GIF/WebP）→ 每张 ≤10MB、单条 ≤4 张 |
| 入站文件 | 下载 + 解密 → `{ kind:'file', data, name }`（basename），≤20MB；企业微信不提供可信 MIME |
| 入站语音 | `voice.content` 转写文本进 `text`；没有转写时用 `media[{kind:'voice-text'}]` 占位，交给引擎提示而不是静默丢 |
| 出站 | 优先复用回调帧发流式回复（`replyStream`，内容按 markdown 渲染）；回调帧过期/超限时主动推送 `markdown` |
| 文件出站 | `sendFile(chatId, { name, data }, signal)`：临时文件（0600、finally 必删）→ SDK `uploadMedia` 拿 `media_id` → 优先 `replyMedia` 复用回调帧，帧缺失/过期/超限时降级主动推送 `{ msgtype:'file', file:{ media_id } }`；≤20MB |
| 按钮 | `sendChoices` → 文本 + 编号先送达，再发 `template_card`（`button_interaction`，按钮 `key` = 引擎 token）；最多 6 个按钮 |
| 回调 | `event.template_card_event` → `{ text:'', actionToken: event_key }`；卡片更新只在事件后 **5 秒**窗口内，超时/失败不重试 |
| 连接合并 | **`skipMerge = true`**：回复必须挂在回调帧上，不能等消息合并窗口 |
| 诊断 | `probe()`：凭据 + 本地连接状态 + 现有连接 `ping` 回执；不建新连接、不发消息 |
| 不支持 | typing、状态表情、流式中间帧、群内非 @ 消息 |

## 接入步骤

1. **创建智能机器人**：企业微信管理后台 → 应用管理 → 智能机器人 → 创建，拿到 **Bot ID** 与 **Secret**。
2. **接收消息模式选「长连接」**：本渠道只实现长连接（WebSocket），不配置回调 URL；选错模式会收不到消息。
3. **安装可选依赖**（核心零依赖，SDK 懒加载）：
   ```bash
   npm i @wecom/aibot-node-sdk
   ```
   缺依赖时 `start()` 抛「请安装可选依赖 @wecom/aibot-node-sdk」，不会影响其他渠道。
4. **添加账号**：DSH Web → 设置 → **IM** → 添加 **企业微信**，填 Bot ID / Secret。Secret 进凭据库，`accounts.json` 只存 `<field>Ref`。
5. **私聊准入**：按引擎规则，私聊默认仅「已批准」用户可驱动 agent。群聊由平台侧决定是否推送（只有 @ 机器人时），适配器拿到即视为 addressed。

> 平台元数据：`implemented` 已由集成侧置为 `true`，适配器已由 `registry.createChannel('wecom')` 接入。`capabilities.files` 现在入站 + 出站都成立；`capabilities.choices` 仍是 `false`（适配器已实现 `sendChoices`，实际能力与旗标不一致，建议集成侧改 `true`）。

## 回调帧与主动推送

企业微信的回复模型与 Telegram / 飞书不同：**每条用户消息都带一个回调帧（`headers.req_id`），回复必须复用该帧**；没有帧时只能走主动推送（`aibot_send_msg`）。适配器因此维护「每聊天待回复帧队列」：

- **TTL 120s**：超过 120s 的帧不再使用（`prune` 时丢弃），对应回复改主动推送。
- **单聊天最多 20 帧**：异常突发（例如用户连发 21 条）时清空该聊天的待回复帧并记一条日志，之后的回复一律主动推送——**宁可主动推送，也不把回复错配到更早的消息上**。
- **过期降级**：被动回复抛 `errcode 846605`（平台明确表示回调已过期）才安全改走主动推送；其它错误按「送达未知」处理，绝不自动重发。
- **主动推送失败**：按 400/403/429 分类抛错，由引擎决定是否退避/提示（`DeliveryRejected`）；网络/5xx/未知错误是「送达未知」，引擎不会自动重发。
- 因为回复依赖回调帧且顺序敏感，适配器上报 **`skipMerge = true`**，同时按会话串行处理入站帧（媒体下载不会打乱消息顺序）。

## 入站归一化

| `ImMessage` 字段 | 企业微信来源 |
|---|---|
| `chatId` | 群聊 `body.chatid`；单聊 `body.from.userid` |
| `userId` | `body.from.userid` |
| `username` | 平台不提供展示名，省略 |
| `text` | `text.content` / `voice.content`（转写）/ `mixed.msg_item` 中 text 子项按行拼接 |
| `kind` | `chattype`：`single` → `dm`，`group` → `group` |
| `addressed` | **恒为 `true`**：群聊只有 @ 机器人时平台才推送，单聊本身就是对机器人说话 |
| `messageId` | `String(body.msgid)`（重连重投的同一 msgid 会去重，保留最近 200 条） |
| `actionToken` | 仅卡片回调：`event.event_key`（即按钮 `key`，引擎 token 原样回传） |
| `media` | 见下；`context` = `{ msgtype, chattype }`（卡片事件额外带 `event` / `taskId`） |

媒体处理：

| 平台字段 | 处理 |
|---|---|
| `image`（单图） | 下载 + 解密 → `normalizeImageMedia` → `{kind:'image', data, mediaType}` |
| `mixed.msg_item[].image` | 同上，单条最多 4 张（多余忽略并提示） |
| `file` | 下载 + 解密 → `{kind:'file', data, name}`；`name` 取 basename（`filename` 或 `file_name`） |
| `voice` | 有 `voice.content` → 进 `text`；没有转写 → `{kind:'voice-text'}` 占位 |
| `video` / 其它 | 不支持：有文字只投递文字；没有内容则回一条固定提示（不静默丢） |

媒体失败（下载失败 / 超限 / 解密失败）**不会丢文字**：失败原因只记静态原因码（`media-download-failed`、`media-too-large`、`media-decrypt-failed` …），用户收到一条固定文案提示；若整条消息只有坏媒体，提示直接用当前回调帧回复，不占用后续待回复帧。

### 安全：媒体下载与解密

- 媒体 `url` 只接受 **HTTPS**；`redirect: 'error'` 不跟随重定向（URL 带一次性签名，不能转发到第三方）。
- 大小按 `content-length` + 流式累计双重校验（加密字节比明文多一个 PKCS#7 block，留 4KB 余量；解密后再按正式上限校验）。
- 解密统一走 `sdk.decryptFile(bytes, aeskey)`；`aeskey` 只用于本地解密，**不进日志 / 错误 / status**。
- 解密失败只回静态原因码，不把 SDK/平台错误正文带给用户或日志。

## 发送与错误语义

`send(chatId, text)`：有该聊天的待回复帧 → `replyStream(frame, streamId, text, true)`（被动回复，markdown 渲染）；否则 → `sendMessage(chatId, { msgtype:'markdown', markdown:{ content } })`（主动推送）。

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| 400 / 403 | `DeliveryRejected` | 平台明确拒收；允许引擎退避重试 / 补发 |
| 429 | `DeliveryRejected`，`retryAfterMs` 来自 `retry_after`（秒）或 `retryAfterMs` | 限流；按平台给的时间退避 |
| 回调帧过期（846605） | 不抛：改用主动推送 | 平台明确表示该帧不可用，主动推送不会重复 |
| 5xx / 网络错误 / 未知业务码 | 普通 `Error` | 送达未知，绝不自动重发 |
| 未连接 / 空正文 / 空 chatId | 普通 `Error`（不发请求） | 调用方 / 生命周期问题 |

> 说明：只有 400/403/429 被视为「平台明确拒收」。其它业务错误码（如参数类 errcode）按「送达未知」保守处理，宁可让用户看到失败提示，也不冒险重复发送。

## 文件出站（`sendFile`，M4）

`sendFile(chatId, { name, data }, signal)` 的流程：

1. **落临时文件**：`os.tmpdir()` 下 `mkdtemp('dsh-im-wc-out-')`（目录 0700）+ 目标文件 **0600**；`finally` 无条件 `rm -rf`。文件名只留 basename 并截断到 120 字符（空名回退 `file`）。
2. **上传**：读回落盘字节 → SDK `client.uploadMedia(bytes, { type:'file', filename })` → `{ media_id }`。
3. **发送（优先被动）**：取该聊天的可用回调帧——先看待回复帧，再看刚刚 `replyStream` 用过的帧（`replyMedia` 与 `replyStream` 共用同一个回调帧，同 TTL 120s）→ `client.replyMedia(frame, 'file', media_id)`。
4. **降级（主动）**：没有可用帧、SDK 无 `replyMedia`、或帧已过期（`errcode 846605`）时，改走现有主动推送路径：`sendMessage(chatId, { msgtype:'file', file:{ media_id } })`。

限制与语义：

- **≤20MB**：超限、空内容、`data` 不是字节数组、空 `chatId` 都在本地抛普通 `Error`（不上传、不发送、不留临时文件）。
- 上传与发送失败都按上一张表分类：400/403/429 → `DeliveryRejected`（429 带 `retry_after`）；5xx / 网络 / 未知业务码 → 普通 `Error`（送达未知，绝不自动重发）。
- 回调帧 120s TTL / 单聊天 20 帧上限沿用既有队列；超限后旧帧被清空，文件自然走主动推送。
- `signal` 会 abort 上传 / 回复调用与临时文件写入后的每一步；临时目录仍在 `finally` 删除。

## 按钮（`sendChoices`）

1. 先发「正文 + 编号选项」：`请选择操作\n\n1. 批准\n2. 拒绝`。文本走与 `send` 相同的被动/主动路径，这样卡片不可用时用户仍能回复序号。
2. 再主动推送 `template_card`：
   - `card_type: 'button_interaction'`，`task_id` 由 token 清洗生成（仅 `A-Za-z0-9_@-`，≤128 字节）。
   - `button_list[].key = token`（平台字段名是 `key`；按钮点击后原样回到 `event_key`，也就是引擎的 token / 回调 value）。
   - 按钮文案按 20 字符截断；按钮数 **≤6**，超过直接抛错让引擎降级为文字菜单（不会只发前 6 个造成选项丢失）。
   - token 超过 1024 字节（平台 key 上限）直接抛错。
3. 卡片被 400/403 明确拒收：只记日志并保留已送达的编号文本（不抛错，避免正文重复）；5xx/网络：抛「送达未知」。
4. 点击回调：`event.template_card_event` → 归一化 `actionToken = event_key`、`text = ''`；同时**尽力**在 5 秒窗口内 `updateTemplateCard` 把卡片改成「已收到选择，正在处理…」。窗口外 / 失败 / SDK 无该能力都只记一条降级日志，**不重试**，不阻塞业务处理。

## 诊断（`probe(signal)`）

| `id` | 通过条件 | 失败原因码 |
|---|---|---|
| `credentials` | 适配器创建时已校验 Bot ID / Secret 非空 | —（创建期直接抛错） |
| `connection` | 本地状态为运行中、client 存在且 `isConnected !== false` | `connect-failed`（error）/ `not-started` / `connecting` / `reconnecting`（SDK 正在重连，不再发 ping） |
| `heartbeat` | 现有连接 `reply(cmd:'ping')` 回执 `errcode=0` | `unauthorized`（40001/40014/60001）/ `rate-limited`（45009）/ `timeout` / `aborted` / `network-error` / `rejected` |

诊断**不建新连接、不发消息**（ping 复用 SDK 心跳通道），只回静态原因码，不回平台原文。

## 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `正在连接` / `正在认证` | `connect()` 后等待 `authenticated` |
| `长连接已建立` | 认证成功、事件循环运行中 |
| `长连接重连中` / `已断开` | SDK 报 `reconnecting` / `disconnected`（SDK 自动重连） |
| `长连接已建立（最近错误：<摘要>）` | 运行中发生过非致命异常 |
| `错误：<摘要>` | 启动失败（鉴权失败 / 握手超时 / 网络错误） |
| `已停止` | `stop()` 之后 |

## 安全

- `secret` 只在适配器内存：不写盘（本渠道没有 cursor 文件）、不进 status / 日志 / 错误 message / probe 结果。
- 所有对外文本先过 `redact()`：`secret`、`botId`、URL 查询参数里的 `aeskey/key/token/secret/signature`、以及 43 字符 Base64 AES key 形态一律抹成 `***`；`Error.cause` 也先脱敏再挂。
- SDK 自带 logger 被替换为静音实现：只记一行「SDK 请求或连接异常（敏感详情已隐藏）」，避免 axios/SDK 把含凭据的请求配置写进日志。
- 媒体 URL 不落日志；下载禁止重定向且只接受 HTTPS；AES key 只进解密调用。
- 诊断只回静态原因码，不回平台 `errmsg` / 用户内容。
- 出站文件：临时目录 0700 / 文件 0600，`finally` 必删；`media_id` 只出现在请求体里，不进日志 / 错误 / status；上传失败只回「企业微信 上传文件 …」摘要（经 `redact()`）。

## 已知限制（M3–M4）

- **registry 能力旗标与实际能力的偏差**：`capabilities.choices` 仍是 `false`（实际已实现按钮）；`capabilities.files` 已同时覆盖入站与出站。`registry.js` 不在本任务改动范围，需要集成侧按真实能力调整。
- **出站文件依赖 SDK 的 `uploadMedia` / `replyMedia`**：旧版 SDK 缺这两个方法时，缺 `uploadMedia` 直接报错（无法上传），缺 `replyMedia` 则降级为主动推送；主动推送的 `msgtype:'file'` 是否被目标会话接受取决于平台版本，失败会按 400/403 拒收或未知处理。
- **没有 typing / 状态表情**：企业微信没有对应的稳定回执接口；`addStatusReaction` 刻意不实现（引擎会按能力缺失跳过）。
- **回调帧只有 120s / 20 条**：超时或突发超限会改主动推送；`skipMerge` 也意味着短时间连发不会合并成一次任务。
- **卡片更新不重试**：5 秒窗口外更新必然失败，只记日志；卡片停在原状态。
- **语音依赖平台转写**：企业微信只在开启转写时给 `voice.content`；没有转写时只能回「不支持该媒体」提示。
- **群聊无法区分是否真的 @**：平台只推送 @ 机器人的消息，适配器也只能信任该语义。
- **可选依赖需自行安装**：仓库核心零依赖，`@wecom/aibot-node-sdk` 为 optional；未安装时渠道不可用（其它渠道不受影响）。
- **单实例**：同一 Bot 多实例长连接会互相踢下线（平台对同一机器人只允许一个长连接），请勿多开。

## 测试

```bash
node --test scripts/test-wecom.mjs
```

**34 个用例**，全部用注入的假 SDK + 假 `fetchImpl` 驱动，不触网、不读真实凭据：

- 契约与工厂（字段 / `skipMerge` / 缺凭据）、start/stop 幂等与重启、鉴权失败、stop 后不再处理入站；
- 入站归一化：text 私聊/群聊、mixed 图文（下载 + 解密 + `redirect:'error'` + AES key 不入日志）、图片超限/下载失败/解密失败仍保留文字、纯图片失败只回提示、>4 张图片、file 下载与 basename、>20MB 文件、voice 有/无转写、忽略坏帧、handler 隔离、msgid 去重；
- 卡片：归一化 `actionToken`、5 秒内更新卡片、更新失败不重试、群聊 kind、坏事件忽略；
- 出站：回调帧被动回复 / 无帧主动推送、846605 降级、TTL 过期降级、20 帧上限降级、429/400/403/5xx/网络分类；
- 按钮：文本+编号与 `template_card` payload（按钮 `key`=token、≤6、task_id）、卡片拒收降级、空按钮退化、回调帧路径；
- 文件出站（M4）：复用文本回复帧 / 待回复帧 `replyMedia`、无帧与帧过期（846605）与缺 `replyMedia` 三种降级、20MB/空内容/非字节本地拒绝、basename 与 120 字符截断、上传 400/403/429/5xx/网络分类、发送 403/500 分类、临时目录 0600 且结束后必删、缺 `uploadMedia` 明确报错、secret 不进错误与日志；
- 安全与诊断：secret/AES key 不进日志/错误/status、SDK logger 静音、probe 未启动/运行中 ping/401 类/限流/超时/取消、媒体失败日志只含静态原因码。
