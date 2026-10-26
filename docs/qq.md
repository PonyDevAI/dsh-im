# QQ 渠道（M3）

> 适配器实现：[`lib/channels/qq.js`](../lib/channels/qq.js) · 离线测试：[`scripts/test-qq.mjs`](../scripts/test-qq.mjs) · 平台元数据：[`lib/channels/registry.js`](../lib/channels/registry.js)

QQ 官方机器人（QQ 开放平台 / q.qq.com），**不是**个人 QQ 号。连接方式是官方 WebSocket 网关，零第三方依赖（Node 内置 `fetch` + `WebSocket`）。

## 能力范围

| 项 | M3 行为 |
|---|---|
| 连接 | 出站 WebSocket 网关（`GET /gateway` → wss），无需公网 webhook |
| AccessToken | `POST /app/getAppAccessToken`，缓存并**提前 5 分钟**刷新；401 时清缓存重取并重试一次 |
| 心跳 | 按 op10 Hello 的 `heartbeat_interval` 发 op1（`d` = 最近序列号） |
| 重连 | 指数退避 3s → 60s；READY 后稳定 60s 才把重连计数归零；op7/op9/异常断开都走同一退避 |
| 入站 | `C2C_MESSAGE_CREATE`（私聊）/ `GROUP_AT_MESSAGE_CREATE`（群 @）；引用 `msg_elements` 展开为文本前缀 |
| 附件 | 只接受 QQ 官方 CDN 白名单、≤ 20 MiB、最多 4 个；有界下载后填 `media[{kind:'file', data}]` |
| 出站 | markdown（`msg_type=2`）优先，被拒（err_code 50055/50056/50057）后**永久降级**纯文本（`msg_type=0`） |
| 文件 | `POST .../files` 上传换 `file_info` → `msg_type=7` 富媒体消息；≤ 20 MiB |
| 诊断 | `probe()` 只读校验 AccessToken + 网关 wss |
| 不支持 | 按钮/回调（QQ 官方机器人无按钮）、typing、消息表情回执、编辑消息；扫码 onboarding（手填凭据，扫码见 M3 其他任务） |

## 接入步骤

1. 到 [QQ 开放平台](https://q.qq.com/) 注册开发者、创建**机器人**应用，拿到 `AppID` 与 `AppSecret`（只显示一次，请立即保存）。
2. 在开放平台后台完成机器人基础配置，并按需配置**沙箱环境**（正式上线需审核）。高频开发阶段建议先用沙箱环境的机器人。
3. 把机器人加入 QQ 群，或从频道/私聊入口打开与机器人的会话。群聊里**必须 @ 机器人**才会推消息给适配器（平台侧规则，适配器看不到未 @ 的群消息）。
4. DSH Web → 设置 → **IM** → 添加 **QQ**，填入 `AppID` / `AppSecret`。凭据进凭据库，`accounts.json` 只存字段引用。
5. 保存后 Host 会用凭据换 AccessToken 并连网关；连接状态可在账号行查看，诊断按钮给出 credentials / gateway 两项结论。

> 同一 `AppID` 只建议跑一个实例：多个进程同时连网关会争抢事件与被动回复窗口，消息可能被随机分走。

## 运行时行为

- **AccessToken 生命周期**：`expires_in` 默认 7200s，适配器按「提前 5 分钟过期」计算缓存；发送/重连前都会 `ensureToken()`，所以长连接期间 token 过期不会影响使用。HTTP 401 时清缓存重取并重试**一次**（请求可能已被受理，只重试读请求/明确 401 的请求）。
- **网关帧**：op10 Hello → op2 identify（`token: 'QQBot <accessToken>'`、`intents: 1<<25`、`shard: [0,1]`）→ op0 READY。op7（服务端要求重连）与 op9（会话失效）都会主动关闭旧连接并走统一重连；op11 心跳 ACK 忽略。
- **重连退避**：3s、6s、12s、24s、48s、60s 封顶；READY 后启动 60s 稳定定时器，稳定后才 `reconnectAttempts = 0`。close code `4004`（鉴权失败）会先丢弃缓存 token，下次重连重新获取。
- **stop**：幂等；置停止标记 → abort 在途请求 → 清心跳/稳定/重连定时器 → 关闭 socket（code 1000）。`stop()` 之后不会再发起任何请求。

### 状态字符串（均已脱敏）

| 状态 | 时机 |
|---|---|
| `未启动` | 创建后、从未 start |
| `连接中` | 换 token / 取网关 / WebSocket 握手 / identify |
| `已连接` | 收到 READY |
| `重连中：<摘要>` | 连接失败或断开，正在退避重连 |
| `已断开：<摘要>` | 刚断开、重连定时器已排上（瞬时状态） |
| `错误：<摘要>` | 启动失败（凭据错误 / token 获取失败） |
| `已停止` | `stop()` 之后 |

## 入站归一化

| `ImMessage` 字段 | QQ 来源 |
|---|---|
| `chatId` | 群：`g:<group_openid>`（自描述，重启后发送仍能路由）；私聊：`<user_openid>` |
| `userId` | 群：`member_openid → id`；私聊：`user_openid → id` |
| `username` | `author.username`（平台不保证有） |
| `text` | `content` 去掉 `<@!123>` 标记与开头 `@bot`，再拼 `msg_elements` 引用前缀 |
| `kind` | `C2C_MESSAGE_CREATE` → `dm`；`GROUP_AT_MESSAGE_CREATE` → `group` |
| `addressed` | 恒为 `true`（QQ 只把 @ 机器人的群消息与点对点私聊推给适配器） |
| `messageId` | `String(msg.id)`（被动回复与 engine 去重都用它） |
| `media` | 附件有界下载后 `{ kind:'file', data, name, mediaType }` |
| `context` | `{ messageType: 'c2c' \| 'group' }` |

其它事件类型、缺 `id`/`author` 的消息、无法解析的帧一律忽略（不打断连接）。**未 addressed 的消息不会出现**——平台侧就不会推送。

引用格式：`[引用 作者: 内容]`，多条引用用空行分隔，总预算 2000 码点；附件引用显示为 `[文件名]`，无文字引用显示 `（无文字）`。

附件约束（全部失败都不影响文字正文）：

- 只从 `multimedia.nt.qq.com`、`multimedia.nt.qq.com.cn`、`gchat.qpic.cn` 下载，强制 https、禁止重定向、禁止 URL 内凭据/端口；
- 单条消息最多 4 个、累计 ≤ 20 MiB（边读边卡上限）；
- 下载失败/超限/不可信地址：丢弃该附件并记日志；若整条消息只有附件而没有文字，会回一条纯文本提示让用户重发。

> 为什么 M3 就下载附件：engine 的文件输入要求 `media.data` 有字节（`filePromptParts`），只给元数据会让整条消息判失败。所以「识别即可」在这里落成「有界下载 + 失败保留文字」。

## 发送与错误语义

**被动回复窗口**：QQ 机器人发消息必须带最近一条入站消息的 `msg_id`（5 分钟内）。适配器按 `chatId` 缓存最近一条消息的 `id` 与时间：

- 缓存命中且未超过 5 分钟 → 自动带 `msg_id`；
- 缺失/过期 → 本地直接抛错，**不发请求**，文案提示「请重新发送一条消息」；
- 同一 `msg_id` 内 `msg_seq` 从 1 递增（引擎分片发送也满足平台要求）。

发送流程：默认先发 `msg_type=2` + `markdown.content`（`prepareQqMarkdown`：去掉代码围栏、三级及更深标题收成 `##`，表格保留）；平台以 `err_code` 50055/50056/50057 拒绝时，记住「markdown 不可用」（实例生命周期内永久生效）并用同一 `msg_id` 重发纯文本（`toQqPlainText`：去标记、表格降级成列表）。

| 情况 | 抛出 | 含义 / 引擎动作 |
|---|---|---|
| HTTP 400 / 403 | `DeliveryRejected` | 平台明确拒收；允许自动退避重试 / 补发 |
| HTTP 429 | `DeliveryRejected`，`retryAfterMs` 取 `retry-after` 头或 body `retry_after` | 限流 |
| HTTP 200 + 业务 `err_code` | `DeliveryRejected` | 请求未被受理（明确拒收），含 markdown 相关错误 |
| HTTP 5xx | 普通 `Error` | 平台可能已受理 → **送达未知**，绝不自动重发 |
| 网络错误 / 超时 | 普通 `Error` | **送达未知**，绝不自动重发 |
| 无可用 `msg_id` | 普通 `Error` | 本地前置条件不满足，提示用户重发 |
| markdown 被拒 | 内部降级纯文本重发一次 | 不向上抛（降级成功后即为已送达；纯文本仍失败才按上表分类） |

## 文件发送（`sendFile`）

1. 本地校验：非空、≤ 20 MiB（超过直接抛错，不发请求）；
2. 按魔数 + 扩展名判定 `file_type`（1 图片 / 2 视频 / 4 文件）后 `POST {root}/files`（`srv_send_msg: false`）换 `file_info`；
3. 富媒体类型被拒时退回 `file_type: 4` 重试一次；
4. 发 `msg_type=7` + `media.file_info`（同样带被动 `msg_id`/`msg_seq`）。

失败按 send 同款分类抛出，由 engine（`lib/engine/files.js`）降级成「文件未能发送，请在网页 Chat 中打开」的纯文本提示。

## 诊断（`probe(signal)`）

只读：换一次 AccessToken + `GET /gateway`，**不建 WebSocket、不发消息**。`reason` 只回稳定原因码，不回平台正文，也不回 wss 地址。

| `id` | 通过条件 | 失败原因码 |
|---|---|---|
| `credentials` | `getAppAccessToken` 返回 access_token | `missing-credentials` / `unauthorized` / `rate-limited` / `rejected`；网络类为 `unverified` + `network-error` / `timeout` / `aborted` |
| `gateway` | `/gateway` 返回 `wss://` 地址 | `invalid-response` / `rejected` / `unauthorized`；credentials 失败时 `unverified` + `credentials-unavailable` |

## 安全

- `appSecret` / `accessToken` 只在内存：不写盘（本适配器不使用 `cursorDir`）、不进 status、不进日志、不进错误 message。
- 所有对外文本先脱敏：appSecret 与 access token 原值 → `***`，`QQBot <token>` → `QQBot ***`，任何 `ws://`/`wss://` 地址（网关签名票据）→ `wss://***`，`access_token`/`clientSecret`/`appSecret` 键值形态兜底打码。
- `Error.cause` 挂载前也会脱敏；附件 URL（QQ CDN 临时签名链接）从不写日志，只记失败原因。
- 网关 URL 只用于 `new WebSocket()`，不落盘、不进诊断结果。

## 已知限制（M3）

- **被动回复窗口 5 分钟**：用户超过 5 分钟没有新消息时，任何主动推送都会失败并提示重发（QQ 官方限制，无法绕过）。
- 出站只能被动回复：没有单聊/群主动推送能力。
- 没有按钮/回调、typing、消息表情回执；按钮类交互由 engine 降级为文字序号菜单。
- markdown 降级是「一次性永久」的：实例运行期间一旦被拒，后续都用纯文本（重启 Host 后重新探测；这样避免每条消息都先失败一次）。
- 入站附件依赖 QQ 官方 CDN 主机白名单；平台换域名时需要同步 `TRUSTED_MEDIA_HOSTS`。
- 扫码 onboarding（用官方 connector 建机器人并回填凭据）未在本适配器内实现，当前靠手填 `AppID`/`AppSecret`。
- 同一 `AppID` 多实例同时连网关会互相抢事件与被动回复窗口，不建议。
- 未做真机联调：本适配器与测试均为离线假网关（WebSocket 帧严格按 v10 语义模拟）。

## 测试

```bash
node --test scripts/test-qq.mjs
```

14 个用例，全部注入假 `fetch`/`WebSocket`，不触网、不读真实凭据：契约字段、token → gateway → identify → heartbeat、start 幂等与 stop 清理、op7/断线重连、401 刷新与提前 5 分钟刷新（注入时钟）、凭据错误提示、C2C/群 @/引用/附件归一化、不可信附件跳过、被动 `msg_id` 缓存与过期、`msg_seq` 递增、markdown 降级（50056）、429/400/403/5xx/网络错误分类、`sendFile`、probe 只读、appSecret/access token/wss 全程脱敏。
