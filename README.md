# dsh-im

[![npm](https://img.shields.io/npm/v/@ponydev/dsh-im)](https://www.npmjs.com/package/@ponydev/dsh-im)
[![license](https://img.shields.io/npm/l/@ponydev/dsh-im)](LICENSE)

**DeepSeek Harness（DSH）Web 插件：把即时通讯接到本机 DSH，在聊天里下任务、收回复、批工具、答问题。**

一个聊天 = 一个可回看的 DSH 会话。手机上发一句需求，本机 agent 开始执行；要批工具、要选方案、要停任务，都在聊天里回一句即可；回到电脑打开 DSH Web，同一场会话还在。

**0.6 已实现 9 个平台**：Telegram、飞书、Lark、钉钉、企业微信、微信 iLink、QQ、Discord、Slack——文字 / 图片 / 文件双向、按钮审批与提问、会话 / 工作区 / 模型命令、文件回传与 `/export`、限流保护、**扫码绑定**（飞书 / Lark / 钉钉 / 企业微信 / 微信），以及 0.6 的渲染增强（飞书长回复 / 表格 / 代码卡片化、Slack Block Kit 分块）。渠道覆盖与 `@michengai/dsh-im-connect` 对齐。

## 安装

要求：

- DSH `>=0.2.1-rc.2 <0.4.0-0`
- Node.js `>=22.5`（宿主自带，一般无需单独安装）

```bash
                                              # CLI
dsh plugin --profile web add @ponydev/dsh-im

                                              # 或在 DSH Web「插件」页搜索 @ponydev/dsh-im 安装
```

安装后重启 DSH Web 宿主并刷新页面（macOS 示例：`launchctl kickstart -k gui/$(id -u)/local.deepseek-harness.web`）。本地开发用 `link:` 安装：

```bash
dsh plugin --profile web add link:/path/to/dsh-im
```

升级：**只在 DSH Web「插件」页检查/安装新版本**（底层走官方 `pluginManager.installBundle` 的 pnpm 流程，能热重载），或重新执行安装命令后重启宿主、刷新页面。本插件**不提供自更新**：不自起子进程、不改包管理器配置、不触发宿主重启，升级权限统一交给宿主。

## 快速开始（Telegram）

1. **建 Bot**：Telegram 里找 [@BotFather](https://t.me/BotFather) → 发 `/newbot` → 按提示起名字和用户名 → 拿到 **Bot Token**（形如 `123456789:AAH...`，只显示一次，注意保存）。
2. **确认没有 webhook**：本插件用 HTTP 长轮询收消息，配了 webhook 的 bot 会收不到更新，适配器会拒绝启动。打开 `https://api.telegram.org/bot<token>/deleteWebhook`（把 `<token>` 换成你的 Bot Token）确认已删除。
3. **添加账号**：DSH Web → 设置 → **IM** → Telegram → 添加账号 → 粘贴 Bot Token → 保存。凭据只存在本机 Host（宿主凭据服务，或 0600 权限的兜底文件），浏览器不回显明文。
4. **批准私聊**：在 Telegram 里私聊你的 bot 发一句话（或 `/id`）。私聊默认「仅已批准用户」可用，首次消息会收到「已申请访问」，在 设置 → IM 频道 → **待批准私聊** 里点「批准」。
5. **群聊**：把 bot 拉进群，`@你的bot 任务内容` 即可下任务（群聊**必须 @**，回复 bot 的消息也算）。群内任何人都能下任务，但审批/提问答复只认该任务发起者。

不需要公网入口、不需要 webhook：所有渠道都走**出站长连接**。

## 快速开始（飞书 / Lark）

1. **建应用**：飞书开放平台 → 创建「企业自建应用」；在「凭证与基础信息」拿 **App ID / App Secret**。
2. **开权限**（应用能力 → 权限管理）：`im:message`（收发消息）、`im:message.group_at_msg`（群聊 @）、`im:message:send_as_bot`（以应用身份发消息）、`im:resource`（读图片资源，若要图片输入）。
3. **开事件**（事件与回调 → 事件配置）：订阅方式选**使用长连接接收事件**，添加 `im.message.receive_v1`；要按钮回调再加 `card.action.trigger`（回调订阅方式同样选长连接）。
4. **发布版本**：创建版本并发布（企业内可用），把机器人加进目标群；群里 `@机器人 任务内容`。
5. **添加账号**：DSH Web → 设置 → **IM** → 飞书 / Lark → 添加账号 → 填 App ID / App Secret。Lark 国际版同样支持（域名自动切换）。

> 可选依赖（已列入 `optionalDependencies`，正常安装自动带上；缺失只影响对应平台，其他渠道不受影响）：
> `@larksuiteoapi/node-sdk`（飞书/Lark）、`dingtalk-stream`（钉钉）、`@wecom/aibot-node-sdk`（企业微信）、`qrcode`（扫码二维码渲染）。
> 本地 `link:` 安装时依赖不会自动装进插件目录；遇到「缺少可选依赖」时在插件目录执行 `npm i <包名>`，或让 profile 里已有的同名包可被解析。Telegram / 微信 / QQ / Discord / Slack 运行时零依赖。

## 支持的渠道

| 渠道 | 连接方式 | 接入 | 图片入站 | 文件入站 | 文件出站 | 备注 |
|---|---|---|---|---|---|---|
| Telegram | HTTP 长轮询 | 手填 Bot Token | ✅ | ✅ | ✅ | 零依赖 |
| 飞书 / Lark | WebSocket 长连接 | **扫码** 或手填 App ID / Secret | ✅ | ✅ | ✅ | 官方 SDK（可选依赖） |
| 钉钉 | Stream 长连接 | **扫码** 或手填 Client ID / Secret | ✅ | ✅ | ✅ | 依赖 `dingtalk-stream`（可选）；文件走媒体上传 + 主动发送 |
| 企业微信 | WebSocket 长连接 | **扫码** 或手填 Bot ID / Secret | ✅ | ✅ | ✅ | 依赖 `@wecom/aibot-node-sdk`（可选）；回调型渠道不能等合并窗口 |
| 微信 iLink | HTTP 长轮询 | **仅扫码** | ✅ | ✅ | ✅ | 官方 iLink，零依赖；仅私聊；建议专用小号；默认关闭风险提示 |
| QQ | 官方 WS 网关 | 手填 AppID / AppSecret | ✅ | ✅ | ✅ | 零依赖；被动回复窗口 5 分钟 |
| Discord | Gateway WS v10 | 手填 Bot Token | ✅ | ✅ | ✅ | 零依赖；需开 Message Content Intent；频道需 @bot，自建 thread 内免 @ |
| Slack | Socket Mode | 手填 Bot Token + App Token | ✅ | ✅ | ✅ | 零依赖；频道被 @ 后在线程里回复；需配置 scopes 与事件订阅 |

Telegram 群聊默认必须 @ 或回复 bot；若想「免 @ 直接聊」，在账号 config 里设 `mentionPolicy: always`（所有群）或 `freeChatGroups: "-1001234567890,-100222"`（指定群，逗号分隔）。企业微信私有化部署可填 `wsUrl`（WebSocket 地址，如 `wss://...`）。

扫码入口：**设置 → IM 频道 → 平台卡「添加账号」→ 扫码绑定**（微信只有扫码；飞书 / Lark / 钉钉 / 企微 可扫码或手填）。二维码由 Host 本地渲染（可选依赖 `qrcode`），不经任何外部服务；凭据只在 Host 落库，接口不回传。

## 支持的消息类型

| 类型 | 入站 | 出站 |
|---|---|---|
| 文字 / Markdown | ✅（长文按平台上限分片，围栏/表格保结构） | ✅ |
| 图片 | ✅ 全部 9 个平台（≤10 MB，最多 4 张，与 Chat 同一图片准入；微信仅私聊） | — |
| 文件 | ✅ 全部 9 个平台（≤4 个、累计 ≤20 MiB，经 `ctx.fileUploads` 提交；微信仅私聊，QQ / Discord / Slack 单文件 ≤20 MB） | ✅ 本回合写入或明确 present 的文件（≤32 MiB/个，走 `workspaceFiles` 校验） |
| 会话 ZIP | — | ✅ `/export`（≤32 MiB） |

文件回传规则：只发**本回合内成功写入**或助手明确 `present` 的文件，不从回复正文猜路径；单个文件失败只提示该文件，不阻断正文。

## 限流

- **每聊天每分钟消息数**：默认 30（`rateLimitPerMinute`），超限只提示一次，后续静默丢弃到下一分钟。
- **每账号每日注入次数**：默认 300（`dailyInjectCap`），防模型额度被刷；命令与交互答复不占额度。
- 两项都在 `cordis.patch.yml` 的插件 config 里调，或在 profile patch 覆盖。

## 命令

当前版本（0.6）内置命令（有按钮能力的渠道会同时给出按钮，否则降级文字序号）：

| 命令 | 作用 |
|---|---|
| `/help` | 帮助：内置命令 + 宿主已注册命令 |
| `/id` | 显示当前 chatId / userId（配白名单、排查问题用） |
| `/status` | 当前会话与任务状态（运行中、工作区、模型） |
| `/stop` | 停止当前任务（旁路处理，不排在任务队列后面） |
| `/new`（`/clear`） | 换一个新会话，旧会话保留可回看 |
| `/sessions` | 列出宿主最近会话（最多 10 条） |
| `/session <序号\|ID>` | 接续指定会话（接续后网页里也能继续聊） |
| `/workspaces` | 列出宿主工作区 |
| `/workspace <序号\|路径>` | 在该工作区新建会话 |
| `/models` | 列出可选模型（编号 + 推理档位） |
| `/model <序号\|provider/model>` | 切换当前会话模型 |
| `/reasoning [档位]` | 查看 / 设置推理强度 |
| `/menu`（`/m`） | 带按钮的操作菜单（无按钮渠道降级编号，可回数字） |
| `/delivery [retry <id>]` | 查看未送达结果 / 手动重试（送达未知不会自动重发，只能走这里） |
| `/history` | 最近 10 条对话（用户/助手文字） |
| `/rename <新标题>` | 重命名当前会话 |
| `/fork` | 分叉当前会话并切到新会话 |
| `/mute` / `/unmute` | 静音 / 恢复本聊天的输出（绑定保留） |
| `/unbind` | 解除本聊天与当前会话绑定（历史保留） |
| `/export` | 导出当前会话 ZIP 并发回聊天（≤32 MiB） |
| 宿主命令透传 | `/compact`、`/feedback`、`/goal` 等宿主注册的命令直接可用 |

工具审批与交互提问：有按钮能力的渠道直接点「批准 / 拒绝」或选项按钮；没有按钮时回文字关键词/序号。

命令只在「整条消息以 `/` 开头且命令名在表内」时执行；普通文本里出现 `/new` 不会误触发。账号级可以分别关闭私聊 / 群聊命令（`commandPermissions.dm / group`，默认都开）。

## 权限与安全边界

- **管理面认证**：`/im` 下所有请求先过宿主 `ctx.connection.admit`（Host / Origin + 登录态），未认证 401/403；写请求还要求 `x-dsh-im-client: 1`，请求体上限 1 MiB、只收 JSON，防跨站调用。
- **私聊准入**：默认 `privateAccess: 'approved'`——只有白名单用户能驱动 agent；未批准的人只进「待批准私聊」，不进 agent、不落会话历史。改成允许所有私聊用户需手动打开，UI 有风险提示。
- **群聊准入**：账号级 `groupAccess` —— `all`（默认，@ 到 bot 即可）/ `approved`（仅白名单用户 @ 才响应）/ `disabled`（不响应任何群消息）；未 @ 的消息始终忽略。三个值在「设置 → IM 频道」的账号设置与默认值里可切换。
- **审批与提问**：工具审批 / 交互提问在本会话里由 IM 接管，但**只接受任务发起者的答复**；群里其他人回复无效。审批 5 分钟不回按取消处理；旧提示的一次性 token 不能批新审批。
- **三种权限互相独立**：准入（谁能用）/ 命令权限（哪种聊天能用 `/` 命令）/ 工具审批（单次工具调用是否放行，由 DSH 宿主决定）。IM 是入口，不是权限放大器。
- **凭据**：优先宿主 `ctx.credentials`（key 形如 `dsh-im/<accountId>/<field>`）；宿主没有该服务时退到 `$DSH_HOME/im/secrets.json`（0600，仅当前用户）。`accounts.json` 只存 `<field>Ref`，接口回包只给字段名，日志统一脱敏。
- **投递三态**：每次发送的结果归为 `delivered` / `rejected` / `unknown`。只有**平台明确拒收**（`DeliveryRejected`，如限流、权限不足）才自动退避重试；**送达未知绝不自动重发**（避免你收到两条），只能手动 `/delivery retry`。
- **远程访问**：不需要把管理面暴露公网。远程用 Tailscale / HTTPS 反向代理 + 宿主 `trustedHosts`，并在该地址登录；插件不额外开口。
- **不提交隐私**：仓库门禁禁止真实凭据、真实聊天 ID、本机绝对路径、私有主机名；截图只能由离线 harness 用假数据生成并登记。

## 数据目录

默认 `$DSH_HOME/im`（即 `~/.dsh/im`，可用 cordis 配置 `stateDir` 覆盖），目录 0700、文件 0600、全部原子写：

```
$DSH_HOME/im/
├── accounts.json                 # 账号 / 白名单 / 待批准 / 默认设置
├── sessions.json                 # 聊天 ↔ DSH 会话映射
├── deliveries.json               # 交付 journal（补发用，7 天 / 1000 条）
├── seen.json                     # 入站去重窗口（2000 条）
├── secrets.json                  # 仅当宿主无 credentials 服务时存在
├── im.log                        # 轮转日志（2 MiB × 3）
└── accounts/<accountId>/cursor.json   # 平台游标（Telegram offset）
```

## 配置

`cordis.patch.yml` 插入插件行（插件 id `im`）：

```yaml
- insert:
    - id: im
      name: '@ponydev/dsh-im'
      config:
        stateDir: ''          # 空 = $DSH_HOME/im
        cwd: ''               # 空 = 宿主进程 cwd
        mergeTimeoutSecs: 3   # 同一聊天连续消息的合并窗口
        provider: ''          # 空 = 宿主默认模型
        model: ''
        rateLimitPerMinute: 30  # 每聊天每分钟消息上限
        dailyInjectCap: 300     # 每账号每日注入 agent 上限
```

模型 / 工作区 / 权限 / 私聊准入 / 群聊准入 / 命令权限 / 发送方式（排队或插话 steer）都在 设置 → IM 频道 里按账号配置；Host 是唯一真相源。

### 行为选项（账号级）

| 选项 | 字段 | 说明 |
|---|---|---|
| 只发送最终回复 | `skipInterimText` | 带工具调用的消息若只是过渡叙述（「正在检查…」「准备执行…」）不发送；含数据/结论的文字仍保留。默认关 |
| 分段回复 | `segmentReply` + `segmentDelayMinSecs` / `segmentDelayMaxSecs` | 助手用独占一行的 `<<<MSG>>>` 分隔时，拆成多条短消息逐条发送（间隔随机，默认 1–2 秒）；代码块里的标记不算。默认关 |
| 空闲后新会话 | `sessionIdleMinutes` | >0 时，超过该分钟数没有往来消息，下次来消息自动开新会话（旧会话保留，`/sessions` 可接回）。0 = 关 |
| 群聊准入 | `groupAccess` | `all` / `approved` / `disabled`（见「权限与安全边界」） |

飞书 / Lark 的普通回复卡片用 Schema 2.0（`body.elements`）并按手机端大字号渲染；图片回传优先走图片消息（失败回落文件消息）。

## Roadmap

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M0（0.1.0） | Telegram 闭环：长轮询、私聊准入、群聊 @、审批/提问、合并窗口、三态投递、设置页与 IM 频道面板 | ✅ |
| M1（0.2.0） | 飞书 / Lark（WebSocket 长连接、@ 判定、图片输入）、Telegram 图片输入、按钮回调（审批/提问/菜单）、`/sessions /session /workspaces /workspace /models /model /reasoning /menu` | ✅ 已发布 |
| M2（0.3.0） | 文件收发、`/export`、`/rename /fork /mute /unmute /unbind /history`、限流与配额、补发绑定校验 | ✅ 已发布 |
| M3（0.4.0） | 钉钉、企业微信、微信 iLink、QQ + 扫码绑定（飞书/Lark/钉钉/企微/微信；微信仅扫码） | ✅ 已发布 |
| M4（0.5.0） | Discord、Slack + 钉钉 / 企微 / 微信出站文件 | ✅ 已发布 |
| M5（0.6.0） | 渲染增强：飞书长回复/表格/代码卡片化、Slack 长文 Block Kit 分块 | ✅ |
| M6（0.6.1–0.7.3） | UI 规范审计 + 设置页对齐 im-connect（两栏 + inspector、品牌 Logo、零依赖二维码、头部版本/GitHub/检查更新、catalog 下拉）+ DSH 0.3 路由鉴权兼容（0.7.2/0.7.3） | ✅ 已发布 |
| M7（0.8.0） | 对齐 im-connect 1.0.67 的 P0：群聊准入 groupAccess、限时提问 holdTimeout、归档会话提示、`/sessions` 过滤附属会话、微信单条 4000、max-tokens 提示、设置导航图标原生槽位 | ✅ 已发布 |
| M8（0.9.0） | 对齐 1.0.67 P1 的第一批：只发送最终回复、分段回复、空闲自动新会话、飞书图片消息 + 卡片 Schema 2.0 大字号 | ✅ 已发布 |
| M9（0.10.0） | Telegram 群聊触发策略（mentionPolicy / freeChatGroups）与企业微信私有化部署 wsUrl | ✅ 已发布 |
| M10（0.11.0） | Telegram 论坛话题标题随会话标题 / `/rename` 同步（`editForumTopic`）；群聊消息带发送者身份前缀 `[用户名]` | ✅ **当前版本** |

永远不做：插件自更新、多租户 / SaaS、公网 webhook 入口、逆向个人号协议。

## 开发与门禁

```bash
npm run check                           # 语法 + i18n + 隐私 + 截图来源 + UI 门禁（check-ui）
npm run smoke                           # 离线引擎冒烟（fake channel，不触网，37 项断言）
npm test                                # 全部 test-*.mjs 离线单测（10 组 / 257 项：9 渠道 + 命令 + 扫码）
npm run check-i18n                      # 单独跑 i18n（zh/en 键完全一致）
node scripts/check-ui.mjs               # 单独跑 UI 门禁（lib/client.js 的 token / 字号 / 圆角 / 槽位）
npm run release-notes -- /tmp/notes.md  # 从 CHANGELOG 抽当前版本作为 Release 正文
npm pack --dry-run                      # 发布内容检查
```

`npm run check` 内含三道仓库门禁：

- `scripts/check-privacy.mjs`：本机绝对路径 / 私有主机名 / 真实凭据 / 私钥；
- `scripts/check-shots.mjs`：docs 下每张截图必须在 `docs/screenshots/MANIFEST.md` 登记，且来源为 `scripts/*.mjs`；
- `scripts/check-ui.mjs`：`lib/client.js` 只允许 require `react` / `react-dom` / `@deepseek-ai/dsh-client-ui-primitives`，禁止 `console.*`，颜色只能用 `var(--dsw-*, fallback)` / `var(--ds-*, fallback)`，字号只允许 9.5/11/12/13/14/16/20，圆角只允许 4/12/16/999（另允许 50%），四个槽位与 locale 注册必须存在。

CI 重复执行以上检查；失败不合并。架构与取舍见 [docs/DESIGN.md](docs/DESIGN.md)，Host ⇄ Client 协议见 [docs/api-contract.md](docs/api-contract.md)，项目规范见 [AGENTS.md](AGENTS.md)，发布流程见 [RELEASE.md](RELEASE.md)。

## 已知限制

- **未做真机 / 真实开放平台联调**：全部为假 fetch / 假 SDK / 假 WebSocket 的离线验证（`npm test` + `npm run smoke`）。
- 飞书只有「单条 >5 行表格 / >20000 字符」才拆多卡；Slack 单条 fallback 文本超 3000 会截断（blocks 完整），>50 block 的多条发送不是原子操作。
- 微信 iLink 仅私聊、仅扫码、建议专用小号（设置页有风险提示）；QQ 无按钮 / typing / reaction / 扫码。
- Discord 需开 Message Content Intent；Slack 需配置 scopes 与事件订阅。
- 不做流式编辑 / AI Card 流式 / 9 平台独立皮肤；不做多租户与公网入口。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/DESIGN.md](docs/DESIGN.md) | 定位、架构、引擎语义、里程碑与取舍（含 im-connect 对比） |
| [docs/api-contract.md](docs/api-contract.md) | Host ⇄ Client `/im` JSON 契约（字段以它为准） |
| [docs/qr-onboarding.md](docs/qr-onboarding.md) | 扫码接入契约：PairingHub + 五个平台 connector + 本地二维码 |
| [docs/telegram.md](docs/telegram.md) · [feishu](docs/feishu.md)（含 Lark） | 渠道接入步骤、能力边界、已知坑 |
| [docs/dingtalk.md](docs/dingtalk.md) · [wecom](docs/wecom.md) · [weixin](docs/weixin.md) | 国内渠道 |
| [docs/qq.md](docs/qq.md) · [discord](docs/discord.md) · [slack](docs/slack.md) | 其余渠道 |
| [docs/architecture-surfaces.md](docs/architecture-surfaces.md) | 宿主槽位 / 服务 / 事件速查（事实附录） |
| [docs/research/](docs/research/) | im-connect 只读逆向笔记：channels / core-engine / ui-host-api |
| [docs/screenshots/MANIFEST.md](docs/screenshots/MANIFEST.md) | 截图来源登记（当前无截图） |

## 结构

```
lib/index.js       Host 入口：/im 路由、connection.admit 认证围栏、启动链、日志、状态目录
lib/api.js         管理面端点（state / account.* / session.* / delivery.retry / qr.*）
lib/accounts.js    账号 / 白名单 / 待批准 + accounts.json 原子读写
lib/credentials.js 凭据桥（ctx.credentials 优先，0600 secrets.json 兜底）
lib/store.js       原子 JSON 状态（0600，tmp + fsync + rename，损坏先备份）
lib/log.js         轮转日志 + redact() 脱敏
lib/manager.js     账号生命周期（启停 / 重连 / 诊断 / 启动链）
lib/engine/        准入、命令、队列、会话映射、审批、提问、媒体与文件、按钮令牌、限流、三态投递 journal
lib/engine/qr/     PairingHub + 飞书/钉钉/企微/微信 connector + 本地二维码渲染
lib/channels/      contract.js 渠道契约、registry.js 平台元数据、9 个平台适配器
lib/client.js      手写 ModuleLoader bundle：设置页 + IM 频道面板 + 会话行标识 + i18n
cordis.patch.yml   bundle patch（插入 id: im + 默认配置）
locale/            zh / en 元数据（title / description）
test-render.html   离线 UI 渲染页（假数据，浅/深色 × 中/英，0 控制台错误）
scripts/           门禁与离线测试（check-i18n / check-privacy / check-shots / check-ui / release-notes / smoke / test-*.mjs / render-test）
docs/              DESIGN、api-contract、qr-onboarding、9 渠道文档、architecture-surfaces、research/、screenshots/
```

## 品牌图标与商标

界面里的平台标识使用各自品牌的官方 SVG 图形，用于标明「本插件连接的是哪个平台」：

- 图标路径取自 [`@michengai/dsh-im-connect`](https://github.com/MichengAI/dsh-im-connect)（Apache-2.0）的 `BrandMark` 定义，按 Apache-2.0 使用；
- 平台名称与 Logo 的商标权归各自所有者（Telegram、飞书 / Lark、钉钉、企业微信、微信、QQ、Discord、Slack）；
- 本插件与这些公司无隶属或官方合作关系，图标仅用于识别集成对象。

## License

MIT（代码）；第三方品牌图标见上节。
