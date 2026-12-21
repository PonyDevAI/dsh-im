# dsh-im-connect 渠道层逆向笔记（只读证据）

> 证据来源：`~/.dsh/profiles/web/node_modules/@michengai/dsh-im-connect`（v1.0.9；2026-12-21 起参考已升级到 1.0.67，本笔记仍是 1.0.9 时点）。
> 全文引用的 `src/...` 均相对该包根目录，行号用 `grep -n` 实测；未读到的内容不写。
> 本次未联网、未修改任何仓库、未读取任何真实凭据值（仅记字段名）。

## 目录

1. 统一渠道契约（`engine/types.ts` / `factory.ts` / `meta.ts`）
2. 平台 × 维度大表
3. 扫码 onboarding 状态机与凭据回填
4. 账号配置字段与多账号模型
5. 降级与可靠投递
6. 运行时依赖与体积
7. MVP 必需 / 可后置 / 依赖能否砍
8. 未验证项

---

## 0. 一句话结论（先看这段）

九个渠道**全部是出站连接**：WebSocket 长连接（飞书/Lark、钉钉、企业微信、QQ、Discord、Slack）或 HTTP 长轮询（Telegram、微信 iLink）。**没有任何渠道需要公网 webhook 入口**；本机自带 HTTP 服务只用于设置页 API（`src/manager.ts:727-729`，前缀 `/api/dsh-im-connect`）。这是"本机 / 内网可跑"的关键前提，也是 MVP 选型的硬约束。

---

## 1. 统一渠道契约

### 1.1 `ImMedia` — 入站媒体（`src/engine/types.ts:2-9`）

| 字段 | 类型 | 用途 |
|---|---|---|
| `kind` | `'image' \| 'voice-text' \| 'file' \| 'video'` | 四类媒体；`voice-text` 是语音转写后的文本通道，不是音频字节 |
| `data` | `Uint8Array?` | 已下载字节；与 `path` 二选一 |
| `mediaType` | `string?` | MIME；宿主仍会按魔数复核（`src/engine/image-input.ts:21-26`） |
| `name` | `string?` | 展示名 / 文件名 |
| `text` | `string?` | 语音转写文本 |
| `path` | `string?` | 已落盘路径（微信 iLink 旧路径） |

### 1.2 `ImMessage` — 入站消息（`src/engine/types.ts:11-22`）

| 字段 | 类型 | 用途 |
|---|---|---|
| `chatId` | `string` | 渠道自定义会话键：飞书 `chat_id`、Telegram `"<chatId>"` 或 `"<chatId>:<threadId>"`（`src/channels/telegram.ts:52-73`）、Slack `"<channel>~<thread_ts>"`（`src/channels/slack.ts:136-148`）、Discord `thread/channel id`、QQ 群 `"g:<group_openid>"`（`src/channels/qq.ts:334, 470-472`）、微信 = 对方 user id |
| `userId` | `string?` | 操作者 id，白名单和按钮归属校验用 |
| `username` | `string?` | 展示名（Telegram/Discord/Slack/QQ 有） |
| `text` | `string` | 正文；按钮回调时为空串（`src/channels/feishu.ts:197-199`） |
| `kind` | `'dm' \| 'group'` | 决定合并窗口、@ 策略、按钮 `group` 标记；微信缺省按 dm 处理 |
| `addressed` | `bool?` | 是否真的叫到机器人；群聊未 @ 时为 false，引擎据此决定是否驱动 agent |
| `messageId` | `string?` | 状态表情/卡片更新锚点；Discord 的 `interaction:` 与 Slack 的 `slash:`/`interaction:` 前缀表示不可加 reaction（`src/channels/discord.ts:879`、`src/channels/slack.ts:758`） |
| `actionToken` | `string?` | 按钮/回调令牌；服务端只保存随机索引（`src/engine/choices.ts:15, 42, 57`） |
| `context` | `Record?` | 渠道私有上下文：钉钉 `conversationId`（`src/channels/dingtalk.ts:264`）、微信 `contextToken`（`src/channels/weixin.ts:684`） |
| `media` | `ImMedia[]?` | 同消息多图/多文件 |

### 1.3 `ReplyStream` / `MessageStatus` / `ChoiceReceipt`（`src/engine/types.ts:24-32`）

- `ReplyStream.update(text)` 增量刷新、`finish(text)` 收口。仅 DingTalk、WeCom、QQ、Telegram、Discord、Slack 实现 `beginReply`；QQ/企业微信的 `update` 是空实现（`src/channels/qq.ts:587-592`、`src/channels/wecom.ts:216-217`——企业微信客户端会把未完成分片渲染成多条气泡）。
- `MessageStatus` 八态 `queued/processing/waiting/success/ended/error/cancelled/cleared`（`src/engine/types.ts:29`），映射到平台表情：飞书 `DONE/ERROR/OnIt`（`src/channels/feishu.ts:313-314`）、Telegram/Discord `👍/👎/🤔/👀`、Slack `white_check_mark/x/thinking_face/eyes`（`src/channels/slack.ts:762-764`）。
- `ChoiceReceipt.close(text)` 只能**改原消息**不能重发（`src/engine/types.ts:31-32`）。

### 1.4 `ChannelAdapter` 逐字段（`src/engine/types.ts:34-68`）

| 成员 | 必选 | 用途 / 谁实现 |
|---|---|---|
| `id` / `label` | 是 | 账号实例 id 可被 factory 覆盖（`src/channels/factory.ts:46-50`） |
| `maxMessageLength` | 是 | **引擎侧**切分长度，`deliver()` 直接用它调 `splitText`（`src/engine/gateway.ts:1159`） |
| `skipInterimText` | 否 | 抑制带工具调用的过渡文字；仅微信（`src/channels/weixin.ts:832`，iLink 回复条数有限） |
| `start/stop` | 是 | 生命周期；manager 有 30s 启动超时（`src/manager.ts:1058-1072`） |
| `send(chatId,text)` | 是 | 纯文本/富文本单分片发送 |
| `canDeliverDeferred()` | 否 | 可后台补发的前提。飞书看长连接、Telegram 看未停止、Discord/Slack 看 `'长连接已建立'`、企业微信看 broker 存在；**钉钉/QQ/微信未实现 → 不能补发** |
| `choiceLimits` | 否 | `{maxButtons,maxTextLength}` 菜单分页阈值，超限降级文字菜单（`src/engine/choices.ts:55`） |
| `sendChoices` | 否 | 原生按钮；钉钉/企业微信/Telegram/Discord/Slack/飞书实现，QQ/微信没有 |
| `sendFile` | 否 | 宿主授权字节；失败必须抛错。八个适配器全部实现；微信另有 `sendMedia(path)`（`src/engine/types.ts:49-50`） |
| `setMessageHandler` / `status()` | 是 | 入站回调 + 人类可读状态 |
| `diagnose(signal)` | 否 | 只发平台查询/读现成心跳，**不建新连接、不发聊天消息**（`src/channels/diagnostics.ts:1`），九个渠道全实现 |
| `loginUrl()` | 否 | 仅微信，暴露二维码链接（`src/channels/weixin.ts:871-873`） |
| `add/removeStatusReaction` | 否 | 原消息表情；飞书/钉钉/Telegram/Discord/Slack 有，微信/QQ/企业微信没有 |
| `typingIntervalMs` / `sendAction` / `stopAction` | 否 | 输入中动画；微信打字状态靠 `getconfig→sendtyping`（`src/channels/weixin.ts:707-730`） |
| `authorizes(userId)` | 否 | 渠道本地白名单三态：true/false/undefined 交给引擎（`src/engine/types.ts:63-64`）；只有微信实现 |
| `beginReply` | 否 | 流式回复 |
| `skipMerge` | 否 | 企业微信必须立刻处理、不能等合并窗口（`src/channels/wecom.ts:253`；使用处 `src/engine/gateway.ts:497`） |

### 1.5 `factory.ts` 的创建规则（`src/channels/factory.ts:13-51`）

- 入参：`ChannelId` + `config: Record<string,string>` + 日志 + `stateDir` + `{accountId, accountLabel, host, onWeixinBotToken}`。
- 9 个 case：`feishu`→`createFeishuChannel('feishu')`、`lark`→同函数 `domain:'lark'`（`:28-31`），其余一平台一函数。
- **凭据不足直接返回 `undefined`**（各 `createXxxChannel` 内部先 trim 再判空，如 `src/channels/feishu.ts:152-154`、`src/channels/telegram.ts:118-119`）；manager 据此抛"凭据不足，无法启动渠道"（`src/manager.ts:1050`）。
- 图片白名单只对 `qq/wecom/dingtalk` 注入 `additionalImageHosts`（`:21-22`），因为这三个平台会返回第三方 OSS/CDN URL。
- 返回时用 `accountId/accountLabel` 覆盖 `id/label`（`:46-50`）——这是同平台多实例的实现方式。

### 1.6 `meta.ts` 渠道元数据（`src/channels/meta.ts`）

- `CHANNEL_ORDER` 九个（`:20-30`）：`weixin, wecom, qq, feishu, lark, dingtalk, telegram, discord, slack`——设置页顺序，与能力无关。
- `ChannelKind` 三态（`:3`）：`qr` / `credentials` / `qr-or-credentials`；`supportsQr()` 只认前两种（`:125-128`）。
  - 只能扫码：**weixin**（`kind:'qr'`，`fields: []`，`:63-69`）
  - 扫码或手填：feishu/lark/dingtalk/wecom/qq（`:33-90`）
  - 只能手填：**telegram/discord/slack**（`kind:'credentials'`，`:91-118`）
- 字段名（仅字段名，不含值）：dingtalk `clientId/clientSecret`；feishu/lark `appId/appSecret`；wecom `botId/secret`；qq `appId/appSecret`；telegram/discord `token`；slack `token/appToken`；weixin 无字段。
- `secret:true` 的字段由 manager 落地到凭据库并从配置文件抹掉（`src/manager.ts:1101-1114`）。

### 1.7 各平台支持的入站内容类型（代码实测）

| 平台 | 支持的入站消息 | 不支持时行为 |
|---|---|---|
| 飞书 / Lark | `text`、`image`、`file`、`post`（富文本，递归取 `text`/`img`，标题作为首行）`src/channels/feishu.ts:62-85` | 抛"暂不支持该消息类型"，回提示让用户改发文字/图片 `:85, 217-227` |
| 钉钉 | `text`、`richText`（拼接所有 `text` 项）、`picture`（可多张）、`file` `src/channels/dingtalk.ts:114-131, 237-250`；卡片回调作为独立 action 通道 `:187-224` | 无正文、无媒体且非 file 时直接 `return {status:'SUCCESS'}` 丢弃 `:232` |
| 企业微信 | `text`、`voice`（取 `voice.content`，即已转写文本）、`mixed`（多项里取 text 与 image）、`image`、`file` `src/channels/wecom.ts:56-68, 295-299` | 非 `single/group` 会话或空帧只记日志丢弃 `:300-303` |
| 微信 | item 类型 1 文本 / 2 图片 / 3 语音 / 4 文件 / 5 视频 `src/channels/weixin.ts:47-51, 526-570` | 媒体任一失败即整条不提交并回提示 `:645-662` |
| QQ | `C2C_MESSAGE_CREATE` / `GROUP_AT_MESSAGE_CREATE`，正文 + `attachments` + `msg_elements` 引用展开 `src/channels/qq.ts:368-380, 105-190` | 群消息只靠 `GROUP_AT_*` 事件，私聊为 `C2C_*` |
| Telegram | `text`、`caption`、`photo`、`document`、`media_group`（相册聚合）`src/channels/telegram.ts:17-43, 191-225, 263-286` | 视觉界面只私聊/群/超级群，其他 chat type 丢弃 `:257` |
| Discord | `content` + `attachments`（≤8）+ 斜杠命令交互 + 线程路由 `src/channels/discord.ts:44-53, 300-330, 495-511` | 非文本频道只发一条"不支持自动建 Thread"提示 `:330` |
| Slack | `message`（含 `file_share`/`thread_broadcast` 子类型）+ `app_mention` + `interactive` 组件回调 + `slash_commands` `src/channels/slack.ts:107-108, 180-207, 473-500` | 编辑/撤回/入群等其他子类型不驱动 agent（白名单外直接丢）`:186` |

---

## 2. 平台 × 维度大表

### 2.1 连接、SDK、凭据、@ 规则、长度

| 平台 | 连接方式 | 运行时 SDK | 凭据字段 | 群聊 @ 规则 | 长度上限（引擎切分） |
|---|---|---|---|---|---|
| 飞书 | WebSocket 长连接（SDK `WSClient.start` + `EventDispatcher`）`src/channels/feishu.ts:242-246` | `@larksuiteoapi/node-sdk`（懒加载，缺失抛错 `:176-181`） | `appId`+`appSecret` `:152-154` | 群消息 `mentions[].id.open_id` 必须等于自己机器人 open_id；@ 别人不触发 `:146-149, 188-192, 209` | 4000 `:169` |
| Lark | 同上，`domain=https://open.larksuite.com` `src/channels/feishu.ts:182` | 同上 | `appId`+`appSecret`（factory `:30-31`） | 同上 | 4000 |
| 钉钉 | Stream 模式 `DWClient({autoReconnect:true})`，订阅 `TOPIC_ROBOT`/`TOPIC_CARD` `src/channels/dingtalk.ts:179-187, 225` | `dingtalk-stream`（懒加载） | `clientId`+`clientSecret` `:134-136` | 平台侧只在群内 @ 机器人时推回调，代码直接标 `addressed:true` `:114-131, 264` | 4000 `:164` |
| 企业微信 | WebSocket 长连接 `@wecom/aibot-node-sdk` `WSClient`，监听 `authenticated/disconnected/reconnecting` `src/channels/wecom.ts:256-268` | `@wecom/aibot-node-sdk` | `botId`+`secret` `:236-238` | 长连接只推群内 @ 机器人的消息，代码不校验 mention（也不做 `text.includes('@')` 兜底）`:304-305` | 4000 `:252` |
| 微信（iLink） | 扫码登录 → HTTP 长轮询 `getupdates` `src/channels/weixin.ts:573-690` | **无**，纯 `fetch` + node `crypto`（AES-128-ECB）`:1-10` | `bot_token`（凭据库注入）+ `allowedUserId` + `baseUrl` + `syncBuf` 状态文件 `:59-72, 345-372` | **仅私聊、无群**；单用户白名单 `:8, 637, 874-877` | **1200** `:830` |
| QQ | 官方 WebSocket 网关：`/gateway` 取 wss → `op10` hello → `op2` identify（intents `1<<25`，shard `[0,1]`）`src/channels/qq.ts:62, 300-355` | **无**（运行时零依赖；仅扫码用 connector） | `appId`+`appSecret` `:199-201`；access token 2h 提前 5 分钟刷新 `:253-280` | 靠事件类型区分：`GROUP_AT_MESSAGE_CREATE` 即群内 @ `:337, 345-347` | 2000（`QQ_MARKDOWN_MAX_CODEPOINTS` `src/channels/qq-markdown.ts:14`；`qq.ts:530`） |
| Telegram | HTTP 长轮询 `getUpdates`，offset 存 `cursor.json` `src/channels/telegram.ts:120, 227-241` | **无**（纯 fetch）`:163-179` | `token` `:118-119` | 私聊直通；群内需 reply-to-bot 或 `@username` 实体 `:181-189, 258-261`；相册要等某张被 @ 才整组放行 `:263-286` | 4000 `:330` |
| Discord | Gateway WebSocket v10，identify/resume + 心跳 ack 检测 `src/channels/discord.ts:634-750, 614-632, 659-663` | **无**（Node 内置 WebSocket + fetch）`:381` | `token`（Bot Token） | 私聊；频道需 @bot；机器人自建 thread 内免 @；非文本频道直接在当前频道回 `:315-330` | 2000 `:96, 772` |
| Slack | Socket Mode：`apps.connections.open` 换 WSS，`hello`/`disconnect` 帧 + envelope ack `src/channels/slack.ts:535-600, 389-392, 562-591` | **无**（内置 WebSocket + fetch）`:2-5` | `token`(xoxb-) + `appToken`(xapp-)，前缀强校验 `:114-115` | 私聊；`app_mention`/@mention；已知 thread 内跟进；`/` 命令前缀 `:180-207` | 4000 `:97, 636` |

### 2.2 卡片/按钮、文件图片、重连心跳、特殊限制

| 平台 | 原生卡片 / 按钮 | 文件与图片 | 重连 / 心跳 | 特殊限制 |
|---|---|---|---|---|
| 飞书 | 普通回复也走卡片 markdown Schema 2.0（保表格渲染）`:259-272`；按钮卡 `:292-311`；回调 `card.action.trigger` `:194-201` | 入站 `im.messageResource.get`，单图 20MB、累计 20MB、最多 4 张 `:57-59, 86`；出站 `im.file.create`→`msg_type=file` `:328-341` | SDK 内部 WS 重连；无自建心跳；`canDeliverDeferred` 依赖状态串 `:255` | 一张卡最多 5 个 table，超限报 230099/11310 → 按表格数拆卡 `:14, 17-29`；限流码 230020/11232/99991400 `:31-36`；卡片被拒降级纯文本 `:277-284` |
| Lark | 同上 | 同上 | 同上 | 同上（domain 不同） |
| 钉钉 | AI Card 流式（500ms 合帧 `src/channels/dingtalk-card.ts:13, 66`），失败降级 `sessionWebhook` 纯文本 `src/channels/dingtalk.ts:361-379`；选项卡片 6 按钮/3000 字 `:164-165, 320-337` | 入站 `downloadCode`→`robot/messageFiles/download` `:46-99`（文件 ≤20MB `:243`）；出站 `media/upload`+`robot/.../send` `:339-358` | SDK `autoReconnect`；无自建心跳；状态 `'Stream 已连接'` `:272` | 自定义机器人限 20 条/分（130101/410100）`:15`；**必须先收到消息拿到 `sessionWebhook` 才能回复** `:358-360`；token 单独缓存 `src/channels/dingtalk-token-cache.ts` |
| 企业微信 | `template_card` 主动推送 `src/channels/wecom.ts:181`；`updateTemplateCard` **只能在卡片事件 5 秒窗口内**改旧卡 `:391-398`；按钮事件 `event.template_card_event` `:273-287` | 回调帧 `replyMedia` 发文件；图片 `url+aeskey`，用 SDK `decryptFile` `:16-22, 195-206` | SDK 内部重连；状态三态 `:266-268` | `skipMerge=true` `:253`；回调帧 TTL 120s、单聊天上限 20 帧 `:82, 107`；过期码 846605 才允许改主动推送（超时/未知结果不重发）`:12-14, 149-163`；连接 20s 超时 `:346` |
| 微信 | 无卡片、无按钮（不实现 `sendChoices`） | 图片/语音/文件/视频四类 item，CDN AES-128-ECB，≤50MB `src/channels/weixin.ts:44-52, 386-410`；出站走 `withOutgoingPath` 临时文件 `:862-868` | 轮询失败 5s 重试；token 失效连续 3 次清登录态重新扫码，中间退避 5 分钟 `:597-617` | 一账号一 poller，建议专用小号 `:8`；回复条数有限 → `skipInterimText` `:831-832`；typing ticket 缓存 5 分钟 `:705-730`；二维码 5 分钟（`src/channels/qr/weixin.ts:69`） |
| QQ | 无按钮；markdown `msg_type=2`，被拒降级纯文本 `src/channels/qq.ts:495-520` | 入站附件 ≤20MB、累计 20MB `:64, 386-412`；出站先上传 `/files` 再 `msg_type=7` `:557-590`，富媒体被拒退回 `file_type=4` | 自建心跳（按 hello 的 interval 发 `op1`）+ 指数退避 3s→60s；READY 后稳定 60s 重置退避 `:221-232, 342-363` | 被动回复依赖上一条 `msg_id`，没有就只能失败并要求用户重发 `:478-490`；不能原地改气泡，`beginReply.update` 空实现 `:587-592` |
| Telegram | `inline_keyboard` 按钮 `src/channels/telegram.ts:368-381`；Rich Message markdown（`sendRichMessage`）失败回退纯文本并记忆 `richDisabled` `:109-115, 144-161` | `getFile` + `/file/bot<token>/...` 下载，禁 redirect `:191-225`；`sendDocument` `:359-367`；图片 ≤10MB `src/channels/channel-image-download.ts:7` | 长轮询自带；错误 3s 重试；状态 `'轮询中'` `:318-323, 491` | **已配置 Webhook 的机器人拒绝启动** `:339-340`；offset 为 at-most-once 取舍 `:238`；论坛 topic 用 `chatId:threadId` 编码 `:52-73`；相册识别有 30s/20 条上限 `:263-286` |
| Discord | components 按钮行（每行 5 个）`src/channels/discord.ts:292-311`；选项 25 按钮/1800 字 `:773`；斜杠命令注册 `:481-497` | 附件 ≤8 个，图片 10MB / 文件 20MB `:495-511`；`sendFile` 走 multipart `:842-855` | 心跳 ack 超时 `close(4000)` `:614-632`；resume 用 `sessionId+resumeUrl+seq` 持久化 `discord-gateway.json` `:382, 661`；退避 1/3/5/10/30s `:103` | 需开 Message Content Intent，否则 4013/4014 `:271-272`；429 按 `retry_after` 重试一次 `:445-448`；`userId` 为 openid 类不可读 |
| Slack | Block Kit `section` + `actions` `src/channels/slack.ts:732-756`；收口时移除按钮块防重复点 `:745-752`；选项 25/3000 `:637` | `files.getUploadURLExternal`→上传→`files.completeUploadExternal` `:702-730`；`url_private` 只允许 `files.slack.com` `:106`；文件 20MB `:99` | hello/disconnect 帧 + 退避 1/3/5/10/30s `:620-628`；envelope 必须 ack `:389-392` | 频道内**在线程里回复**避免刷屏 `:2-4, 190-200`；事件去重 5 分钟 `:103`；只处理 `file_share`/`thread_broadcast` 子类型 `:107-108` |

---

## 3. 扫码 onboarding 状态机与凭据回填

### 3.1 状态机（`src/channels/qr/shared.ts` + `hub.ts`）

`PairingPhase`（`src/channels/qr/shared.ts:43`）：`idle → starting → waiting → (scanned) → saving → success`，异常分支 `expired / failed / cancelled`。

| 阶段 | 触发点 | 行为 |
|---|---|---|
| `starting` | `PairingHub.start()` `src/channels/qr/hub.ts:70-83` | 同一渠道同时只保留一次尝试；上次在 `saving` 时不打断 `:72` |
| 二维码生成 | `:86-101` | 连接器给的 `qrImage` 若是位图直接用；否则本机 `qrcode.toDataURL` 画成 data URL（`src/channels/qr/render.ts:1-7`，**禁止回退外部服务** `hub.ts:17`） |
| `waiting` | `:107-110` | 按连接器给的 `pollIntervalMs` 轮询；自动换码时按**同一有效期窗口**顺延而不是固定 5 分钟 `:104-105, 180-186` |
| `scanned` | `:220-222` | 提示"已扫码，请在手机上确认"（仅微信实现该状态） |
| `saving` | `:200-218` | 拿到 credentials 后**先落盘再置 success**；`cancel()` 在 `saving` 阶段被拒绝，避免"机器人已创建但账号未落盘"`:129-130` |
| `success` | `:209-210` | `onSuccess(channelId, credentials)` 由 manager 注入（`src/manager.ts:276-288`） |
| `expired/failed/cancelled` | `:170-177, 223-237, 126-139` | 清二维码图、`dispose()` 连接器、写 error（对外只说"请查看本机日志"） |
| 刷新 | `refresh()` = 用原 `extra` 重新 `start()` `:121-124` | 设置页"刷新二维码" |
| 超时 | 各连接器给 `expiresAt`，hub 到点即 expired `:170-177` | 见 3.2 |

### 3.2 五个扫码连接器（都是纯 HTTP，除 QQ）

| 平台 | 端点 / 机制 | 默认有效期 / 轮询 | 回填凭据（字段名） | 状态映射 |
|---|---|---|---|---|
| 飞书 / Lark | `POST {accounts.feishu.cn\|accounts.larksuite.com}/oauth/v1/app/registration`，`init`→`begin`(archetype `PersonalAgent`)→`poll`（设备码模式）`src/channels/qr/feishu.ts:60-90` | 300s / 5s（缺省），`slow_down` 降 10s `:23-30, 53` | `appId`,`appSecret`(=`client_id/client_secret`)，可选 `ownerOpenId` `:40-48` | `authorization_pending/slow_down/access_denied/expired_token` `:52-57`；`tenant_brand=lark` 时把 base 切到 Lark `:36-38` |
| 钉钉 | `POST oapi.dingtalk.com/app/registration/{init,begin,poll}`，`init` 要 `source=DING_DWS_CLAW` `src/channels/qr/dingtalk.ts:4-5, 62-71` | 7200s / 5s（缺省）`:26-33` | `clientId`,`clientSecret` `:40-45` | `SUCCESS/EXPIRED/FAIL` `:39-48` |
| 企业微信 | `GET work.weixin.qq.com/ai/qc/generate`（带 `source`+`plat`）→ 轮询 `query_result` `src/channels/qr/wecom.ts:51-77` | 5 分钟 / 3s `:6-7, 33` | `botId`,`secret`（`bot_info.botid/secret`）`:39-45` | `success` / `expired` / `timeout` / `fail` `:39-48`；`auth_url` 必须是 https + `work.weixin.qq.com` `:15-26` |
| 微信 | `POST ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3` → `get_qrcode_status` `src/channels/qr/weixin.ts:64-77` | 5 分钟 / 2s `:69-70` | `botToken`,`bound`,`allowedUserId`,`baseUrl` `:38-41` | `confirmed` / `scaned` / `scanned` / `expired` `:30-46`；`ret=1` 视为可容忍 `:59` |
| QQ | `@tencent-connect/qqbot-connector` 的 `startQrConnect`（**静态 import**，回调式）`src/channels/qr/qq.ts:2, 28-92` | 5 分钟 / 1.5s，首帧 15s 超时 `:87-88, 28` | `appId`,`appSecret`，可选 `ownerOpenId`(=`userOpenid`) `:17-26` | 连接器回调转成 `waiting/success/failed`，过期自动换码 `:37-60` |

### 3.3 凭据回填链路

`PairingHub.onSuccess`（`src/manager.ts:276-288`）→ 剥离 `__setting_*` 前缀的设置项（`pairingSettings()` `:1363-1371`）→ `manager.connect(platform, creds, settings)`。
`connectNow`（`:374-425`）：写 `store.channels[accountId]`、`persistSecrets` 把 `secret:true` 字段送进凭据库并把配置值抹成 `''` + 写 `<key>Ref`（`:1101-1114`）、微信额外落 `wechat-state.json`（`:392-398`）、`seedAllowedUser(ownerOpenId||allowedUserId)`（`:418`）、然后 `startOne`。

两条入口共用同一路径：扫码（`POST /api/dsh-im-connect/channels/<id>/qr/start|refresh|cancel`，`GET .../qr/status` `src/manager.ts:606-638`）与手填（`POST /channels/<id>/connect` `:640-651`）。`supportsQr=false` 的平台（telegram/discord/slack）直接 400（`:609`）。

---

## 4. 账号配置字段与多账号模型

### 4.1 持久化结构（`ChannelState`，`src/manager.ts:138-157`）

| 字段 | 说明 |
|---|---|
| `id` / `platform` | 实例 id 与平台（`platformOf()` 回退用 id 前缀 `:1279-1283`） |
| `name` / `nameOrdinal` | 备注名与自动序号（备注清空回落到序号 `:50, 138-141`） |
| `enabled` / `receiveEnabled` | 配置存在 / 是否接收消息（`initEnabled` 只在两者都真时拉起 `:501`） |
| `lastError` / `lastCheckedAt` | 启动失败原因与最近诊断时间（`src/manager.ts:316-345`） |
| `config` | 非密文字段 + 密文字段的 `<key>Ref` |
| `assistant` / `agentPreset` / `cwd` / `permission` | 每账号独立的模型、预设、工作区、权限 |
| `commandPermissions` | 命令级权限 |
| `privateAccess` | `approved`（白名单）/`all` |
| `sendMode` | `queue`/`steer`（`src/engine/types.ts:70-74`） |

`AccountView` / `ChannelView`（`:158-196`）把上述整理给设置页，并按 `online/total` 聚合（`:294-311`）：**同一平台下 N 个账号会合并成一行渠道卡片**。

### 4.2 多账号 id 规则（`src/manager.ts:1257-1277`）

- 身份键：`weixin→allowedUserId`、`wecom→botId`、`qq/feishu/lark→appId`、`dingtalk→clientId`，其余回退 `ownerOpenId/botToken/token`。
- `accountId = <platform>_<sha256(platform\0identity)[:12]>`；无身份键时用随机 12 位（`:1267-1270`）。
- 历史兼容：首个账号可直接用裸渠道名（`src/engine/session-id.ts:6-7`），`accountStateDir` 对裸 id 用 `stateDir/<platform>`、新账号用 `stateDir/accounts/<accountId>`（`:1285-1287`）。
- 同平台换一个身份再连 → 新建账号并回 `newIdentity:true`（`:376-378, 421-424`）；`resolveAccountId` 仅在平台下唯一时把裸 `id` 解析到唯一账号，多实例时必须传 `accountId`（`:1273-1277`）。
- 会话键 `im:<channelInstance>:<kind>:<chatId>`（`src/engine/session-id.ts:37-41`），因此**同平台多实例的会话天然隔离**。
- 删除账号会清 allowlist/pending 并 `clearWeixinLogin`（`src/manager.ts:461-482`）。

---

## 5. 降级与可靠投递

### 5.1 长文切分（`src/engine/split.ts`）

- 先切块：`prose` / `fence` / `table`（`:105-139`），未闭合围栏自动补结束标记（`:123`）。
- 纯文字三级落点：换行 → 句末标点（`。！？…；`）→ 硬切（`:142-167`）。
- 超长围栏逐片补自己的开始/结束标记（`:170-178`）；超长表格按行拆并**重复表头**（`:181-203`）。
- 序号前缀 `（i/n）` 只加在纯文字片开头，表格/围栏片不加否则破坏结构（`:277-284`）；预留前缀宽度（`:252-255`）。
- 飞书另有按表格数的二次拆卡 `splitByTableLimit()`（`src/channels/feishu.ts:17-29`，`markdownTableOffsets` 来自 `src/engine/split.ts:219-247`）。

### 5.2 卡片不可用降级

| 层 | 规则 | 出处 |
|---|---|---|
| 选择卡片 | 无 `sendChoices` 或超 `choiceLimits` → 文字菜单（带序号），日志记 reason `native-unavailable/button-limit/text-limit` | `src/engine/choices.ts:55, 69` |
| 飞书 | 卡片被拒（非限流）→ 同片改发纯文本；限流则抛 `DeliveryRejected` 让引擎退避 | `src/channels/feishu.ts:273-284` |
| 钉钉 | AI Card 创建失败 → 回退 `sessionWebhook` 纯文本，`update` 空实现只发最终全文 | `src/channels/dingtalk.ts:361-379` |
| 企业微信 | 回调帧过期(846605) → 主动推送 markdown；卡片发送失败但完整说明已发则不重复正文 | `src/channels/wecom.ts:149-193` |
| QQ | markdown 被拒(50056) → 记忆 `markdownDisabled` 后全走纯文本 | `src/channels/qq.ts:495-520` |
| Telegram | Rich Message 不可用(404/unknown method) → 永久回退纯文本；流式编辑失败 → `finish` 用 sendMessage 兜底 | `src/channels/telegram.ts:138-161, 405-474` |
| Discord / Slack | 流式 PATCH 失败且明确被拒 → 补发新消息；结果不明则不重发 | `src/channels/discord.ts:892-935`、`src/channels/slack.ts:770-817` |

### 5.3 可靠投递三态（核心不变量）

1. **只有"平台明确拒收"可自动重试**：`DeliveryRejected`（`src/engine/deferred-delivery.ts:179-186`），判定入口 `isDefiniteSendFailure()`（`src/engine/gateway.ts:67-69`）。超时/网络中断/本地校验一律算"送达未知"，只留给用户 `/delivery retry`。
2. **分片已有送达后再被拒，不再整体重发**：`afterPartialDelivery()` 把 `DeliveryRejected` 降级为普通错误（`src/engine/deferred-delivery.ts:188-194`），避免重复内容；各渠道 send 循环都用它（如 `src/channels/feishu.ts:288`）。
3. **补发不重跑模型**：`recoverTurn()` 只从会话冷历史里提取该请求所属回合的最终文字（`src/engine/deferred-delivery.ts:16-40`；读取实现 `src/engine/delivery-history.ts:11-39`，不 resolveAgent、不重放工具）。

### 5.4 投递日志与补发（`DeferredDelivery`，`src/engine/deferred-delivery.ts:42-176`）

- 状态：`waiting/ready/sending/sent/unknown/blocked/expired/rejected`（`:10`）；落盘 `stateDir/deferred-delivery.json`（`src/manager.ts:272`），文件权限 600（`:70`）。
- 保留 7 天、上限 1000 条（`:79-81`）；重启时把 `sending` 一律改 `unknown`（`:62`）。
- 巡检：每 30s 扫一轮 `waiting/ready`，每轮最多 20 条（`src/engine/gateway.ts:161, 534-550`）。
- 可补发前提：渠道实现 `canDeliverDeferred()` 且当前为真，否则抛 `DeliveryUnavailable` 保留记录（`src/engine/gateway.ts:529`）。**钉钉/QQ/微信没有实现 → 这三个渠道没有后台补发**。
- 用户命令 `/delivery`、`/delivery retry <id>`（`src/engine/gateway.ts:579, 551-565`）；补发消息带前缀"补发此前任务的结果（不会重新执行任务）"（`:523-527`）。

### 5.5 连接状态与诊断

- `connectionState()` 把自由文本状态归一成 7 态（`src/channels/connection-state.ts:1-15`）：就绪串集合 `已连接/Stream 已连接/长连接已建立/轮询中/已登录/已登录（自动恢复）`（`:4`），`重连中`、`已停止`、`未连接|已断开`、`重连失败|连接错误|…` 分别映射；**未列入的状态一律 `unknown`**，说明这是易漏点。
- `diagnose()` 约定：只用平台查询或现成连接心跳，不发聊天消息、不建新连接（`src/engine/types.ts:53-54`）。检查项 `credentials/bot/webhook/gateway/config/heartbeat`，结论只回静态原因码 + 数字状态码，**不回平台正文/凭据/身份**（`src/channels/diagnostics.ts:1-10`）；`diagnosticJson` 强制 `redirect:'error'` + 64KB 回包上限（`:31-55`）。
- 实战差异：飞书查 tenant_access_token→bot info（`src/channels/feishu.ts:343-358`）、Telegram 查 getMe + getWebhookInfo（冲突即 fail，`src/channels/telegram.ts:476-490`）、QQ 查 token + gateway wss（`src/channels/qq.ts:594-608`）、企业微信用 `req_id=diagnostic_*` 的 ping 拿回执（`src/channels/wecom.ts:408-423`）、Slack 只读现有连接状态（`src/channels/slack.ts:819-833`）。

### 5.6 媒体降级纪律

- 图片/文件下载失败**不能**把整条消息静默降级成文字（避免图片说明里的 `/new` 被当命令执行）：飞书 `src/channels/feishu.ts:217-227`、Telegram `src/channels/telegram.ts:293-302`、微信 `src/channels/weixin.ts:645-662` 都是"回一句失败提示 + 丢弃本条"。
- 统一上限：图片 10MB、单消息最多 4 张（`src/channels/channel-image-download.ts:7-8`）、文件 20MB（`:185`）；入站文件总数/累计 20MiB、最多 4 个（`src/engine/file-input.ts:7, 14`）；微信 50MB（`src/channels/weixin.ts:44`）。
- `additionalImageHosts` 只接受精确 DNS 名（拒绝 IP/localhost/后缀规则，最多 16 个，`src/channels/image-host-policy.ts:4-16`），仅 qq/wecom/dingtalk 生效（`src/channels/factory.ts:21-22`）。

### 5.7 启动与重连责任划分（容易踩坑）

- **启动超时在 manager**：`startOne()` 用 `Promise.race` + 30s 超时，超时按启动失败处理并 `stop` 清理（`src/manager.ts:1030-1091`）；启动失败写 `state.lastError = '连接失败，请查看本机日志'`。
- **重连在各适配器内**：QQ 指数退避 3s→60s（`src/channels/qq.ts:221-232`）、Discord/Slack 1/3/5/10/30s（`src/channels/discord.ts:103`、`src/channels/slack.ts:102`）、Telegram 3s（`src/channels/telegram.ts:322`）、微信长轮询失败 5s 重试、登录态连续失效 3 次后清号重扫且每次退避 5 分钟（`src/channels/weixin.ts:599-620`）；飞书与企业微信依赖 SDK 内部重连（`src/channels/feishu.ts:242-246`、`src/channels/wecom.ts:266-268`），钉钉 SDK 显式 `autoReconnect:true`（`src/channels/dingtalk.ts:185`）。
- **manager 只提供手动重连**：`reconnect(accountId)` 会把 `enabled/receiveEnabled` 置真再 `startOne`（`src/manager.ts:857-870`），没有"死掉自动重启"的守护循环。
- **启动是串行的**：`initEnabled()` 依次 `await` 每个账号启动并打点，单渠道慢会拖慢整体 boot（`src/manager.ts:491-510`）。
- **dispose 后禁止再拉起**：`disposed` 标记阻止插件重载时新旧实例并存（`src/manager.ts:250, 1032`）。

---

## 6. 运行时依赖与体积

测量命令：`du -sh ~/.dsh/profiles/web/node_modules/<pkg>`。

| 依赖 | 版本 | 体积 | 被谁用 | 是否懒加载 | 传递依赖 |
|---|---|---|---|---|---|
| `@michengai/dsh-im-connect` 自身 | 1.0.9 | **5.3M**（`lib` 2.5M + `client.js` 228K + `src` ~800K） | — | — | — |
| `@larksuiteoapi/node-sdk` | ^1.36.0 | **29M**（`types` 17M / `lib` 6M / `es` 5.9M） | feishu + lark | 是（`await import` `src/channels/feishu.ts:178`） | axios 2.1M、protobufjs 3.1M、qs、ws 196K、`lodash.identity/merge/pickby` |
| `@wecom/aibot-node-sdk` | ^1.0.7 | 564K | 企业微信 | 是（`src/channels/wecom.ts:261`、`decryptFile` `:20,313`） | axios、eventemitter3、ws |
| `dingtalk-stream` | ^2.1.4 | 68K | 钉钉 | 是（`src/channels/dingtalk.ts:179`） | axios、debug、ws |
| `qrcode` | ^1.5.4 | 232K | 扫码二维码渲染 | 是（`src/channels/qr/render.ts:3`） | dijkstrajs、pngjs、yargs |
| `@tencent-connect/qqbot-connector` | ^1.2.0 | 60K | **仅 QQ 扫码** | **否，静态 import**（`src/channels/qr/qq.ts:2`） | qrcode-terminal |

**关键判断：`package.json` 只声明的这 5 个依赖里，平台 SDK（29M/564K/68K）都是"用哪个平台才动态 import 哪个"，但磁盘占用照样全量存在**。Discord、Slack、Telegram、QQ（消息收发）、微信五个渠道运行时零第三方依赖，全靠 Node 内置 `fetch`/`WebSocket`/`crypto`——这五个是最容易自研/裁剪的部分（`src/channels/discord.ts:381`、`src/channels/slack.ts:2-5`、`src/channels/telegram.ts:163-179`、`src/channels/qq.ts:312-315`、`src/channels/weixin.ts:1-10`）。

砍依赖的三种做法（按代价排序）：
1. **零风险**：不做扫码 → 删 `qrcode`(232K) + `@tencent-connect/qqbot-connector`(60K)，QQ/其余平台改手填凭据（meta `kind` 本来就是 `qr-or-credentials`）。
2. **中风险**：飞书改 HTTP 为主、WebSocket 事件订阅自研（proto 手写或直接用 httpx + 自建 WS 客户端），可省 29M；代价是要自己实现 `im.message.receive_v1` 的解帧与重连，且失去 SDK 的 `EventDispatcher`。
3. **高风险**：企业微信/钉钉如果要保留长连接，`dingtalk-stream`(68K) 与 `@wecom/aibot-node-sdk`(564K) 都自带加解密/鉴权状态机，自研收益低。

---

## 7. MVP 必需 / 可后置 / 依赖能否砍

### 7.1 首批"飞书 + Telegram"最小实现清单

必须有的（缺一不可）：

1. **出站连接骨架**：飞书用 SDK `WSClient`（`src/channels/feishu.ts:242-246`）或等价的"WS 长连接 + 事件分发"；Telegram 用长轮询 + `offset` 持久化（`src/channels/telegram.ts:120, 227-241`）。两者都不需要公网入口。
2. **群聊 @ 判定**：飞书要拿机器人 `open_id` 与 `mentions[]` 比对（`:146-149, 188-192`），否则群消息全丢或全回；Telegram 要处理私聊、reply-to-bot、`@username` 实体三态（`:181-189, 258-261`）。
3. **长度切分**：引擎统一按 `maxMessageLength` 切（`src/engine/gateway.ts:1159`），飞书 4000 / Telegram 4000（`src/channels/feishu.ts:169`、`src/channels/telegram.ts:330`）。MVP 可直接接 `splitText` 的纯文字路径，表格/围栏保结构可后置。
4. **凭据与账号模型**：`ChannelState.config` + 凭据库（`credentialRef()` `src/engine/credentials.ts:59-66`）+ 账号 id 哈希规则（`src/manager.ts:1257-1271`）。至少支持"一平台一账号"，否则后续加号要迁移数据。
5. **"明确拒收才重试"的投递语义**：飞书限流码/Telegram 429 → `DeliveryRejected`；其余按未知处理（`src/channels/feishu.ts:31-42, 273-284`、`src/channels/telegram.ts:170-178`）。这套语义比"失败就重发"重要得多，MVP 就要定下来。
6. **Telegram 的 Webhook 冲突检查**：有 webhook 时直接拒绝启动（`:339-340`），否则长轮询永远拿不到更新。
7. **飞书卡片降级到纯文本**：飞书普通回复默认走交互卡片（`:259-272`），卡片被拒必须能退纯文本，否则长回答直接丢。

可以砍到第二版：流式回复（`beginReply`）、按钮卡片（`sendChoices`）、状态表情（`addStatusReaction`）、打字动画、图片/文件收发、扫码 onboarding、诊断面板、多账号、`/delivery` 补发。

### 7.2 必须后置的能力（第一版不要碰）

| 能力 | 为什么后置 |
|---|---|
| 扫码 onboarding（5 个连接器） | 5 套第三方设备码/轮询协议 + 本机二维码渲染 + 凭据回填时序（第 3 节），且除微信外都支持手填凭据（`src/channels/meta.ts:33-90`） |
| 微信 iLink 渠道 | 仅私聊、单用户白名单、回复条数受限、专号建议（`src/channels/weixin.ts:8, 832`），合规/封号风险最高 |
| 钉钉 AI Card 流式 | 500ms 合帧 + 模板 ID + 卡片回调验签（`src/channels/dingtalk-card.ts:13-14, 66`），且回复强依赖收到的 `sessionWebhook`（`src/channels/dingtalk.ts:358-360`） |
| 企业微信模板卡片 | 旧卡只能在 5 秒事件窗口内更新（`src/channels/wecom.ts:391-398`），交互模型与其他平台不同 |
| 后台补发 + 投递日志 | 需要冷历史读取接口 `sessionController.follow/page`（`src/engine/delivery-history.ts:11-16`），依赖宿主能力 |
| 原生选择卡片 | `ChoiceStore` 的令牌/作用域/过期/收口一整套（`src/engine/choices.ts:16-70`） |
| QQ / Discord / Slack 三平台 | 各有独特前置：QQ 被动 `msg_id` 窗口（`src/channels/qq.ts:478-490`）、Discord Message Content Intent（`:271-272`）、Slack 双令牌 + 线程回复（`src/channels/slack.ts:114-115, 190-200`） |

### 7.3 依赖能不能砍（明确结论）

| 依赖 | MVP（飞书+TG）是否需要 | 结论 |
|---|---|---|
| `@larksuiteoapi/node-sdk` 29M | 需要（否则自己实现飞书 WS + 事件解帧） | **首版保留**；若改飞书 Webhook 回调模式可整包砍掉，但需要公网入口，与本项目"本机跑"冲突 |
| `qrcode` 232K | 不需要 | **可砍**（无扫码） |
| `@tencent-connect/qqbot-connector` 60K | 不需要 | **可砍**；注意它是静态 import（`src/channels/qr/qq.ts:2`），留着即使不用也会进依赖树 |
| `@wecom/aibot-node-sdk` 564K | 不需要 | **可砍**（不做企业微信） |
| `dingtalk-stream` 68K | 不需要 | **可砍**（不做钉钉） |
| Telegram / Discord / Slack / 微信 / QQ 运行时 | Telegram 需要 | **零依赖**（内置 fetch/WebSocket/crypto），无需任何包 |

结论：**"飞书 + Telegram"最小实现的第三方运行时依赖只有 1 个（`@larksuiteoapi/node-sdk`，29M，其中 17M 是 `.d.ts`）**；其余全部是 Node 内置能力。这是整套渠道层里唯一真正重的依赖，也是体积优化的第一目标。

---

## 8. 未验证项 / 需要注意的空白

1. 本次只读源码，**未跑任何渠道**；表中"实际表现"均为代码意图，不是真机验证。
2. 钉钉/QQ/微信三个渠道的 `canDeliverDeferred` 缺失（`src/engine/types.ts:43-44`）导致"无后台补发"是读代码结论，未在真机确认用户体感。
3. `connection-state.ts` 的字符串映射（`src/channels/connection-state.ts:4-14`）是硬编码白名单，新增状态串会静默变 `unknown`；改造时必须同步。
4. 飞书"卡片表格 ≤5"（`src/channels/feishu.ts:14`）来自注释里的平台错误码，未实测。
5. QQ 扫码连接器是唯一**静态 import** 的第三方依赖（`src/channels/qr/qq.ts:2`），裁剪时容易漏掉。
6. `src/channels/discord.ts`、`src/channels/slack.ts`、`src/channels/weixin.ts` 体量都在 800-950 行，本笔记只覆盖契约相关主干；markdown 转换细节在 `qq-markdown.ts`、`slack-markdown.ts`、`dingtalk-card.ts`，另行追溯。
