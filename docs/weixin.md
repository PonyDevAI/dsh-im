# 微信 iLink 渠道（M3–M4 · 官方协议 / 零依赖 / 仅私聊）

> 适配器实现：[`lib/channels/weixin.js`](../lib/channels/weixin.js) · 离线测试：[`scripts/test-weixin.mjs`](../scripts/test-weixin.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

微信渠道走腾讯官方 **iLink Bot 协议**（`ilinkai.weixin.qq.com`），与官方插件 `@tencent-weixin/openclaw-weixin` 同协议：扫码登录拿到 `botToken` 之后，**出站 HTTP 长轮询**收消息、`sendmessage` 回复；媒体走 CDN，AES-128-ECB 加解密。M4 补齐**出站文件**（`sendFile`）。**不做逆向个人号协议、不需要公网 webhook、不做多租户。**

运行时零依赖：只用 Node 内置 `fetch` + `node:crypto`（AES-128-ECB）+ `node:net`（CDN 地址安全校验）。

## 能力范围

| 项 | 行为 |
|---|---|
| 连接 | 出站 HTTP 长轮询 `POST /ilink/bot/getupdates`（服务端挂起 65s，本地超时 70s），无需公网入口 |
| 启动校验 | `botToken` 非空（创建期 + 启动期各一次）→ 网关地址必须 `https` 且属于 `*.weixin.qq.com` → 配了 `allowedUserId` 时先只读 `getconfig` 握手，登录态失效直接失败 |
| 入站 | `item_list` 类型 1 文本 / 2 图片 / 3 语音 / 4 文件 / 5 视频；语音有服务端转写时直接用文本 |
| 会话语义 | iLink 只有单聊：入站恒为 `{ kind:'dm', addressed:true }`，`chatId = userId = from_user_id`；没有群聊 @ 规则 |
| 图片入站 | CDN 下载 → AES-128-ECB 解密 → `normalizeImageMedia()`（PNG/JPEG/GIF/WebP 魔数校验、≤10 MB、单条最多 4 张）→ `media[{ kind:'image', data, mediaType }]` |
| 文件入站 | `file_item` → 解密 → `media[{ kind:'file', data, name, mediaType }]`，≤20 MB；语音（无转写）/ 视频也归为 `kind:'file'`（`voice.silk` / `video.mp4`） |
| 出站文本 | 纯文本 `POST /ilink/bot/sendmessage`，带该用户最近一条消息的 `context_token`；上限 4000 字符（对齐微信官方标准，1.0.57 上游同步）由引擎分片 |
| 文件出站 | `sendFile(chatId, { name, data }, signal)`：临时文件（0600、finally 必删）→ `getuploadurl` → CDN AES-128-ECB 上传 → `sendmessage` 媒体 item；≤20MB，按扩展名路由 image / video / file |
| 状态反馈 | `sendAction('typing')`：`getconfig` 取 `typing_ticket`（**缓存 5 分钟**）→ `sendtyping`；`typingIntervalMs = 5000` |
| 诊断 | `probe()` 只读：`credentials` / `config`（网关地址）/ `login`（`ticket-invalid` 等稳定原因码）三项，不建轮询、不发消息 |
| 明确不做 | 按钮 / 卡片（`sendChoices`）、状态表情（`addStatusReaction`）、群聊、流式编辑、扫码 onboarding（见文末） |

`skipInterimText: true`：iLink 对机器人回复条数有限，抑制「我先看看」这类带工具调用的中间叙述，只在最终结果 / 提示时发消息。该字段是平台能力声明，**引擎当前尚未消费**（M2 契约未定义），留给后续里程碑读取。

## 接入步骤

1. **扫码登录**：官方 iLink 的登录入口是 `POST /ilink/bot/get_bot_qrcode?bot_type=3` 拿二维码、`POST /ilink/bot/get_qrcode_status?qrcode=<id>` 轮询，确认后返回 `bot_token` / `ilink_user_id` / `baseurl`。本适配器**只消费登录结果**（`config.botToken`），扫码流程属于 M3 的 onboarding 任务，不在本文件里实现。
2. **写凭据**：`botToken` 进宿主凭据库（字段名 `botToken`），`accounts.json` 只存 `<field>Ref`；`allowedUserId`（= 扫码者自己的 `ilink_user_id`）可作为白名单键一并保存。
3. **加账号**：DSH Web → 设置 → **IM** → 添加 **微信**。字段：`Bot Token`（secret，适配器必需）、`Allowed User ID`（可选，扫码者的 `ilink_user_id`）、`Base URL`（可选，缺省 `https://ilinkai.weixin.qq.com`）。
4. **私聊准入**：引擎默认「仅已批准用户」可驱动 agent；未批准用户只进 `pending`，不进 agent、不落会话历史。渠道级硬白名单通过适配器的 `authorizes(userId)` 三态表达：配置了 `allowedUserId`（= 扫码者本人）时只有他返回 `true`、其他人都 `false`；未配置时返回 `undefined`，完全交回 engine 的 accounts 白名单 + `privateAccess` 规则。iLink 的用户 id 就是私聊会话键，白名单天然按「用户 id」索引。
5. **建议专用小号**：iLink 官方协议面向机器人用途，回复条数有限；用主号会很快触顶。

> 接线约定：`lib/channels/registry.js` 里 `weixin.implemented = true`、`fields = [botToken(secret), allowedUserId, baseUrl]`，`createChannel('weixin', options)` 动态 `import('./weixin.js')` 并原样传 `{ accountId, label, config, cursorDir, log }`——与本适配器签名一致，无需额外适配层。
> ⚠️ 注意 `manager.startOne()` 会把「除 `allowedUserId` 外」的空字段当作缺凭据：若 `baseUrl` 被登记成必填字段，用户不填就起不来。`baseUrl` 在适配器里有默认值，登记时按可选处理更合理（本次只交付上述 3 个文件，未改 registry / manager）。

## 协议端点

| 端点 | 用途 | 关键字段 |
|---|---|---|
| `POST /ilink/bot/getupdates` | 长轮询收消息 | 请求 `{ get_updates_buf, base_info:{channel_version} }`；响应 `{ ret, errcode, get_updates_buf, msgs[] }` |
| `POST /ilink/bot/sendmessage` | 发送消息 | `{ msg:{ from_user_id:'', to_user_id, client_id, message_type:2, message_state:2, context_token, item_list[] }, base_info }` |
| `POST /ilink/bot/getconfig` | 取 typing ticket / 只读探活 | `{ ilink_user_id, context_token, base_info }` → `{ typing_ticket }` |
| `POST /ilink/bot/sendtyping` | 输入中状态 | `{ ilink_user_id, typing_ticket, status:1, base_info }` |
| `POST /ilink/bot/getuploadurl` | 出站文件上传登记 | `{ filekey, media_type:1\|2\|3, to_user_id, rawsize, rawfilemd5, filesize, no_need_thumb:true, aeskey }` → `{ upload_param \| upload_full_url }` |
| `GET <CDN>/c2c/download?encrypted_query_param=…` | 下载媒体（密文） | 响应为 AES-128-ECB 密文；key 在 `media.aes_key`（base64）或 `image_item.aeskey`（hex） |
| `POST <CDN>/c2c/upload?encrypted_query_param=…&filekey=…` | 上传出站文件（密文） | 请求体为 AES-128-ECB 密文；响应头 `x-encrypted-param` 即回传消息里的 `encrypt_query_param` |

请求头（官方同款）：`content-type: application/json`、`iLink-App-ClientVersion: 1`、`X-WECHAT-UIN: base64(随机 uint32)`、`Authorization: Bearer <botToken>`、`AuthorizationType: ilink_bot_token`。

## 运行时行为

- **长轮询**：`getupdates` 服务端挂起 65s，本地请求超时 70s；失败固定 **5s** 退避重试（`config.pollBackoffMs` 只给单测注入小值用），不热循环。
- **登录态失效**：`ret`/`errcode = -14`（或 HTTP 401）视为失效。**连续 3 次**即停止轮询、`status()` 变成 `错误：登录态已失效`，同一实例再次 `start()` 直接抛错要求重新扫码；不自动清空用户凭据（凭据在宿主凭据库，重扫后由 manager 重建适配器）。
- **游标持久化**：`syncBuf` 存 `$DSH_HOME/im/accounts/<accountId>/weixin-state.json`，0600、目录 0700、`tmp + fsync + rename` 原子写（走 [`lib/store.js`](../lib/store.js)）。批次先推进游标再逐条投递 → **at-least-once**：崩溃最多重复一批已处理消息，不会漏消息。`config.syncBuf` 只作为首次启动的种子，落盘值优先。
- **context_token**：回复必须带该用户最近一条消息给的 `context_token`，随同一状态文件落盘（最多保留 50 个用户），重启后仍可继续回复；值本身不进日志 / status / 诊断。
- **start 幂等**：重复 / 并发 `start()` 只起一个轮询；**stop 干净退出**：置停止标记 → abort 在途长轮询 → 等任务结束 → 落盘游标；`stop()` 之后不再发起任何请求，重复 `stop()` 安全。
- **单条隔离**：一条消息处理失败只记日志并跳过，不退出轮询。

### 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `正在连接` | `start()` 的配置校验 / 只读握手阶段 |
| `已连接（长轮询收消息中）` | 轮询运行中且无错误 |
| `轮询异常：<摘要>` | 单轮失败、正在退避重试（`canDeliverDeferred()` 仍为 true） |
| `错误：<摘要>` | 网关地址非法 / 登录态连续失效 |
| `已停止` | `stop()` 之后 |

## 入站归一化

| item 类型 | 处理 |
|---|---|
| 1 文本 | `text_item.text` 拼进正文 |
| 2 图片 | CDN 下载 → 解密 → 魔数校验 → `{ kind:'image', data, mediaType }` |
| 3 语音 | `voice_item.text`（服务端转写）存在时拼成 `[语音] <文本>`；否则下载成 `{ kind:'file', name:'voice.silk' }` |
| 4 文件 | 下载成 `{ kind:'file', data, name, mediaType }`（`name` 取 `file_item.file_name` 的 basename） |
| 5 视频 | 下载成 `{ kind:'file', name:'video.mp4', mediaType:'video/mp4' }` |

- `message_type` 不是 1 的（事件 / 回执）直接忽略；`from_user_id` 缺失的消息忽略。
- 媒体失败**不丢文字**：图片/文件失败只回一条固定提示，正文照常交给引擎；只有媒体且全部失败时只回提示、不投递空消息。
- 图片超过 4 张：只保留前 4 张，回一条「一次最多 4 张图片」提示。
- 未知 item 类型：忽略并在日志记一条类型号（不含平台字段）。

## 发送与错误语义

`send(chatId, text)` → `sendmessage`（`item_list[{ type:1, text_item:{ text } }]`）。引擎已按 `maxMessageLength = 4000` 分片，适配器不再二次切分；空正文 / 空 chatId 在本地抛错、不发请求。

| 平台返回 | 适配器抛 | 引擎语义 |
|---|---|---|
| HTTP 400 / 401 / 403 | `DeliveryRejected` | 明确拒收，允许自动退避重试 / 补发 |
| HTTP 429 | `DeliveryRejected`（带 `retryAfterMs`，来自 `retry-after`） | 限流，按平台节奏重试 |
| `ret = -2`（入队失败） | `DeliveryRejected` | 消息未入队，重发不会重复 |
| `ret`/`errcode = -14`（登录失效） | `DeliveryRejected` | 明确未送达；需重新扫码 |
| HTTP 5xx | 普通 `Error`（送达未知） | **绝不自动重发**，只能手动 `/delivery retry` |
| 网络中断 / 超时 | 普通 `Error`（送达未知） | 同上 |

## 文件出站（`sendFile`，M4）

`sendFile(chatId, { name, data }, signal)` 的流程（与官方插件一致）：

1. **落临时文件**：`os.tmpdir()` 下 `mkdtemp('dsh-im-wx-out-')`（目录 0700）+ 目标文件 **0600**；`finally` 无条件 `rm -rf` 整个目录。文件名只留 basename 并截断到 120 字符（空名回退 `file`）。
2. **登记上传**：`POST /ilink/bot/getuploadurl`，带 `rawsize` / `rawfilemd5`（MD5）/ `filesize`（PKCS7 后字节数）/ 随机 `aeskey`（32 hex）/ 随机 `filekey`；`media_type` 按扩展名：图片 1 / 视频 2 / 其它 3。
3. **加密上传**：`AES-128-ECB` 加密文件字节 → `POST` 到 `upload_full_url` 或 `<CDN>/upload?encrypted_query_param=<upload_param>&filekey=<filekey>`；响应头 `x-encrypted-param` 就是回传消息里的下载参数。上传地址同样只允许 https、拒 URL 凭据 / IP 直连 / localhost。
4. **发消息**：`sendmessage` 的 `item_list` 放媒体 item：
   - 图片 → `type:2` + `image_item{ media, mid_size }`
   - 视频 → `type:5` + `video_item{ media, video_size }`
   - 其它 → `type:4` + `file_item{ media, file_name, len }`
   - `media = { encrypt_query_param, aes_key: base64(aeskeyHex), encrypt_type: 1 }`

限制与语义：

- **≤20MB**：超限、空内容、`data` 不是字节数组、空 `chatId` 都在本地抛普通 `Error`（不发任何请求、不留临时文件）。
- 上传失败分类与文本发送同口径：`getuploadurl` / CDN 的 400/401/403/429 → `DeliveryRejected`（429 带 `retry-after`）；5xx / 网络中断 → 普通 `Error`（送达未知，绝不自动重发）。
- `sendmessage` 失败按同一张表分类（见上一节）。
- 取消：`signal` 同时作用于 getuploadurl、CDN 上传与 sendmessage；取消后不再继续后续步骤。

## 诊断（`probe(signal)`）

只读三项，不建新轮询、不发消息：

| check id | 通过条件 | 失败原因码 |
|---|---|---|
| `credentials` | 内存里有 `botToken` | `missing-token` |
| `config` | 网关地址 https + `*.weixin.qq.com` + 无 URL 凭据 | `insecure-base-url` / `unexpected-base-url` / `invalid-base-url` |
| `login` | `getconfig` 返回 `typing_ticket` | `token-invalid` / `forbidden` / `rejected` / `invalid-response`；无 `allowedUserId` 时 `unverified` + `missing-user` |

不返回平台正文、`userId`、`typing_ticket` 或任何凭据片段。

## 安全

- `botToken` 只在内存与宿主凭据库；**不写状态文件**、不进日志 / 错误 / status / probe 结果，日志里的 token 一律替换成 `***`。
- `syncBuf`、`context_token`、CDN AES key 同样不进日志 / status / 错误；前两者只落 0600 状态文件。
- CDN 下载硬约束：`https` only、**禁止重定向**（`redirect:'manual'`，3xx 直接判失败）、拒绝 IP 直连 / `localhost` / URL 凭据、不向 CDN 发送任何凭据头；边读边卡大小上限（不信任 `content-length`）。
- 平台 `errmsg` / 用户昵称不进错误；日志不记消息正文（只记长度/分类由引擎负责）。
- 网关地址白名单防止把 `Authorization: Bearer <botToken>` 发到任意主机。
- 出站文件：临时目录 0700 / 文件 0600，`finally` 必删；`aeskey`、`filekey`、`upload_param`、`encrypt_query_param` 一律不进日志 / 错误 / status；CDN 上传地址同样做 https + 无 URL 凭据 + 拒 IP/localhost 校验。

## 已知限制（M3–M4）

- 仅私聊，无群聊 / 无 @ 语义（iLink 协议本身如此）。
- 无按钮与状态表情：需要选择时由引擎降级成文字序号（`sendChoices` 缺失时的既有行为）。
- 入站视频 / 语音只按文件投递（不转码、不抽帧）；出站文件不压缩、不改名（仅 basename + 截断）。
- 出站文件一次一条消息、无进度回调；引擎逐文件调用 `sendFile`。
- 扫码 onboarding 属 M3 已完成能力，本适配器只消费登录结果；i18n / 设置页展示不在本文件范围。
- 一个账号一个 poller；**同一 `botToken` 不要同时跑两个实例**（会互相抢游标、覆盖 `syncBuf`）。

## 测试

```bash
node --test scripts/test-weixin.mjs     # 34 项，全离线：假 fetch + 本地生成的 AES 密文
```

覆盖：契约与工厂 / AES padding 与 `aes_key` 两种编码 / 文本入站 / 白名单三态（`authorizes`）/ 图片解密+魔数 / 图片格式不符降级 / 4 张上限 / 文件解密与 20 MB 上限 / CDN 安全（重定向、http、IP）/ 游标落盘 0600 与重启恢复 / start-stop 幂等与中断 / 连续失效 3 次停止 / 5xx 退避后恢复 / 发送字段 / 400·401·403·429·5xx·网络错误分类 / 空正文本地拒绝 / typing ticket 缓存 / probe 三项与只读性 / 网关地址校验 / 日志与错误脱敏。

出站文件（M4）另覆盖：`getuploadurl` 参数（md5 / PKCS7 长度 / media_type）/ CDN 密文可解回原文 / file·image·video 三种 item 路由 / ≤20MB 与空内容本地拒绝 / 文件名 basename 与 120 字符截断 / 上传 400·429·5xx·网络四类分类 / 发送 403·500 分类 / 临时目录 0600 且结束后必删 / `aeskey`·`filekey`·上传参数·token 不进日志与错误。
