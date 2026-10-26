# dsh-im-connect Host 内核逆向笔记

> 证据来源：只读镜像 `~/.dsh/profiles/web/node_modules/@michengai/dsh-im-connect/`，版本 **1.0.9**（`package.json` 的 `version`），分析对象是 `src/**/*.ts`（另含编译产物 `lib/*.js`、`client.js` 浏览器端 bundle）。
> 方法：`read` / `grep -n` / `sed -n` 逐文件读取；以下每条结论后面的 `src/xxx.ts:行号` 均为该版本源码中的真实行号。
> 边界：未运行插件、未联网、未读取或打印任何凭据值/token/真实账号 ID。`~/.dsh` 下只读 `src`。
> 术语：**Host** = DSH 主进程（`@deepseek-ai/cordis` 插件容器）；**Adapter** = 单个 IM 渠道连接器（`src/channels/*`）；**Engine** = 与渠道无关的会话/投递内核（`src/engine/*`）；**Manager** = 账号配置与 HTTP 管理面（`src/manager.ts`）。

## 目录

- [0. 结论速览](#0-结论速览)
- [1. 模块 → 职责 → 行数 → 关键导出](#1-模块--职责--行数--关键导出)
- [2. 一条入站消息的完整数据流](#2-一条入站消息的完整数据流)
- [3. 会话映射与重启恢复](#3-会话映射与重启恢复)
- [4. 审批 / 提问 / 命令语义表](#4-审批--提问--命令语义表)
- [5. 并发与投递语义](#5-并发与投递语义)
- [6. HTTP 管理面](#6-http-管理面)
- [7. 设计可借鉴点 / 需要重新设计点 / 坑](#7-设计可借鉴点--需要重新设计点--坑)

---

## 0. 结论速览

1. **分层是「渠道适配器 + 无渠道内核」**：`ChannelAdapter` 只做收发与能力探测（`src/engine/types.ts:34-68`），所有准入、会话、进度、投递逻辑都在 `ImEngine`（`src/engine/gateway.ts:105`）。
2. **会话不是"每聊天一个 DSH 会话"，而是"聊天 → sessionId 的持久化映射表"**：键是 `${channelInstance}:${kind}:${chatId}`（`src/engine/session-id.ts:30-32`），sessionId 形如 `im:<channel>:<kind>:<13位时间戳>:<chatId>`（`src/engine/session-id.ts:37-41`）。DSH 会话头不允许写 `origin=im`，只能靠 id 前缀区分（`src/engine/session-id.ts:1-3`）。
3. **引擎对外只依赖 DSH 的 6 个服务面**：`agents`（create/resume/get）、`sessionController`（prompt/resolveAgent/follow/list/modelCatalog/cancel/rename/fork/create/updateQueue）、`sessionPersistence`、`workspaceRegistry`、`agentPresets`/`permissionPresets`、`fileUploads`/`workspaceFiles`/`sessionController`（导出）。全部用 `ctx.get(name)` 做**可选读取**，缺失即降级而不是崩溃（如 `src/engine/router.ts:297-317`）。
4. **投递成功与否是显式三态**：`delivered` / `rejected`（平台明确拒收，可安全自动补发）/ `unknown`（可能已送达，绝不自动重发）。判据只有 `DeliveryRejected` 一种错误类型（`src/engine/gateway.ts:67-69`、`src/engine/deferred-delivery.ts:184-186`）。
5. **重启恢复是三段式**：`initEnabled()`（拉渠道）→ `attachMappedSessions()`（历史索引 + 剪枝 + 工作区挂载）（`src/index.ts:77`、`src/engine/router.ts:594-606`）；另有独立的交付日志 `deferred-delivery.json`，30s 巡检补发（`src/engine/gateway.ts:159-163`）。

---

## 1. 模块 → 职责 → 行数 → 关键导出

顶层与编排：

| 模块 | 职责 | 行数 | 关键导出 |
|---|---|---:|---|
| `src/index.ts` | Cordis 插件入口：声明 inject、Config、stateDir/日志、构造 Manager、注册 API、串接启动 | 95 | `name`、`inject`、`PluginConfig`、`Config`、`apply`；re-export `CHANNEL_META`/`sessionKeyOf`/`splitText` 等（`src/index.ts:85-95`） |
| `src/manager.ts` | 账号配置模型（v2）、凭证落库、启停、HTTP 路由、白名单/待批准、设置热更新 | 1379 | `API_CLIENT_HEADER`、`readApiJsonBody`、`ChannelState`、`AccountView`、`ChannelView`、`ChannelManager` |
| `src/plugin-updater.ts` | 自更新：版本检查 + 本机同源 POST 安装 + 重启提示 | 520 | `registerPluginUpdater`、`isTrustedUpdateRequest`、`isNewerVersion`、`PLUGIN_UPDATE_HEADER`/`IPC` |

引擎（`src/engine/`）：

| 模块 | 职责 | 行数 | 关键导出 |
|---|---|---:|---|
| `types.ts` | 渠道契约、`ImMessage`、`SendMode`、`EngineConfig` | 85 | `ChannelAdapter`、`ImMessage`、`ImMedia`、`SendMode`、`EngineConfig` |
| `gateway.ts` | 引擎主体：入站分流、合并、注入、事件→回复、投递重试、审批/提问接管、补发 | 1285 | `ImEngine`、`DeliveryOutcome`、`isDefiniteSendFailure` |
| `router.ts` | 聊天↔会话绑定：创建/接续/轮换/换绑/解绑/静音/归档、启动挂载 | 716 | `SessionRouter`、`ChatBinding` |
| `merge.ts` | 手机多段输入合并窗口（`..` 续写 / `!!` 立即 / 超时） | 64 | `SessionMerger`、`stripControlSuffix` |
| `keyed-queue.ts` | 同 key 串行、异 key 并行的异步队列 | 20 | `KeyedSerialQueue` |
| `abort.ts` | 超时/中止组合工具、`sleepWithSignal`、`fileOperation` | 35 | `timeoutSignal`、`isAbortError`、`sleepWithSignal`、`fileOperation` |
| `message-progress.ts` | 原消息状态反应 + typing 租约 + 回合完成判定 | 255 | `MessageProgress`、`ProgressTracker`、`TurnCompletion` |
| `reply-stream.ts` | 增量文本收束成一条可编辑回复（含回合纪元） | 86 | `ReplyStreamHub`、`isAssistantTextDelta` |
| `deferred-delivery.ts` | 交付日志（三态）、冷读恢复、分片续传 | 194 | `DeferredDelivery`、`recoverTurn`、`DeliveryRejected`、`DeliveryUnavailable`、`afterPartialDelivery` |
| `delivery-history.ts` | 用 `sessionController.follow/page` 冷读某请求的最终文字 | 39 | `readDeliveryHistory` |

会话映射 / 标题 / 去重：

| 模块 | 职责 | 行数 | 关键导出 |
|---|---|---:|---|
| `session-id.ts` | sessionId 生成/解析、记录结构、`isTaskSession` 过滤 | 81 | `IM_SESSION_PREFIX`、`SessionRecord`、`sessionKeyOf`、`createImSessionId`、`parseImSessionId` |
| `session-store.ts` | `sessions.json` 映射表：活动键 + `history:<id>` 归档键 | 107 | `SessionMapStore` |
| `session-history.ts` | 历史读取：`inspect()` 冷读优先，回落 `snapshotEvents()` | 38 | `readSessionHistory`、`readLiveSessionHistory` |
| `session-title.ts` | 宿主标题来源校验 + 首条消息兜底标题 | 25 | `readSessionTitle`、`initialSessionTitle` |
| `seen-store.ts` | 消息 ID 去重（2000 条，落 `seen.json`） | 43 | `SeenStore` |
| `workspace-path.ts` | 跨平台路径等价比较 | 9 | `sameWorkspacePath` |

审批 / 提问 / 命令：

| 模块 | 职责 | 行数 | 关键导出 |
|---|---|---:|---|
| `approval.ts` | 工具审批 broker：5 分钟上限、`activate` 后才接受答复 | 81 | `ApprovalBroker`、`APPROVAL_WAIT_MS`、`ApprovalVerdict` |
| `question.ts` | `userQuestions` 接管：多题串行、单选/多选解析、格式渲染 | 234 | `QuestionBroker`、`validUserQuestion`、`formatUserQuestion`、`answerUserQuestion` |
| `choices.ts` | 按钮卡片存取：随机 token、15 分钟、512 上限、按钮只带索引 | 91 | `ChoiceStore`、`Choice` |
| `choice-delivery.ts` | 卡片发送失败分类：`permission-denied`/`rejected`/`delivery-unknown` | 16 | `ChoiceSendError`、`choiceSendError` |
| `command-permissions.ts` | 命令开关（仅按 dm/group）；归一化与校验 | 35 | `CommandPermissions`、`normalizeCommandPermissions`、`canExecuteCommand` |
| `access.ts` | 准入决策：群聊不看白名单、私聊必须白名单 | 34 | `decideAccess`、`canAnswerToolApproval`、`isUserAllowed` |
| `chat-commands.ts` | 全部斜杠命令实现（`/menu` `/new` `/status` `/session` …） | 667 | `ChatCommands`、`chatControlHelp` |
| `command-replies.ts` | 命令回复排版与"接下来可以"导航 | 62 | `oneLine`、`related`、`commandNavigation`、`extensionHelp`、`extensionReply` |
| `command-messages.ts` | 中文文案 → 英文文案的字典（535 行纯数据） | 535 | `commandEnglish` |
| `command-locale.ts` | 从宿主 settings/locale 读语言，`AsyncLocalStorage` 内切换 | 74 | `withReplyLocale`、`replyText`、`notice`、`channelNotice`、`localizeStatus` |
| `assistant-settings.ts` | 模型/工作区/权限归一化（含 `full-access`→`danger-full-access` 迁移） | 44 | `normalizeAssistantModel`、`normalizePermission`、`normalizeWorkspacePath` |
| `agent-options.ts` | 解析会话模型，空值时报错而不是传给 `agents.create` | 26 | `resolveImAgentOptions`、`readHostDefaultModel` |
| `assistant-text.ts` | 从 assistant content 提取可投递正文（可抑制含 tool-call 的中间叙述） | 12 | `assistantText` |

凭据 / 文件 / 状态：

| 模块 | 职责 | 行数 | 关键导出 |
|---|---|---:|---|
| `credentials.ts` | 凭据保险库：优先宿主 `credentials` 服务，否则 0600 `secrets.json` | 67 | `createServiceVault`、`createFileVault`、`credentialRef` |
| `file-input.ts` | 入站文件：走 `fileUploads.uploadStream` 换 `receiptId`，≤4 个/20 MiB | 42 | `filePromptParts`、`FileInputError`、`MAX_INPUT_FILE_BYTES` |
| `image-input.ts` | 入站图片：magic bytes 纠正 MIME 后走 `sessionController.prompt` | 27 | `imagePromptPart`、`imageInputFailure` |
| `file-delivery.ts` | 出站文件：从 tool-call 结果推导被改文件，`workspaceFiles` 读字节后回传 | 185 | `FileDelivery`、`filesForReply`、`toolResultFailed` |
| `session-export.ts` | `/export`：内部 fetch `/api/session.export` 取 ZIP 再发文件 | 51 | `exportSession` |
| `secure-file.ts` | 0600 覆盖写 | 9 | `writePrivateFileSync` |
| `atomic-file.ts` | 同目录临时文件 + fsync + rename；损坏文件备份 | 36 | `writeFileAtomicSync`、`backupCorruptFileSync` |
| `json-state.ts` | 通用 JSON 状态文件（游标等） | 21 | `JsonStateFile` |
| `split.ts` | 长文分片：围栏/表格整体装片、超长拆分补标记 | 285 | `splitText`、`markdownTableOffsets` |
| `file-log.ts` | 串行轮转文件日志，5 MiB、保留一代、0600 | 32 | `createRotatingFileAppender` |
| `quiet-logger.ts` | SDK 日志只放行 warn/error | 23 | `quietSdkLogger` |

渠道侧（本文只在必要处引用）：

| 模块 | 职责 | 行数 |
|---|---|---:|
| `channels/meta.ts` | 9 渠道元数据、字段、卡片顺序 | 129 |
| `channels/factory.ts` | 按平台构造 Adapter，并覆写 `id`/`label` 为账号实例 | 52 |
| `channels/qr/hub.ts` | 扫码配对生命周期 `idle→starting→waiting→scanned→saving→success/expired/failed/cancelled` | 268 |
| `channels/{weixin,wecom,qq,feishu,dingtalk,telegram,discord,slack}.ts` | 各平台收发实现 | 364–948 |

---

## 2. 一条入站消息的完整数据流

以「私聊用户发一条纯文本 → 得到一条回复」为主线，标注每一步的函数与行号。

### 2.1 注册与入口

1. Adapter 在 `manager.startOne()` 中创建并 `engine.register(adapter)`（`src/manager.ts:1040-1056`）。
2. `ImEngine.register()` 把 adapter 存进 `channels`，并 `setMessageHandler(msg => this.enqueue(channelId, msg))`（`src/engine/gateway.ts:283-286`）。所以**渠道回调永远先进队列，不进业务逻辑**。

### 2.2 准入与串行排队

3. `enqueue()`（`src/engine/gateway.ts:338-352`）：
   - 队列 key = `${channelId}:${msg.chatId}`（`:339`），即**同一账号同一聊天严格串行，不同聊天并行**。
   - **绕过队列的两个例外**（`:342-345`）：当前有命令作用域时，`/stop` 直接处理；当前有未完成审批/提问且消息不以 `/` 开头时直接处理。目的写在注释里：避免"等待交互的命令"把停止和审批答复堵死。
4. `handleInbound()`（`:389-511`）：
   - 去重：`seen.has(channelId:messageId)` 则丢弃，**先写入再处理**（`:393-394`），因此处理崩溃也不会重复执行。
   - 准入：`decideAccess({userAllowed, kind, addressed})`（`:395-399`）→ 群聊只有 `addressed === false` 才 ignore（`src/engine/access.ts:22-24`），私聊必须通过 `isAuthorized()`。
   - `isAuthorized()`（`:373-379`）：账号设置 `privateAccess === 'all'` 时只要有 userId 就放行；否则 `channel.authorizes()` 返回 `false` 硬拒、`true` 放行、`undefined` 交给 `extraAllow` 白名单集合。
   - 被拒：私聊先尝试按审批答复处理（避免"没批准但想批审批"死锁，`:403`），再发提示（`:381-387`）。
5. `deny` 路径会调用 `onUnauthorized` 回调 → Manager 的 `requestAuthorization()` 把用户写入 `channels.json` 的 `pending`（`src/manager.ts:269-272`、`1347-1356`），供设置页人工批准（`approve()` `src/manager.ts:1319-1330`，同时 `engine.addAllowed()`）。

### 2.3 分流：卡片 → 命令 → 提问 → 审批 → 合并

6. 先做**交付补发巡检**：除 `/delivery` 指令外，每条入站消息都顺带触发 `recoverDeliveries(channel, msg)`（`:407`、`:534-549`）。
7. 卡片解析：`choices.resolve(channelId, msg, binding?.sessionId, allowNumber)`（`:411`）。返回 `''` 表示"有 token 但不匹配/已失效"，直接回提示；返回 `#question:<i>` 表示多选切换，就地重渲染问题卡片（`:416-426`）；返回普通字符串则**覆盖 text** 继续走（`:427`）。
8. 斜杠命令（`:428-449`）：
   - 命令权限闸门 `canExecuteCommand(...)`（`:429-432`）——注意它**只按 dm/group 开关判断，不看用户**（`src/engine/command-permissions.ts:32-35`）。
   - `/stop` 先取消合并窗口（`:435`）；有未完成合并时，其它命令被拒并提示等待（`:436-439`）。
   - 未完成提问/审批时 `/new` `/clear` 被拒（`:440-445`）。
   - `handleCommand()`（`:573-587`）为每个 `channelId:chatId` 维护一个 `AbortController`，`/stop` 会先 abort 正在跑的命令。
9. 提问答复（`:450-486`）：只允许发起者回答（`:451-455`）；必须是纯文字（`:456-459`）；`questions.answer()` 返回 `waitingPresentation` 时提示"详情还在发送"；`next` 存在则发下一题并用 `retryInteraction` 重试一次，失败/中止则 `questions.cancel()`（`:468-484`）。
10. 审批答复（`:487-491` → `answerApproval()` `:678-699`）：词语表 `批准/同意/yes/y/allow` 与 `拒绝/不同意/no/n/reject/deny`（`:671-676`）；群里只有发起者能批（`:684-690`）；`isReady()` 未就绪时提示稍后（`:691-694`）。
11. 媒体消息**直接注入、不进合并窗口**（`:492-495`）；`channel.skipMerge === true` 的渠道（如企业微信回调）也直接注入（`:497-500`）。
12. 合并窗口（`:501-506`）：把原消息 push 进 `mergedMessages`，`merger.ingest(key, text)`；若返回 `flushed` 则把**合并后的文本**和**全部来源消息**一起注入（`takeMergedMessages()` `:589-593`）。超时 flush 的回调里同样走 `inject()`，但必须自带 catch，因为不在请求链路里（`:172-185`）。

### 2.4 注入 DSH 会话

13. `inject()`（`:595-659`）：
   - 取/建 channel 级 `inputScope`（`:597-599`），渠道停用或改模型时整体 abort。
   - `sendMode` 从账号配置解析（`:601`）；`queue` → 状态先显示 `queued`，`steer` → 直接 `processing`（`:602`）。
   - 标题：首条消息兜底标题 → 用户名 → chatId（`:609-610`），随后 `router.getOrCreate()`（`:611`），首条消息标题以 `titleSource='message'` 写入（`:612`）。
   - 组装 content：文本、图片（`imagePromptPart`，magic bytes 纠正 MIME）、语音转写、附件路径、文件（`filePromptParts` 上传换 `receiptId`）（`:613-621`）。
   - 记录 actor、消息 ID；`streams.reset(streamKey)` 清上一回合残留（`:623-625`）。
   - `requestId = randomUUID()`（`:627`）→ `deferred.begin(requestId, sessionId, channelId, msg)` 落交付日志（`:628`、`src/engine/deferred-delivery.ts:77-85`）→ `progress.begin()` 返回失败清理闭包（`:629`）。
   - 含图片/文件：走 Chat 公共准入 `sessionController.prompt({requestId, sessionId, mode, content}, signal)`（`:630-640`），因为需要会话级模型选择与附件持久化；纯文本：`router.followup(binding, message, sendMode)`（`:641-649`）。
   - 失败：`deferred.reject(requestId, !submitted)`（未提交才算"明确未送达"）+ 进度置 error + 异常上抛由 `handleInbound` catch 转用户提示（`:652-657`、`:507-510`）；`finally` 未接受则全部标记 `cancelled`（`:658`）。

### 2.5 输出侧：事件 → 消息

14. 引擎在构造时订阅全局事件（`:186-237`）：`agent/inbox/{inserted,claimed,discarded}`、`session/event`、`agent/assistant-stream`、`session/disposed`、`api-session/removed`、`approval/request`（`prepend`）、`user-questions/request`（`prepend`）、`internal/service`。
15. `onSessionEvent()`（`:970-997`）：
   - `turn/start` 记录当前回合号（LRU 上限 1024，`:973`）。
   - `user/message` → `deferred.claim(sessionId, turn, rpcId)` 把交付记录与真实回合关联（`:976`）；`inbox claimed` 事件同样 claim（`:191-194`）。
   - 若该回合已被冷读路径处理过（`deferred.coldTurn`）则跳过实时渲染（`:978`）。
   - 绑定失效/渠道不可补发 → 该回合剩余记录置 `blocked` 并跳过助手消息投递（`:980-985`）。
   - `assistant/message` + `surfaceOp==='append'` 时把投递结果挂到 `progress.delivery()`，供回合结束统计（`:990-995`）。
16. `processSessionEvent()`（`:999-1105`）：
   - `session/title` 只同步标题（`:1007-1011`）；静音会话保留登记但**不投递任何输出**（`:1013`）。
   - `assistant/chunk` 且渠道有 `beginReply`：走 `ReplyStreamHub.onTextDelta()` 编辑同一条消息（`:1025-1033`），失败自兜底（不在请求链路）。
   - `turn/end` 且 `reason.kind === 'error'`：发失败提示；有流则复用流收口，并仅在确已送达时 `markDelivered`（`:1034-1053`）。
   - `assistant/message`：`assistantText()` 提取正文，`undefined` 表示主动抑制（含 tool-call 的中间叙述，`:1057-1061`）；`streams.take()` 拿流并收口；流收口抛错则**标记 delivered 但 outcome.ok=false**（请求可能已到达，绝不能自动重发，`:1070-1081`）；无流则 `deliver()`（`:1089-1097`）；`finally` 里再跑 `fileDelivery.deliver()` 回传本回合改动的文件（`:1098-1103`）。
17. 回合结束收口：`ProgressTracker.event()` 在 `turn/end` 汇总 `deliveries`，得出 `success | empty | error | delivery-failed`，回调 `notifyCompletion()`（`src/engine/message-progress.ts:128-156`、`src/engine/gateway.ts:1108-1151`）。只有异常状态才追加提示，正常交付保持安静（`:1109`）。同时 `onSettled` → `deferred.complete(sessionId, turn, delivered, rejected)` 决定 `sent` / `ready`（`src/engine/deferred-delivery.ts:117-124`）。

### 2.6 分片与重试

18. `deliver()`（`:1154-1173`）：按 `channel.maxMessageLength` 调 `splitText()` 分片（`src/engine/split.ts:249-285`），**整条回复共享 30s 重试预算**（`SEND_RETRY_BUDGET_MS` `:41`），逐片 `sendChunk()`。
19. `sendChunk()`（`:1180-1199`）：退避表 `[0, 1s, 3s, 8s, 20s]`（`:35`）；**只有 `isDefiniteSendFailure()`（即 `DeliveryRejected`）才重试**，其它错误立即返回（结果不明）；等待用 `sleepWithSignal(delay, recoveryScope.signal)`，插件卸载时立即结束（`:1187`）。
20. `deliver()` 结尾：一片都没送到、且每次都是"明确拒收"时置 `outcome.definite = true`（`:1171`）——这是唯一允许自动补发的条件。

### 2.7 交付日志与补发

21. 日志文件 `deferred-delivery.json`，`{version:1, entries:[...]}`，0600 写入（`src/engine/deferred-delivery.ts:70`）；加载时校验字段、`sending` 一律改 `unknown`（`:62`）；容量 1000 条、保留 7 天（`:79-81`）。
22. 状态机：`waiting`（已提交未发送）→ `ready`（待补发）→ `sending` → `sent`；失败分支 `unknown`（送达未知）/`rejected`（明确未送达）/`blocked`（绑定或权限变了）/`expired`。
23. 自动补发只处理 `waiting`/`ready`（`src/engine/gateway.ts:538`），每轮最多 20 条、带游标轮转（`:539-541`）；由 30s 定时器（`:161`）和每条入站消息共同驱动（`:407`）。
24. 单条恢复 `recoverDelivery()`（`:520-532`）：用 `readDeliveryHistory()` 冷读历史（`src/engine/delivery-history.ts:16-37`：`follow` 拿快照，最多向前翻 20 页/20000 条），只取"该 requestId 所在回合、未被 interrupted 的 assistant 文本"（`recoverTurn()` `src/engine/deferred-delivery.ts:16-40`）；**绝不重放工具、不重新执行任务**。
25. 补发前必须 `validDelivery()`（`:513-518`）：渠道在、绑定仍是原会话、准入仍通过。分片续传用 `parts` + `offset`，交给平台时逐片推进（`src/engine/deferred-delivery.ts:158-173`）；同会话同回合已有 `sent/unknown/sending` 记录时**不重复补发**（`:156-157`）。
26. `/delivery` 命令（`:551-571`）列出最近 10 条及中文状态；`/delivery retry <id>` 是**唯一**能把 `unknown`/`blocked` 重新尝试的路径（`src/engine/deferred-delivery.ts:143`），提示语明确写"送达未知的结果可能重复"。

---

## 3. 会话映射与重启恢复

### 3.1 三种键，别混用

| 键 | 形态 | 用途 | 证据 |
|---|---|---|---|
| 队列/命令/合并键 | `${channelInstance}:${chatId}` 或 `${channelInstance}:${kind}:${chatId}` | 运行时串行与合并域 | `src/engine/gateway.ts:339`、`:434`、`:501` |
| 映射键 `sessionKey` | `${channelInstance}:${kind}:${chatId}` | `sessions.json` 中的活动绑定 | `src/engine/session-id.ts:30-32` |
| 归档键 | `history:${sessionId}` | 同一文件里的历史记录 | `src/engine/session-store.ts:40-55` |

`SessionRecord` 字段：`adopted`（网页已有会话被接入，恢复时不套用机器人默认配置）、`muted`（静音）、`detached`（解除投递）、`agentPreset`、`cwd`（创建时工作区，轮换不跟随默认值漂移）、`title`/`titleSource`（`pending|message|host|user`）、`updatedAt`（`src/engine/session-id.ts:10-28`）。

### 3.2 sessionId 格式与解析

- 生成：`im:${channel}:${kind}:${stamp}:${chatId}`，`stamp` 单调递增避免同毫秒撞号（`src/engine/session-id.ts:34-41`）。
- 解析：按前两个 `:` 切 channel/kind；若剩余部分第一段是 13 位以上纯数字则视作时间戳剥离；最后校验渠道实例名（`CHANNEL_IDS` 前缀 + `[a-z0-9_-]+`）（`src/engine/session-id.ts:50-67`）。解析失败 = 不是 IM 会话，`recoverHistory()` 直接跳过（`src/engine/router.ts:625-626`）。
- `isTaskSession()` 同时排除 `origin=subagent` 与 `im:` 前缀（`src/engine/session-id.ts:74-80`），用于"任务列表"视图。

### 3.3 映射表持久化细节

- `upsert()` 换绑时把旧记录**降级**到 `history:<oldSessionId>` 并只做一次 `.before-history.json` 备份（`src/engine/session-store.ts:35-46`、`:97-106`）。这样"一个聊天只保留一个活动绑定，但历史都查得到"。
- 所有写入都是 `writeFileAtomicSync`（`src/engine/atomic-file.ts:6-27`）；损坏时先 `rename` 成 `.corrupt-<时间>-<pid>` 再回落空表（`:30-36`），**不允许直接覆盖唯一副本**——`manager.load()` 里甚至为此在备份失败时抛错拒绝启动（`src/manager.ts:1154-1163`）。
- 标题优先级：`message` 只能写"pending 或空标题"的记录；`host` 不能覆盖 `user`（`src/engine/router.ts:267-282`）。宿主标题只接受 `source.kind ∈ {user, provider, fallback}`（`src/engine/session-title.ts:4-11`）。

### 3.4 重启恢复序列

```
apply()                                    src/index.ts:74-82
 ├─ manager.registerApi(ctx)                src/manager.ts:512
 └─ manager.initEnabled()                   src/manager.ts:491-510
     ├─ migrateLegacyWeixinToken()          明文 token → 凭据服务
     ├─ clearUnsupportedReasoningEfforts()  清掉模型已不支持的推理等级
     └─ 逐账号 channelOperations.run(startOne)   30s 启动超时
 └─ .then(() => attachMappedSessions())     src/manager.ts:486-489 → gateway:279 → router:594-606
     ├─ recoverHistory()                    扫 sessionPersistence.list() → saveHistory()
     ├─ pruneMissingSessions()              宿主已删除的映射剪掉
     └─ 逐条 attachWorkspace()              让会话在网页工作区可见
```

要点：

- `initEnabled()` 与 `attachMappedSessions()` 是**串行链式**的，渠道起不来不会阻塞映射恢复，但映射恢复一定在渠道启动之后（`src/index.ts:77`）。
- `disposed` 标志在两处都提前 return（`src/manager.ts:487`、`:492`、`:500`），避免插件重载时新旧双实例并存（注释在 `src/manager.ts:249-250`）。
- `recoverHistory()` 依赖 `sessionPersistence.list()`：不可用时直接 return，剪枝也整体跳过（`src/engine/router.ts:297-317`）——**"拿不到全量列表就绝不删索引"**。
- `attachMappedSessions()` 对 `adopted` 与已归档会话跳过挂载（`src/engine/router.ts:602`）。
- 恢复单个会话时：`adopted` → `sessionController.resolveAgent()`；活 agent → 同步标题 + 挂工作区；否则 `agents.resume({resumeSessionId, agentOptions, setup})`（`src/engine/router.ts:506-552`）。
- 插件重载会触发 `session/disposed`；路由器用 `reloadDisposed` 集合区分"重载卸载"与"用户删除"，只有可靠确认日志不存在才清理索引（`src/engine/router.ts:343-362`、`:394-407`）。

### 3.5 轮换 / 接续 / 解绑 / 静音

| 操作 | 语义 | 证据 |
|---|---|---|
| `/new`、`/workspace` | `rotate()`：先建新会话成功，再把旧句柄挪进 `historical`，然后解除本聊天对其它会话的登记 | `src/engine/router.ts:203-220` |
| `/session <id>` | `bind()`：`adopted=true`，保留旧历史与运行句柄；已被别的聊天占用则抛 `im/session-in-use` | `src/engine/router.ts:249-265` |
| `/unbind` | `unbindSession()`：标记 `detached`，live 挪进 historical，并通知引擎重置该聊天的回复流 | `src/engine/router.ts:126-141` |
| `/mute` `/unmute` | 只影响是否投递输出，登记保留 | `src/engine/router.ts:154-166`、`src/engine/gateway.ts:1013` |
| 归档 | 命中 `workspaceRegistry.archivedSessionIds` 时自动轮换，不报错 | `src/engine/router.ts:176-187`、`:638-646` |

---

## 4. 审批 / 提问 / 命令语义表

### 4.1 工具审批（`approval/request`）

| 维度 | 语义 | 证据 |
|---|---|---|
| 接管条件 | `sessionId` 存在**且有 IM 绑定**，否则原样 `next()` 交回宿主 | `src/engine/gateway.ts:708-712` |
| 等待上限 | 5 分钟（`APPROVAL_WAIT_MS`），超时按**取消**处理，不按"用户拒绝" | `src/engine/approval.ts:4`、`src/engine/gateway.ts:744-754` |
| 两段式 | `wait()` 先挂起 → 卡片/文字**送达成功后**才 `activate()`，此前收到的答复会被拒 | `src/engine/approval.ts:53-69`、`src/engine/gateway.ts:726-743` |
| 一次性令牌 | `broker.token()` 在发送前后比对，防"旧卡片批准新审批" | `src/engine/gateway.ts:728-733` |
| 答复来源 | 文字关键词或卡片按钮（批准一次/拒绝） | `src/engine/gateway.ts:671-676`、`:731` |
| 群聊限制 | 只有当前任务发起者能批；发起者未知时不限制 | `src/engine/gateway.ts:684-690` |
| 提示内容 | 从会话历史里找 `tool/call`（含 `tool/code-dispatch-start` 的 `subCallId`），参数 ≤6000 字符才展示，否则明说"参数暂时无法读取" | `src/engine/gateway.ts:936-968` |
| 返回值 | 新契约 `'allowed-once'/'rejected'/'cancelled'`；旧契约 `{behavior}` | `src/engine/gateway.ts:709-750` |
| 串行 | 同会话的人机交互共用一条 `interactionQueues` 链，`runInteraction()` 保证不会并发两个交互 | `src/engine/gateway.ts:892-934` |

### 4.2 用户提问（`user-questions/request`）

| 维度 | 语义 | 证据 |
|---|---|---|
| 接管条件 | 同审批：必须有 IM 绑定；`questions` 非法直接抛错（不在 IM 里装作问过） | `src/engine/gateway.ts:762-770` |
| 新版入口 | 宿主事件 `user-questions/request`（`prepend`） | `src/engine/gateway.ts:226-230` |
| 旧版入口 | 直接装饰 `userQuestions` 服务的 `ask`，用 `Symbol` 标记防重复包裹，失败时指数退避重试（≤8 次，间隔上限 2s） | `src/engine/gateway.ts:832-886` |
| 多题 | 一次请求含多题，逐题串行；答完一题发下一题，发送失败则 cancel | `src/engine/question.ts:197-216`、`src/engine/gateway.ts:468-484` |
| 单选 | 序号或标签文本，或直接自由输入 | `src/engine/question.ts:118-129` |
| 多选 | `1,3` / `1，3` / `1、3` / 换行 分隔；同时允许混合自定义文本 | `src/engine/question.ts:131-148` |
| 卡片 | 多选按钮值 `#question:<i>`（切换勾选），另有"提交所选"把选中序号拼成 `1,3` | `src/engine/gateway.ts:1215-1220` |
| 就绪门控 | `activate()` 之前收到的答案回 `waitingPresentation`，提示"详情仍在发送" | `src/engine/question.ts:197-201`、`src/engine/gateway.ts:460-467` |
| 取消 | 宿主 AbortSignal 或会话销毁 → `reject`（不是 resolve 空答案） | `src/engine/question.ts:218-225` |

### 4.3 命令清单（`src/engine/chat-commands.ts`）

| 命令 | 语义要点 | 证据 |
|---|---|---|
| `/menu`(`/m`) `[section] [page]` | 带按钮的分页菜单；section ∈ sessions/workspaces/models/presets/reasoning；按 `channel.choiceLimits.maxButtons` 动态算容量 | `:228-306` |
| `/help` | 内置帮助 + 宿主 `commands.list()` 扩展命令（去重） | `:312-328` |
| `/new` `/clear` | 轮换新会话；有未完成交互或运行中任务时先拦 | `:329-334`、`:440-445` |
| `/sessions` `/session <n\|id>` | 列表分页 10 条/页；切走前校验归档、工作区归属唯一、目标不在运行 | `:335-371` |
| `/unbind` `/mute` `/unmute` | 解除登记 / 静音 / 恢复 | `:372-407` |
| `/workspaces` `/workspace <n\|path>` | 只能选网页已登记工作区，否者报错 | `:408-426` |
| `/models` `/model` `/reasoning` `/presets` `/preset` | 走 `sessionController.modelCatalog/selectModel`、`agentPresets.remoteExportList`；序号 15 分钟有效 | `:427-482`、`:608-644` |
| `/status` `/current` | 并行查 list + snapshot，附加 Agent 预设/权限/目标/队列数 | `:502-543` |
| `/stop` | `sessionController.cancel`；冷会话明确空闲时不激活它 | `:544-566` |
| `/steer <text>` | `sessionController.prompt({mode:'steer'})` | `:567-572` |
| `/rename` `/fork` | 改名 / 分叉并换绑；分叉失败保留原绑定 | `:573-607` |
| `/queue` | 读 `sessionController.control` 的队列；`/queue remove\|steer\|edit <id>` | `:486-501` |
| `/history` | 快照里最近 user/assistant 文本（非完整历史） | `:645-653` |
| `/export` | 内部 fetch `/api/session.export` 取 ZIP，≤32 MiB，120s 超时 | `:307-311`、`src/engine/session-export.ts:6-51` |
| `/delivery` | 交付记录与手动补发 | `src/engine/gateway.ts:551-571` |
| 其它 | 未内置的命令交给宿主 `commands.execute(agent, text, images, signal)` | `:654-665` |

命令层的两个横切语义：

- **导航按钮只放查询/选择入口**，不把 `/stop` `/clear` 做成通用快捷按钮（`src/engine/command-replies.ts:11-33`）。
- **附加查询有 800ms 独立超时且失败降级**，不能把已完成的操作改报失败（`src/engine/chat-commands.ts:187-197`）。

### 4.4 三类权限互相独立

| 权限 | 管什么 | 配置位置 | 证据 |
|---|---|---|---|
| 准入（allowlist / `privateAccess`） | 谁能驱动机器人 | `channels.json` 的 `allowlist`/`pending`/账号 `privateAccess` | `src/manager.ts:209-219`、`:1319-1356` |
| 命令权限 | 哪个聊天类型能用斜杠命令 | 账号 `commandPermissions.dm/group.enabled`；**`users` 数组只做格式兼容，不参与判断** | `src/engine/command-permissions.ts:32-35` |
| 工具审批 | 单次工具调用是否放行 | DSH 宿主审批链路 | `src/engine/approval.ts`、`src/engine/gateway.ts:701-756` |

---

## 5. 并发与投递语义

### 5.1 五级串行域

| 层级 | key | 实现 | 目的 |
|---|---|---|---|
| 入站消息 | `channel:chatId` | `Map<string, Promise>`（`gateway.ts:124`、`:346-351`） | 同聊天消息严格有序 |
| 路由操作 | `channelInstance` | `KeyedSerialQueue`（`router.ts:64`） | 创建/接续/轮换/换绑不能并发改映射 |
| 账号操作 | `accountId` | `KeyedSerialQueue`（`manager.ts:247`） | 启停/改配置/诊断不打架 |
| 人机交互 | `sessionId` | `interactionQueues`（`gateway.ts:125`、`892-934`） | 审批与提问不能同时抢屏 |
| 文件/补发 | `sessionId` | `KeyedSerialQueue`（`file-delivery.ts:78`、`deferred-delivery.ts:44`） | 同会话文件与补发有序 |

### 5.2 合并窗口（`src/engine/merge.ts`）

- 后缀控制符：`..` = 续写（缓冲，不立即提交）；`!!` = 立即提交；`stripControlSuffix()` 先剥控制符再判断（`:9-13`）。
- `ingest()` 语义（`:23-38`）：`continue` → 写入/追加缓冲并重置定时器；已有缓冲 → 立即合并返回 `flushed`；`commit` → 直接返回；否则开窗缓冲。
- 窗口时长 = `engineConfig.mergeTimeoutSecs`（默认 5s，`src/index.ts:40`、`:67`）→ `new SessionMerger(secs * 1000, ...)`（`src/engine/gateway.ts:172`）。
- 定时器 `unref()`，不阻止进程退出（`src/engine/merge.ts:54`）。
- 合并期间收到斜杠命令会被拒绝并提示"上一条消息正在合并"（`src/engine/gateway.ts:436-439`），`/stop` 例外（`:435`）。

### 5.3 `steer` 与 `queue`

- 两档语义定义在类型注释里：`queue` 等当前任务结束；`steer` 在**下一步边界**注入运行中的任务（`src/engine/types.ts:70-74`）。
- 配置归一化：只认 `'steer'`，其余一律 `'queue'`（`src/manager.ts:30-33`），保证旧配置语义不漂移。
- 注入实现：`agent.steer()` 存在才用，否则**静默退回** `followup()`（`src/engine/router.ts:368-377`）——旧宿主不会丢消息。
- 进度语义：`steer` 不显示"排队中"，直接 `processing`（`src/engine/gateway.ts:600-602`）。

### 5.4 中断

| 触发 | 效果 | 证据 |
|---|---|---|
| `/stop` | 先 abort 该聊天正在执行的命令作用域，再交宿主 cancel | `src/engine/gateway.ts:575`、`chat-commands.ts:544-566` |
| 账号停用/改模型/改工作区/改权限 | `cancelInputs()`：`deferred.block(channel)` + 清卡片 + 取消进度 + 取消合并 + abort 命令 + abort 输入作用域 | `src/engine/gateway.ts:661-669`、`:259-277` |
| 会话销毁 | `cancelSessionInteractions()`：进度、交付、观察回合、审批、提问、actor、消息 ID 全清 | `src/engine/gateway.ts:359-371`、`:207-212` |
| 插件卸载 | `dispose()` 顺序：定时器 → recoveryScope → 卡片/进度/命令/输入 → 事件退订 → 文件/审批/提问/合并 → 路由 | `src/engine/gateway.ts:317-336` |
| 卸载会话句柄超时 | 10s 后放弃并只记日志，避免卸载被卡死 | `src/engine/router.ts:13`、`:409-426` |

### 5.5 投递三态与"绝不重复"

```
平台明确拒收(DeliveryRejected) ──退避重试[0,1,3,8,20]s──> 仍失败且一片未送达 → definite=true → 自动补发(ready)
结果不明(超时/网络/本地异常)  ──不重试──────────────────> unknown → 只等用户 /delivery retry
已送达                        ──> sent / markDelivered，后续同回合消息判重丢弃
```

- 判定函数只有一处：`isDefiniteSendFailure()`（`src/engine/gateway.ts:67-69`）。
- 渠道若内部多片发送且已有片送达再被拒，必须用 `afterPartialDelivery()` 把它降级成普通错误（`src/engine/deferred-delivery.ts:188-194`），否则整条重发会重复。
- 卡片同理：`choiceSendError()` 把 401/403 → `permission-denied`、其它 4xx（除 408）→ `rejected`、其余 → `delivery-unknown`；`delivery-unknown` 时**不自动重发卡片**，只回复"状态未知，可 /menu 重试"（`src/engine/choice-delivery.ts:9-15`、`src/engine/choices.ts:63-67`）。
- 流式收口失败也按"可能已送达"处理：`markDelivered()` 后不再自动补一份（`src/engine/gateway.ts:1073-1081`）。

### 5.6 状态反馈

- `MessageProgress` 给原消息加 reaction：`⏳排队中 / 🤔思考中 / ⏳等待确认 / ✅已完成 / ✅已结束 / ❌处理失败 / 🚫已取消`（`src/engine/message-progress.ts:58-61`）。
- 每次更新独立 2s 超时，失败只记日志、不阻塞正文（`:21-25`）；30 分钟后自动 `cleared`（`:16`）。
- typing 按 `(adapter, chatId)` 引用计数，多个任务共享一个定时器，旧任务结束不会停掉新任务（`:215-255`）。

### 5.7 分片与降级

- `splitText()` 把文本切成 `prose / fence / table` 三类块：围栏与表格**整体装片**，超长时拆正文并给每片补围栏标记、每片重复表头（`src/engine/split.ts:104-217`）。
- 序号前缀 `（i/n）` 只加在纯文字片开头，围栏/表格片不加（`:277-284`），否则会破坏 Markdown 结构。
- 交互提示（审批/提问）走另一条路径 `deliverInteraction()`：**任一分片失败或取消都不能继续收集决定**（`src/engine/gateway.ts:1250-1277`），发送失败只重试一次（`:1243-1248`）。

---

## 6. HTTP 管理面

### 6.1 注册与鉴权

- 前缀路由 `/api/dsh-im-connect`，`kind: 'prefix'`（`src/manager.ts:727-731`）。
- **鉴权委托给宿主**：必须能拿到 `ctx.get('connection').requestRejection`，拿不到直接 503 并提示升级宿主（`:734-745`）。
- 写请求额外要求 `x-dsh-im-connect-client: 1` + `content-type: application/json`，否则 403/415（`:72-85`、`:746-747`）。
- 请求体累计后一次性 UTF-8 解码（避免多字节字符跨 chunk 被破坏），上限 1 MiB，超限等 `end` 后回 413 而不掐断连接（`:87-130`）。

### 6.2 路由表

| 方法 | 路径 | 用途 | 证据 |
|---|---|---|---|
| GET | `/assistant` | 当前模型/工作区/权限 + 权限选项 + Agent 预设 + 模型目录 | `:549-561` |
| POST | `/assistant` | 全局设置模型/工作区/权限 | `:563-568` |
| GET | `/channels` | 渠道树 + 会话分组 + 待批准 + assistant | `:539-545`、`:602-604` |
| GET | `/channels/:id/qr/status` | 扫码配对状态 | `:611-613` |
| POST | `/channels/:id/qr/{start,refresh,cancel}` | 发起/刷新/取消扫码 | `:617-634` |
| POST | `/channels/:id/{connect,receive,disconnect,remove}` | 账号生命周期 | `:641-659` |
| POST | `/channels/:id/{approve,deny}` | 按渠道批准/拒绝（仅单账号渠道可解析） | `:661-670` |
| POST | `/accounts/:id/settings` | 改账号配置（模型/预设/工作区/权限/命令权限/发送方式/备注） | `:679-683` |
| POST | `/accounts/:id/{receive,reconnect,check,remove}` | 停/启接收、重连、诊断、删除 | `:684-703` |
| POST | `/accounts/:id/{approve,deny}` | 按账号批准/拒绝 | `:704-710` |
| POST | `/sessions/:sid/{rename,remove,cleanup-missing,ensure}` | 会话标题/清理/补挂载 | `:572-600` |
| GET/HEAD/POST | `/api/michengai/dsh-im-connect/update` | 自更新（另一条 exact 路由） | `src/index.ts:44-48`、`src/plugin-updater.ts:488-519` |

错误统一为 `{ok:false,error}`，未知路由 404、方法不符 405、内部异常 500 并落日志，避免连接悬死（`:569`、`:714-724`）。

### 6.3 自更新

- 信任判定：`x-michengai-plugin-update: 1` + 本机回环地址 + `sec-fetch-site` 非 `same-origin` 拒绝 + Host/Origin 必须同为回环（`src/plugin-updater.ts:45-61`）。
- 安装走桌面 pnpm / 包管理器 / `pluginManager.installBundle` / CLI 子进程四条路径，10 分钟超时，成功后写 `minimumReleaseAge` 排除项（`:419-476`）。
- 安装中并发请求回 409；响应带 `restartRequired`/`autoReload`，必要时向父进程发 IPC `apply-plugin-updates`（`:504-513`）。

### 6.4 设置热更新语义（`updateAccount()`）

| 变更 | 副作用 | 证据 |
|---|---|---|
| `agentPreset` 变更 | 该账号下**没有显式预设**、未 adopted 的旧记录补写旧预设，避免历史会话漂移 | `src/manager.ts:789-795` |
| 预设或工作区变更 | `resetSessions = true`：卸载句柄 + 只保留映射（`retain`），下次消息新建会话 | `:796`、`src/engine/router.ts:383-392` |
| 模型/权限变更 | 只卸载句柄（`reloadChannel`），下次接续时按新配置 resume | `:796-811` |
| 发送方式 | 按注入时读取，不重载会话 | `:808-809` |

---

## 7. 设计可借鉴点 / 需要重新设计点 / 坑

### 7.1 值得借鉴（建议 @ponydev/dsh-im 直接吸收）

1. **"渠道契约最小化 + 能力探测"**：`ChannelAdapter` 只有 `send`/`start`/`stop`/`setMessageHandler`/`status` 是必需的，其余（`sendChoices`、`sendFile`、`beginReply`、`addStatusReaction`、`canDeliverDeferred`、`skipMerge`、`authorizes`）全部 optional，能力缺失自动降级（`src/engine/types.ts:34-68`）。新增平台不需要动内核。
2. **投递三态而不是 boolean**：`delivered / rejected / unknown` 让"自动补发"有了严格前提，`outcome.definite` 只在"一片没送到且全部明确拒收"时为真（`src/engine/gateway.ts:44-69`、`:1154-1173`）。这是整个插件最值得抄的设计。
3. **交付日志做成可续传的 journal**：`parts` + `offset` + 7 天 TTL + 1000 条上限 + 0600（`src/engine/deferred-delivery.ts:8-12`、`:70-85`、`:158-173`）。重启后能续发，而不是"要么全丢要么重发"。
4. **两段式交互就绪（wait → activate）**：先挂起等待，卡片送达成功后才允许答复，配合一次性令牌防串台（`src/engine/approval.ts:53-69`、`src/engine/gateway.ts:726-743`）。IM 场景下网络慢，"先发后答"的竞态几乎必然发生。
5. **`sessionKey = channel:kind:chatId` + `history:<id>` 双键**：一个聊天只保留一个活动绑定，历史不丢（`src/engine/session-store.ts:35-55`）。
6. **"拿不到全量列表就绝不删索引"**：`knownSessionIds()` 在 `sessionPersistence` 缺失时返回 `undefined`，所有剪枝/清理逻辑据此跳过（`src/engine/router.ts:297-317`、`:452-464`）。比"列表为空就当没会话"安全得多。
7. **可选服务读取统一走 `ctx.get(name)` + try/catch**：未 inject 时直接访问属性会让 Cordis 把宿主打挂（注释就写在 `src/engine/router.ts:299`）。
8. **命令层横切保护**：命令作用域可被 `/stop` 打断（`gateway.ts:573-587`）；附加查询 800ms 独立超时且失败降级（`chat-commands.ts:187-197`）；导航按钮只放查询入口（`command-replies.ts:11-33`）。
9. **`ReplyStreamHub` 的"回合纪元"**：`reset()` 自增 generation，迟到的旧回合增量据此丢弃，不会把旧内容拼进新卡片（`src/engine/reply-stream.ts:17`、`:25-45`、`:74-84`）。
10. **原子写 + 损坏备份**：`writeFileAtomicSync` 同目录 temp + fsync + rename（`src/engine/atomic-file.ts:6-27`）；损坏先备份再回落，且备份失败宁可抛错拒绝启动（`src/manager.ts:1154-1163`）。

### 7.2 必须重新设计（不要照搬）

1. **`manager.ts` 1379 行、`gateway.ts` 1285 行、`chat-commands.ts` 667 行**：Manager 同时承担配置模型、凭证、HTTP、诊断、扫码回调；建议拆成 `config-store` / `credential-bridge` / `http-api` / `account-lifecycle` 四层。Gateway 的入站分流（`handleInbound` 120 行）建议拆成 `AccessGate → InteractionGate → CommandGate → MergeGate → Injector` 责任链。
2. **命令分发是巨型 if/else 链**（`chat-commands.ts:216-666`，约 450 行一条 `run()`）：应改成 `{name, parse, execute, nav}[]` 注册表，命令权限、附件禁入、参数禁用三张表可以驱动式声明（现在是三处硬编码数组：`:224`、`:227`、`:484`）。
3. **`prepend` 抢占宿主全局事件做交互接管**（`gateway.ts:221-230`）+ **给宿主的 `userQuestions` 服务对象打补丁**（`gateway.ts:849-886`）：这是侵入式适配，依赖宿主内部结构，跨版本极脆。新设计应要求宿主提供正式的"IM 交互 provider"接口，而不是 wrap `service.ask` + 轮询重试 8 次。
4. **命令权限的 `users` 数组是死字段**：`normalizeCommandPermissions()` 花 ~25 行校验用户列表，`canExecuteCommand()` 却只返回 `policy[kind].enabled`（`command-permissions.ts:32-35`，注释自认"仅保留格式兼容"）。要么实现按人开关，要么删掉。
5. **文案层用中文原文当 i18n key**（`command-messages.ts` 535 行）：改一个字就丢翻译，且 key 里混着 `{0}` 占位符。应改成稳定 id（`im.delivery.retryHint`）→ 模板表。
6. **自更新写子进程 + 改包管理器配置**（`plugin-updater.ts:419-476`，会写 `minimumReleaseAge` 排除项到 profile）：对插件来说是过宽权限。建议交给宿主/包管理器统一管理，插件只暴露"有新版本"。
7. **`checkAccount` 12s 超时 + 复用/新建 adapter 做诊断**（`manager.ts:816-855`）：诊断会临时构造完整 adapter（含 SDK 连接），资源边界不清晰。建议把"探测凭据有效性"下沉到 adapter 的纯函数式 `probe()`，不建连接。
8. **JSON 单文件持久化全量重写**：`channels.json`/`sessions.json`/`seen.json`/`deferred-delivery.json` 每次变更都整文件 `JSON.stringify` + rename。会话上万条后写放大会成为瓶颈；建议至少把交付日志改成 append-only + 定期压缩。

### 7.3 坑（实现时最容易踩）

1. **"送达未知"被当成失败重发 = 用户收到两条**。任何 `catch` 里想重试投递的代码，都必须先问"这个错误是不是平台明确拒收"（`gateway.ts:67-69`）；渠道内部多片发送失败要先用 `afterPartialDelivery()` 降级（`deferred-delivery.ts:188-194`）。
2. **队列死锁**：如果"等待交互的命令"也走 `channel:chatId` 串行队列，审批答复会永远排在它后面。这个插件专门开了绕过口（`gateway.ts:342-345`），新实现必须保留同类旁路，否则用户点按钮永远没反应。
3. **`/stop` 与命令作用域的先后**：`handleCommand()` 在新建 scope **之前**先 abort 旧 scope（`gateway.ts:575-577`），顺序反了就永远停不掉正在跑的命令。
4. **审批/提问未就绪时收到的答复必须被拒**，否则用户抢答会把答案丢给"还没发出去的卡片"，最终审批永远等超时（`approval.ts:64-69`、`gateway.ts:691-694`、`:460-467`）。
5. **`deferred` 记录与真实回合的关联依赖 `user/message` 的 `id`/`source.rpcId`**（`gateway.ts:628`、`:976`）。任何改动 requestId 生成或注入路径（比如绕过 `followup` 直接用 `agents.create`）都会让交付日志永远停在 `waiting`，表现为"回复正常但 /delivery 一直说等待中"。
6. **流式收口失败不能自动补发**：`stream.finish()` 抛错时请求可能已经到达（`gateway.ts:1070-1081`）。这里只能 `markDelivered()` + 打日志。
7. **群聊审批的 actor 判定**：`sessionActors` 来自真实发言人，绝不能拿 `chatId` 冒充 userId，否则群里会把发起者判成外人（注释在 `gateway.ts:721`）。
8. **工作区路径必须按平台比较**（`workspace-path.ts:2-9`）：大小写不敏感文件系统上直接字符串比较会错误复用会话。
9. **`engineConfig` 是同一个可变对象**，Manager 构造阶段 engine 还没建好，`applyWorkspace()` 里写了 `this.engine?.setCwd()` 的判空（`manager.ts:940-946`）。新实现不要在构造函数里调用需要 engine 的方法。
10. **`cancelInputs()` 里 `deferred.block(channel)` 有 `!this.disposed` 判空**（`gateway.ts:662`）：插件卸载时不能把渠道标记成 blocked，否则下次启动这批记录要人工 `/delivery retry` 才能恢复。
11. **`seen-store` 先写后处理**（`gateway.ts:393-394`）：处理崩溃时消息会被永久判重。这是刻意的"宁可少跑一次也不重复执行"，但要做补偿就得另外设计幂等。
12. **`access.ts` 有死代码**：`canAnswerToolApproval()`、`isUserAllowed()`、`normalizeUserId()` 在 `src` 内无引用（仅 `decideAccess` 被 gateway 用到）。真正的"群里只有发起者能批"逻辑在 `gateway.ts:684-690`，且**发起者未知时不设限**——这是有意为之的宽松选择，别误以为 access.ts 是完整策略。
13. **`normalizePermission` 迁移了旧值 `full-access` → `danger-full-access`**（`assistant-settings.ts:31-37`）；`normalizeEffort` 把 `none`/`default` 视为"未设置"（`:39-43`）。权限/推理字段各有一层历史兼容，新建实现别指望配置值原样往返。

---

### 附：本次逆向的覆盖度

- 已逐行读完：`index.ts`、`manager.ts`、`engine/*`（全部 30 个文件）、`plugin-updater.ts`（重点段）、`channels/meta.ts`、`channels/factory.ts`、`channels/qr/hub.ts`/`shared.ts`（状态机段）。
- 仅按引用阅读：`channels/{weixin,wecom,qq,feishu,dingtalk,telegram,discord,slack}.ts`（收发与卡片细节，另属 `channels.md` 范畴）。
- 未覆盖：`client.js` / `src/plugin-update-ui.js`（浏览器端 bundle）、`locale/*.json`、`lib/*.js` 编译产物、`README`/`CHANGELOG` 文档叙述。
