# dsh-im · 设计草案 v1

> 实现状态（2026-10-26）：**M6 已落地（0.7.1）**：Host + 引擎 + 9 平台渠道 + 扫码绑定 + 图片/文件双向 + 按钮回调 + 会话命令 + 限流 + 渲染增强 + 客户端 + 门禁/CI；渠道覆盖与 im-connect 对齐。代码与验收见 [`README.md`](../README.md)、[`CHANGELOG.md`](../CHANGELOG.md)。⚠️ 未做真机 / 真实开放平台联调，全部为离线验证。


> 目标：把飞书 / Lark、Telegram 等聊天软件接到本机 DeepSeek Harness（DSH），让你在手机上给 agent 下任务、收回复、处理工具审批、回答交互问题、收发文件。
> 参考实现：`@michengai/dsh-im-connect@1.0.67`（2026-12-18，社区插件，Apache-2.0；0.7.x 设计初稿基于 1.0.9）。本文只写设计与取舍；2026-12-21 起按 1.0.67 的变更补齐 P0 项。
> 证据：im-connect 源码与 DSH `0.2.1-rc.2` 安装态均为只读逆向，笔记在 [research/core-engine.md](research/core-engine.md)、[research/channels.md](research/channels.md)、[research/ui-host-api.md](research/ui-host-api.md)；宿主扩展面（槽位/服务/事件签名）速查见 [architecture-surfaces.md](architecture-surfaces.md)。文中 `src/...:行号` 均指 im-connect 源码。
> 环境：macOS，`dsh web` profile（`~/.dsh/profiles/web`），本机监听 `127.0.0.1:3080`。

---

## 0. 结论先说

| 问题 | 结论 |
|---|---|
| 包名 / 仓库 | **`@ponydev/dsh-im`** / `PonyDevAI/dsh-im`；插件 id `dsh-im`；i18n NS `dsh-im`；起步 `0.1.0` |
| 定位 | 远程 IM 控制本机 DSH（与 im-connect 同域），**不是** IM 客户端，也**不是**通用 bot 平台 |
| 实现路线 | **绿色重写**：借鉴 im-connect 已验证的分层与不变量，不 fork、不包一层依赖 |
| 渠道范围 | **与 im-connect 对齐的 9 个平台**（飞书 / Lark、钉钉、企业微信、微信、QQ、Telegram、Discord、Slack）；渠道分三批交付（落在 M0–M1 / M3 / M4）：Telegram+飞书 → 国内四家 → Discord/Slack |
| 技术骨架 | 对齐 `dsh-phone` / `dsh-system-hud`：plain ESM、**无构建**、核心零运行时依赖、手写 client bundle、i18n zh/en、隐私/截图/i18n 门禁 |
| 渠道依赖 | 核心零依赖；渠道 SDK 按平台**懒加载 + 可选依赖**（飞书唯一重依赖 `@larksuiteoapi/node-sdk`，约 29 MB） |
| UI | 三处原生位置：`settings.section`（设置 → IM 频道）、`sidebar.panellist` + `main`（独立「IM 频道」主面板）、`sidebar.session.row.leading`（会话行 IM 标识） |
| 会话标识 | `im:<accountId>:<dm|group>:<13 位时间戳>:<chatId>` 前缀；DSH 会话头不写 `origin=im`，靠前缀区分（im-connect 同款） |
| 首版安全默认 | 私聊默认仅已批准用户；群聊必须 @；工具审批只认任务发起者；命令权限**对齐 im-connect**（dm/group 两个开关，缺省都开，命令集见 §7.2） |
| 分期不做 | M0–M1 不做扫码/流式卡片/文件；M2 补文件、补发、菜单；M3 起补国内四家 + 扫码；M4 补 Discord/Slack。**永远不做**：插件自更新、多租户、公网 webhook、逆向个人号 |

**一句话：先做一条“Telegram → 本机 DSH → Telegram”的可靠闭环，再把飞书接上；能力按需长，不按 im-connect 的 13k 行原样复刻。**

---

## 1. 定位与边界

### 1.1 产品定义

`dsh-im` 是 DSH 的一个 bundle 插件（Host + Client 两半），在 DSH 进程内维护若干条到 IM 平台的**出站长连接**（WebSocket 或 HTTP 长轮询），把聊天消息变成 DSH 会话输入，把会话输出投递回聊天。

三个硬性前提：

1. **不需要公网入口**。全部渠道走出站长连接，本机 / Tailscale 内网即可运行；本机 HTTP 只服务设置页管理 API。
2. **一个聊天 = 一个可回看的 DSH 会话**。聊天与会话是持久化映射，不是“每次消息新建 agent”；网页里能继续看、继续聊。
3. **IM 只是入口，不是权限放大器**。工具审批、权限预设、沙箱边界仍由 DSH 宿主决定；IM 里能批/能拒，但不能绕过。

### 1.2 典型场景

| # | 场景 | 验收感受 |
|---|---|---|
| 1 | 通勤路上想起一个改动，在 Telegram 里发一段需求 | 30 秒内开始跑，手机上能看到进度和最终结论 |
| 2 | agent 要执行一条有风险命令 | 聊天里收到“批准 / 拒绝”，回一句就能继续，不用回电脑 |
| 3 | agent 反问“选 A 还是 B” | 聊天里回 `1` 或按钮即可，答案回到原会话 |
| 4 | 让 agent 整理一份 PDF 报告 | 回复里带回文件，手机上直接点开 |
| 5 | 回家打开 DSH Web | 侧栏「IM」面板或任务列表里看到同一场对话，可以接着聊 |

### 1.3 不做什么（边界）

- ❌ 不做独立 IM 客户端：不把飞书消息流搬进 DSH Web 阅读（那是另一个产品方向）。
- ❌ 不做通用 bot 平台：不追求“9 平台一致能力”，只保证当前启用的平台可用。
- ❌ 不做多租户：一个 DSH 实例服务一个人（或一个受控小团队）；不做 SaaS、不做公网暴露。
- ❌ 不做逆向个人微信 / 个人 QQ 协议：只走官方机器人能力。
- ❌ 不自更新：版本交给宿主插件管理 / npm tag；插件只在 UI 提示“有新版本”。

---

## 2. 路线选择：自研 / Fork / 包装

| 方案 | 做法 | 优点 | 代价 | 结论 |
|---|---|---|---|---|
| A. 直接依赖 | 把 im-connect 当依赖，只写皮肤/配置 | 0 代码量，能力最全 | UI、命令、渠道、更新节奏全部由上游决定；出问题只能等上游 | ❌ |
| B. Fork | 复制 im-connect 仓库，改名换 scope | 拿到 9 渠道与全部细节 | 接手 **约 13.3k 行 TS + TS 构建 + 5 个 SDK**；上游修复无法直接合并；与 PonyDev 插件规范（无构建、零依赖、门禁）冲突 | ❌ |
| C. 绿色重写（推荐） | 复用“分层 + 不变量”，先做 2 个渠道再按批补齐 9 个 | 内核代码量约为 B 的 1/4；能按自己的节奏发布；规范统一 | 首版能力少于 B（无扫码、渠道少）；平台 API 变更自己维护 | ✅ |

推荐 C 的理由按权重排序：

1. **控制权**：im-connect 是社区插件（MichengAI），它的 roadmap 不是我们的 roadmap；自己的插件可以随时修、随时发。
2. **复杂度可控**：im-connect 的 `manager.ts` 1379 行、`gateway.ts` 1285 行、`chat-commands.ts` 667 行，维护面主要来自“9 平台 + 扫码 + 卡片皮肤 + 自更新”，这些不是我们首版需要的。
3. **规范一致**：PonyDev 四个插件都是 plain ESM + 手写 client bundle + 三道门禁；引入 TS 构建链会把 CI、发布、审阅全部换一套。
4. **安全可审计**：核心不变量自己能读懂、能测试；不依赖 wrap 宿主内部服务这种脆弱适配。

**许可说明**：im-connect 是 Apache-2.0。借鉴其**接口设计与思路**没有问题；如果将来直接复制某段实现，需要在该文件头保留 Apache-2.0 出处与 NOTICE，并在 README 声明。本设计默认**不复制代码**，只抄“契约与不变量”。

---

## 3. 与 im-connect 的差异

### 3.1 直接吸收（这些是被验证过的，不要重新发明）

| # | 不变量 / 设计 | 为什么 | 证据 |
|---|---|---|---|
| 1 | 渠道契约最小化，能力全部 optional，缺能力自动降级 | 新增平台不必动内核 | `src/engine/types.ts:34-68` |
| 2 | 投递三态 `delivered / rejected / unknown`，只有“平台明确拒收”可自动重试 | 避免“送达未知”重发导致用户收两条 | `src/engine/gateway.ts:67-69`、`src/engine/deferred-delivery.ts:179-194` |
| 3 | 交付 journal（`parts`+`offset`、7 天、1000 条、0600、30s 巡检） | 断线/重启后能续发，不重跑任务 | `src/engine/deferred-delivery.ts:42-176` |
| 4 | 审批/提问两段式 `wait → activate` + 一次性 token | IM 网络慢，“先发后答”竞态必然发生 | `src/engine/approval.ts:53-69` |
| 5 | 聊天→会话持久化映射，活动键 + `history:<id>` 双键 | 一个聊天只保留一个活动绑定，历史不丢 | `src/engine/session-store.ts:35-55` |
| 6 | 拿不到全量会话列表就绝不剪枝 | 比“列表为空 = 没会话”安全 | `src/engine/router.ts:297-317` |
| 7 | 队列旁路：`/stop` 与审批/提问答复不进主串行队列 | 否则答复永远排在等待交互的命令后面（死锁） | `src/engine/gateway.ts:342-345` |
| 8 | `seen` 先写后处理 | 宁可少跑一次，也不重复执行 | `src/engine/gateway.ts:393-394` |
| 9 | 原子写 + 损坏文件先备份再回落 | 配置文件是唯一副本，不能覆盖 | `src/engine/atomic-file.ts:6-36` |
| 10 | 长文切分保护围栏/表格结构，序号前缀只加纯文字片 | 否则 IM 里 Markdown 直接烂掉 | `src/engine/split.ts:104-284` |
| 11 | 可选服务统一 `ctx.get(name)` + 幂等降级 | 未 inject 直接取属性会把宿主打挂 | `src/engine/router.ts:299` |
| 12 | 回合纪元（generation）丢弃迟到的旧增量 | 流式回复串台 | `src/engine/reply-stream.ts:17` |

### 3.2 重新设计（不照搬）

| # | im-connect 做法 | 我们的做法 | 理由 |
|---|---|---|---|
| 1 | `manager.ts` 1379 行同时管配置、凭据、HTTP、诊断、扫码 | 拆 `accounts` / `credentials` / `api` / `lifecycle` 四个模块 | 单文件过千行不可维护 |
| 2 | 命令分发是 450 行 if/else 链 | `{name, permission, parse, execute}[]` 注册表，命令表驱动 | 加命令不改分发器 |
| 3 | 用中文原文当 i18n key（`command-messages.ts` 535 行） | 稳定 key（`im.command.new.done`）+ 模板字典 | 改文案不丢翻译 |
| 4 | `prepend` 抢宿主全局事件 + 给 `userQuestions.ask` 打补丁 | 只用宿主公开事件；缺失时降级为“请在网页批准/回答” | 不依赖宿主内部结构 |
| 5 | 自更新（起子进程、改包管理器配置） | 不做；交给宿主插件管理 | 权限面过大 |
| 6 | 9 平台 + 5 个 SDK 一次性打包 | 核心零依赖；渠道分批接入（M0 Telegram → M1 飞书 → M3 国内四家 → M4 Discord/Slack），SDK 懒加载 | 体积与联调成本 |
| 7 | JSON 全量重写所有状态文件 | 小配置全量原子写；交付 journal 后期改 append-only + 压缩 | 会话量大后写放大 |
| 8 | 诊断临时构造完整 adapter（含连接） | adapter 暴露纯函数式 `probe()`，不建连接 | 资源边界清晰 |

### 3.3 分期不做（不是永远不做）

渠道范围与 im-connect 对齐（9 个平台），但按里程碑交付，避免一次接手全部复杂度：

| 阶段 | 渠道 / 能力 |
|---|---|
| M0–M1 | Telegram、飞书 / Lark（手填凭据，无扫码） |
| M2 | 文件、补发、按钮菜单、`/export`、限流 |
| M3 | 微信 iLink、企业微信、钉钉、QQ + 五个平台的扫码 onboarding（微信**默认关闭**、专用小号、UI 明示风险） |
| M4 | Discord、Slack |
| 永远不做 | 插件自更新、多租户、公网 webhook 入口、逆向个人号协议 |
| 待定 | 语音消息转文字（宿主有 `dsh-experimental-speech-to-text`，平台侧音频授权与格式要先评估） |

---

## 4. 产品形态与 UI

### 4.1 位置总览

> **事实纠正（来自 [research/ui-host-api.md](research/ui-host-api.md) §0/§2）**：im-connect 用的 `sidebar.channels` 在 DSH 0.2.1-rc.2 **不存在**——全部 `@deepseek-ai/*` 包都没有声明过它，那是 Codex UI 插件提供的槽位。它的「任务 / 频道」页签实际是**劫持 `sidebar.workspaces` 的 occupant 组件** + 纯文字匹配 DOM 注入 + 私有页签协议实现的（约 300 行 hack，宿主换 DOM 就碎）。`@ponydev/dsh-im` 不走这条路，改用官方「独立主面板」结构（官方 schedule 插件先例）。

全部挂在 DSH 原生槽位，不自造浮层：

| # | 位置 | 槽位 | 放什么 |
|---|---|---|---|
| ① | 设置 → **IM** | `settings.section`（list / root，只认 `id/order/label`） | 账号列表、添加账号、默认设置、待批准私聊、连接诊断 |
| ② | 侧栏面板图标 → **IM 频道** 主面板 | `sidebar.panellist`（list）+ `main`（keyed，`key='im-channels'`）+ `ctx.layout.selectPanel()` | 按平台分组的 IM 会话（私聊/群聊），点开即网页会话 |
| ③ | 会话行前置标识 | `sidebar.session.row.leading`（list / root，owner props 只有 `{ sessionId }`） | 16px 平台图标，区分 IM 会话与普通任务；仅 idle 行渲染（待审批/运行中时状态点优先占位） |
| ④ | 会话行悬停 / `⋯` 菜单 | `sidebar.session.row.hover`、`sidebar.workspaces.session.menu.item` | 悬停显示账号与最近消息；菜单加「解绑 IM / 静音」 |
| ⑤ | 会话头部工具区（可选，P1） | `conversation.session.header.utilities` | 当前会话绑定的 IM 账号在线状态 |
| ⑥ | 右侧栏详情（P2） | `ctx.sidebarRightTabs.register` + `sidebar.right.pane.tab` | 账号详情 / 连接诊断 |

**可选增强**：若检测到 `sidebar.channels` 存在（装了 Codex UI），再注册一个频道 rail 作为兼容；`ctx.slots.inject` 在槽未声明时不会执行、也不报错，天然安全。**不把它作为依赖。**

### 4.2 设置 → IM 频道

```
设置
├ 通用
├ 模型
├ IM          ← 我们
│  ┌──────────────────────────────────────────────────────────┐
│  │ 飞书                                     [＋ 添加账号]     │
│  │  ● 飞书 · 个人        在线 · 私聊已批准 2 人      [⋯设置]  │
│  │  ○ 飞书 · 团队        已停止                     [⋯设置]  │
│  │ Telegram                                 [＋ 添加账号]     │
│  │  ● Telegram · pony   轮询中                      [⋯设置]  │
│  │                                                          │
│  │ 待批准私聊（1）                                           │
│  │  u_9f2c…  通过「飞书 · 个人」申请            [批准] [拒绝] │
│  │                                                          │
│  │ 默认设置  模型 · 工作区 · 权限 · 命令权限 · 合并窗口       │
│  └──────────────────────────────────────────────────────────┘
└ 插件
```

账号行展开（点 `⋯设置`）：

```
工作区      [选择目录…]     （默认：宿主当前工作区）
模型        [provider / model ▾]
推理强度    [默认 ▾]
权限        [标准 / 宽松 / 完全访问 ▾]      ← 与 Web Chat 同一套预设
私聊准入    (·) 仅已批准用户   ( ) 允许所有私聊用户
命令权限    私聊 [开关]   群聊 [开关]
发送方式    (·) 排队等待  ( ) 插话到当前任务（steer）
备注        [可编辑]
[诊断连接] [重连] [停止接收] [删除账号]
```

规则：

- **按平台分组，同平台多账号合并成一行平台卡**（im-connect 同款；`online/total` 聚合，`src/manager.ts:294-311`）。
- 凭据字段只在“添加账号 / 修改凭据”时出现；已保存的 secret 一律显示为掩码，浏览器永远拿不到明文。
- 「待批准私聊」是全局队列，按账号归属展示；批准后该用户进该账号白名单。
- 诊断只展示“通过 / 失败 / 未验证 + 耗时”，**不显示平台正文、凭据、真实 ID**（静态原因码）。
- `settings.section` **没有 icon 选项**（宿主导航只读 `id/order/label`）；导航图标只能画在页面标题行里，或接受无图标。不要学 im-connect 用 MutationObserver 往导航塞图标。

### 4.3 「IM 频道」独立主面板 + 任务列表标识

```
┌ 左侧栏 ──────────────────┐
│ [任务] [IM] [定时] …      │  ← sidebar.panellist 图标（order 插在 official 行之间）
│ 今天的会话                │
│ ● 修复登录页…             │
│ 🟦 飞书 · 小明            │  ← sidebar.session.row.leading 平台标（仅 idle 行）
│ ● 重构设置页…             │
└──────────────────────────┘

点「IM」图标 → 主面板切到 IM 频道：

┌ IM 频道 ────────────────────────────────────┐
│ 飞书                    2 个账号 · 1 在线     │
│  ● 私聊 · 小明          2 分钟前             │
│  ● 群聊 · 研发群        运行中               │
│ Telegram                1 个账号 · 1 在线     │
│  ● 私聊 · pony          5 分钟前             │
└─────────────────────────────────────────────┘
```

- **独立主面板**（`main` keyed 槽 + `sidebar.panellist` 图标 + `ctx.layout.selectPanel()`）是官方结构（`client-ui-schedule` 先例），不是 hack；打开会话用 `ctx.uiWorkspace.openSession(target)`。
- **任务列表里 IM 会话仍然存在**（它们就是普通 DSH 会话）：`sidebar.session.row.leading` 加平台图标用于区分，点击行为不变。不要为了「频道」把会话从任务列表里过滤掉——那会破坏「同一会话两处都能进」的体验。
- 「IM 频道」面板里只做聚合浏览：按平台分组、显示私聊/群聊、最近活跃时间、运行中状态；右侧 `⋯` 提供「打开会话 / 重命名 / 解绑 / 静音」。
- 不做：劫持 `sidebar.workspaces`、DOM/CSS 注入、MutationObserver、私有 `__dshNativeTabs` 协议。**宁可少一个页签，也不写靠 DOM 猜测的 UI。**

### 4.4 聊天内体验（首版）

| 交互 | 表现 |
|---|---|
| 下任务 | 直接发文字（多段消息按合并窗口拼接，见 7.3） |
| 长回答 | 按平台长度上限自动分片（Telegram/飞书都是 4000），第 i/n 片加前缀 |
| 进度 | 首版：处理中不刷屏，仅回合结束后一条结论；P1 加状态表情 / typing |
| 工具审批 | 收到“请求执行 `xxx`，回复 批准 / 拒绝（5 分钟有效）”；群里只认任务发起者 |
| 交互提问 | 单选回序号或文字；多选用 `1,3` / `1、3` / 换行；也可直接回自定义答案 |
| 命令 | `/help` 看全部；`/new` 开新会话；`/status` 看当前任务；`/stop` 停止 |
| 文件 | P2：入站文件/图片交给当前会话；出站只回传 agent 明确 `present` 的文件 |

### 4.5 UI 上刻意不做的

- ❌ 不在设置页写大段说明文（说明放 README / 本文）；设置页只有短标签 + 控件。
- ❌ 不做自定义悬浮面板 / 悬浮聊天窗：原生槽位已支持折叠、分屏、拖出浮窗。
- ❌ 不在会话页加“IM 专属工具栏”：IM 只是来源，会话页保持原生。
- ❌ 不硬编码颜色/字号：只用 `--dsw-*` token 与原生组件（`Modal`/`Button`/`Pill`/`StateDot`/`Menu`/`SegmentedTabs`）。

---

## 5. 架构总览

### 5.1 数据流

```
                     IM 平台（Telegram / 飞书 …）
                          ▲            │
                 出站长连接│            │入站消息
                          │            ▼
┌─────────────────────────┴────────────────────────────────────────────┐
│ dsh web Host 进程（Cordis）                                           │
│                                                                      │
│  ┌──────────────┐   ┌────────────────────────────────────────────┐   │
│  │ Channel      │   │ ImEngine                                    │   │
│  │ Adapter      │──▶│  AccessGate → CommandGate → MergeGate →     │   │
│  │ telegram.js  │   │  SessionRouter → Injector                   │   │
│  │ feishu.js    │◀──│  Event bridge → Delivery → Journal          │   │
│  └──────────────┘   │  ApprovalBroker / QuestionBroker            │   │
│         ▲           └───────────────┬────────────────────────────┘   │
│         │                           │ ctx.agents / sessionController │
│  ┌──────┴───────┐   ┌───────────────▼────────────┐   ┌─────────────┐ │
│  │ AccountStore │   │ DSH Agent / Session        │   │ 状态目录      │ │
│  │ accounts.json│   │ （与 Web Chat 同一套）       │   │ $DSH_HOME/   │ │
│  └──────────────┘   └────────────────────────────┘   │ dsh-im/     │ │
│         ▲                                            └─────────────┘ │
│  ┌──────┴───────────────────────────────────────────────────────┐    │
│  │ HTTP 管理面 `/api/dsh-im/*`（connection.admit 认证围栏）       │    │
│  └──────────────────────────────▲───────────────────────────────┘    │
└─────────────────────────────────┼────────────────────────────────────┘
                                  │ fetch（同源、带 Cookie）
┌─────────────────────────────────┴────────────────────────────────────┐
│ 浏览器 Client bundle：settings.section / main + sidebar.panellist /   │
│ sidebar.session.row.leading（手写 ModuleLoader bundle，无构建）        │
└──────────────────────────────────────────────────────────────────────┘
```

### 5.2 包结构（对齐 `dsh-phone` / `dsh-system-hud`）

```
dsh-im/
├── package.json            # name/exports/engines/dsh.bundle/dsh.client
├── cordis.patch.yml        # insert: { id: dsh-im, name: '@ponydev/dsh-im', config: {...} }
├── lib/
│   ├── index.js            # Host 入口：inject、Config、apply、stateDir、日志、启动链
│   ├── accounts.js         # 账号/渠道配置模型 + accounts.json 原子读写 + allowlist/pending
│   ├── api.js              # /api/dsh-im/* 路由 + connection.admit 围栏 + 请求体限制
│   ├── credentials.js      # ctx.credentials 优先；缺失时 0600 secrets.json 兜底
│   ├── store.js            # 原子 JSON 状态（sessions / deliveries / seen / cursor）
│   ├── engine/
│   │   ├── engine.js       # 入站编排、注入、事件桥、生命周期
│   │   ├── access.js       # 群聊 @ / 私聊白名单 / 配对码
│   │   ├── commands.js     # 命令注册表 + 权限 + 文案
│   │   ├── sessions.js     # 聊天↔会话映射、恢复、轮换/接续/静音/解绑
│   │   ├── queue.js        # per-chat 串行队列 + 合并窗口 + 交互旁路
│   │   ├── approvals.js    # 审批 broker（wait→activate、5 分钟、一次性 token）
│   │   ├── questions.js    # 提问 broker（多题串行、单选/多选解析）
│   │   ├── delivery.js     # 三态投递、分片、重试、journal、补发
│   │   ├── progress.js     # 状态/typing（P1，可选）
│   │   └── media.js        # 入站图片/文件、出站文件（P2）
│   ├── channels/
│   │   ├── contract.js     # ChannelAdapter 契约（JSDoc 类型 + 能力说明）
│   │   ├── registry.js     # 平台元数据（label/字段/kind/能力）+ factory
│   │   ├── telegram.js     # 零依赖：fetch 长轮询 + offset cursor
│   │   └── feishu.js       # 懒加载 @larksuiteoapi/node-sdk
│   └── client.js           # 浏览器端 bundle（设置页 + IM 频道面板 + 会话行标 + i18n）
├── test-render.html        # 离线渲染页（浏览器直接打开，假数据，0 控制台错误）
├── locale/{zh,en}.json
├── scripts/
│   ├── check-i18n.mjs      # zh/en 键完全一致
│   ├── check-privacy.mjs   # 本机绝对路径 / 私有主机名 / 凭据
│   ├── check-shots.mjs     # 截图必须 harness 生成并登记
│   ├── smoke.mjs           # 离线：fake channel + 引擎断言（不触网）
│   └── release-notes.mjs
├── docs/                   # 本文 + research/ + screenshots/MANIFEST.md
├── AGENTS.md CONTRIBUTING.md RELEASE.md CHANGELOG.md README.md README.zh-CN.md LICENSE
└── .github/workflows/{ci.yml,release.yml}
```

硬约定（与另外四个插件一致）：

1. 路由用 `ctx.webServer.register({kind:'prefix'})` + `ctx.connection.admit(req)` 认证围栏；未认证 401/403，**不用** `ctx.connection.rpc.handle()`（web 组合下会失败）。
2. Host 与 Client 不互相 import；Client 不读文件/环境变量；数据只走 `/api/dsh-im/*`。
3. 核心零运行时依赖；渠道 SDK 只允许在 `channels/<platform>.js` 内 `await import()`，缺包时该渠道置灰并提示安装。
4. 日志脱敏：不打印 token / appSecret / 完整请求头 / 平台正文里的身份信息。
5. 发布只由 `v*` tag 触发；CHANGELOG 与 package 版本同步。

### 5.3 一条入站消息的生命周期

1. **渠道适配器**收到平台事件 → 归一化成 `ImMessage`（`chatId/userId/text/kind/addressed/messageId/media`）。
2. **去重**：`seen` 写入 `${accountId}:${messageId}`；已存在则丢弃（先写后处理）。
3. **准入**（`access.js`）：群聊未 @ → 忽略；私聊不在白名单 → 记 `pending` + 回一句“已申请，等待批准”；命令/审批答复走旁路判断。
4. **交互护栏**：若当前有未完成的审批/提问，优先按“答复”处理；否则若消息是 `/` 命令 → 命令执行器；否则继续。
5. **命令**（`commands.js`）：按账号的 `commandPermissions` + dm/group 判断；命中则执行并返回文本/卡片；未命中且以 `/` 开头 → 提示“未知命令”。
6. **合并窗口**（`queue.js`）：同一 `accountId:chatId` 的消息进 3s 窗口；超时或遇到下一条“非续写”消息即 flush，合并文本 + 全部来源 messageId。
7. **会话路由**（`sessions.js`）：`getOrCreate(accountId, kind, chatId)`；新会话 → `ctx.agents.create({sessionId, meta:{cwd,agentPreset}, agentOptions, setup})`；已有 → `agents.get` / `agents.resume`。
8. **注入**（`engine.js`）：
   - 纯文本 → `sessionController.prompt({requestId, sessionId, mode, content}, signal)`（与 Chat 同一入口）；
   - 图片/文件 → 先上传换 `receiptId`，同样走 `sessionController.prompt`；
   - 记录 actor（发起者 userId）与消息锚点，供审批/提问归属。
9. **agent 执行**：宿主照常跑回合；插件订阅 `session/event`、`agent/assistant-stream`（P1 流式）、`agent/inbox/*`（队列进度）。
10. **交互拦截**：`approval/request`、`user-questions/request` 事件在 `prepend` 阶段接管——仅当该 sessionId 有 IM 绑定时；否则原样 `next()` 交回宿主（网页继续处理）。
11. **出站**：`turn/end` 后从事件/快照取最终 assistant 文本 → `splitText()` 按 `maxMessageLength` 分片 → `adapter.send()` 逐片发送（共享 30s 重试预算）。
12. **三态判定**：每片结果归 `delivered / rejected / unknown`；只有“明确拒收”才按 `[0,1,3,8,20]s` 退避重试；整条一片未送达且全为 rejected → 进 `ready` 待补发。
13. **journal**：`requestId → 状态/分片/offset` 落 `deliveries.json`；30s 巡检 + 每条入站消息顺带触发补发（上限 20 条/轮）。
14. **文件回传**（P2）：只发送 agent 通过 `present`/文件工具明确交付的文件；失败逐文件提示，不阻断正文。
15. **收口**：进度状态 update（P1 状态表情）；`seen` 保留 2000 条；journal 按 7 天/1000 条清理。

### 5.4 宿主服务与事件依赖

| 依赖 | 用途 | 缺失时降级 |
|---|---|---|
| `ctx.webServer` | 注册 `/api/dsh-im` 前缀路由（`register({kind:'prefix', path})`，重复路径会抛错） | 无管理面，插件不启动（日志 + UI 提示） |
| `ctx.connection.admit` | 管理面认证（`{peer}` 或 `{rejection:401\|403}`；Host/Origin + 登录态） | 同上；**禁止绕过认证** |
| `ctx.agents`（`create` / `resume` / `get` / `withoutInitiator`） | 创建/接续 IM 会话（`create({sessionId, meta:{cwd,agentPreset}, agentOptions, setup})`） | 无法建会话 → 回复“宿主不支持” |
| `ctx.sessionController` / `ctx.sessionPersistence` | 注入（`prompt`）、停止（`cancel`）、冷读（`follow`）、模型目录（`modelCatalog` / `selectModel`）、会话列表（`list`） | 纯文字可退化为 `agents` 的 followup 路径；媒体输入必须要求该服务；缺列表 → **不剪枝** |
| `ctx.workspaceRegistry` / `ctx.uiWorkspace`（客户端） | 工作区列表、归档判断、打开会话、目录选择 | 只用默认 cwd；客户端打开会话退化为 `window.__dshSessionsOpen` 兼容探测 |
| `ctx.agentPresets` / `ctx.permissionPresets` / `ctx.agentDefaultModel` / `ctx.llm` | 预设挂载、权限选项、默认模型、模型目录 | 用宿主默认，不展示选择器 |
| `ctx.credentials` | 存平台凭据（`set/unset/describe/readRecord`） | 0600 `secrets.json` 兜底（明确风险提示） |
| `ctx.attachments` / `ctx.fileUploads` / `ctx.workspaceFiles` | 图片落盘、附件上传换 `receiptId`、文件回传读取 | 媒体能力关闭，文字不受影响 |
| 事件 `approval/request` / `user-questions/request`（waterfall，`{global:true, prepend:true}`） | IM 内接管审批与提问；返回答案即认领，`next()` 交回宿主 | 不接管：提示“请在网页处理” |
| 事件 `session/event` / `agent/assistant-stream` | 出站正文与流式增量 | 无法回复 → 插件不启动（核心依赖） |
| 事件 `agent/inbox/*` / `session/disposed` / `api-session/removed` | 队列进度、会话清理 | 可缺省，仅影响细节 |

> 关键约束 1：**可选服务一律 `ctx.get(name)` 读取并幂等降级**，不要把可选服务写进 `inject`——未 inject 时直接取属性会让 Cordis 打挂宿主（im-connect 注释里踩过，`src/engine/router.ts:299`）。
> 关键约束 2：管理面也可以用更省样板的 `ctx.connection.fetch.register({path, methods, requestBody:'buffered', fetch})`（挂在 `/api` 下、自带信任与认证）；本设计统一用 `webServer.register + admit`，与 PonyDev 现有三个插件保持一致，**二选一，不要混用**。

### 5.5 并发模型（五级串行域）

| 层级 | key | 目的 |
|---|---|---|
| 入站消息 | `accountId:chatId` | 同一聊天严格有序；不同聊天并行 |
| 路由操作 | `accountId` | 创建/接续/轮换/换绑不并发改映射 |
| 账号操作 | `accountId` | 启停/改配置/诊断不打架 |
| 人机交互 | `sessionId` | 审批与提问不同时抢屏 |
| journal/文件 | `sessionId` | 补发与文件投递有序 |

旁路（**必须有，否则死锁**）：`/stop`、审批答复、提问答复、`/delivery retry` 不排主队列，直接处理。

---

## 6. 渠道层

### 6.1 渠道契约（精简版）

```js
// lib/channels/contract.js —— JSDoc 描述，运行时只用 plain object
{
  id: 'telegram_ab12',        // 账号实例 id（<platform>_<hash>）
  platform: 'telegram',
  label: 'Telegram · pony',
  maxMessageLength: 4000,     // 引擎据此分片

  async start(),              // 建立长连接；抛错 = 启动失败
  async stop(),               // 关闭连接、清理定时器
  status(),                   // 人类可读状态（就绪/重连中/已停止/错误）
  setMessageHandler(fn),      // 入站回调 → engine.enqueue

  async send(chatId, text),   // 单分片发送；失败必须抛带分类的错误
  canDeliverDeferred(),       // 是否可后台补发
  async probe(),              // 诊断：只查平台身份/心跳，不发消息、不建新连接

  // 以下全部 optional，缺能力自动降级：
  beginReply(chatId),         // 流式编辑（P1）
  sendChoices(chatId, text, buttons),  // 原生按钮（P1）
  sendFile(chatId, {name, data}),      // 文件回传（P2）
  addStatusReaction(msg, state),       // 状态表情（P1）
  typing(),                   // 输入中（P1）
  authorizes(userId),         // 渠道本地白名单（三态）
  skipMerge,                  // 回调型渠道需要立即处理
}
```

能力旗标（元数据，设置页据此显示“支持/不支持”）：

| 旗标 | 说明 |
|---|---|
| `connection` | `websocket` / `long-poll` |
| `groupMention` | 群聊是否需要 @；取值 `mention` / `reply-or-mention` / `event-only` |
| `choices` | 原生按钮（P1） |
| `streaming` | 可编辑同一条消息（P1） |
| `files` | 入站/出站文件（P2） |
| `reactions` | 状态表情（P1） |
| `deferred` | 可后台补发 |

### 6.2 首批渠道（M0–M1）

| 渠道 | 版本 | 连接 | 凭据 | 长度 | 群聊规则 | 依赖 |
|---|---|---|---|---|---|---|
| **Telegram** | 0.1 | HTTP 长轮询 `getUpdates` + `offset`（落 `cursor.json`） | `token`（Bot Token） | 4000 | 私聊直通；群内 reply-to-bot 或 `@username` 实体；相册整组 | **零依赖**（Node 内置 `fetch`） |
| **飞书 / Lark** | 0.2 | WebSocket 长连接（`@larksuiteoapi/node-sdk` 的 `WSClient`） | `appId` + `appSecret` | 4000 | `mentions[]` 里包含本机器人 `open_id` 才算 @；@ 别人不触发 | `@larksuiteoapi/node-sdk`（约 29 MB，懒加载，optional peer） |

> 为什么先这两个：Telegram 零依赖、长轮询语义简单，适合把「准入 → 合并 → 会话映射 → 注入 → 三态投递」整条内核先跑通；飞书是日常主力，且它的 WebSocket + @ 判定 + 卡片降级能验证「需要 SDK 的渠道」这条路径。其余 7 个平台在 §6.3 按批次补齐。

Telegram 实现要点（来自 im-connect 的实战结论，`src/channels/telegram.ts`）：

- 已配置 Webhook 的机器人**拒绝启动**并提示先删 webhook，否则长轮询永远拿不到更新。
- offset 语义是 at-most-once：先持久化 offset 再处理会导致丢消息，先处理再持久化会重复；用 `seen` 去重 + 处理成功后写 offset。
- 群聊三种触发：reply-to-bot、`@username` 实体、命令；论坛 topic 用 `chatId:threadId` 编码会话键。
- `getMe` 用于诊断与获取 bot username（@ 判定）。

飞书实现要点：

- 群消息必须拿 `mentions[].id.open_id` 与机器人自身 `open_id` 比对（启动时查一次 `bot info` 并缓存）。
- 消息长度按 4000 切；首版纯文本发送，卡片/表格渲染后置。
- 卡片被拒/限流要能退纯文本（P1 做卡片时）；限流错误归 `DeliveryRejected` 让引擎退避。
- 首次接入需要飞书开放平台建机器人并开通消息事件权限；文档写清楚步骤（不替用户扫码建应用）。

### 6.3 后续渠道（对齐 im-connect，按批次交付）

| 批次 | 渠道 | 连接 | 关键前置 / 已知坑 | 依赖 |
|---|---|---|---|---|
| M3 | 微信 iLink | HTTP 长轮询（`getupdates`） | 仅私聊、单用户白名单（扫码者自动进）、回复条数有限（`skipInterimText` 抑制中间叙述）、媒体 CDN AES-128-ECB ≤50MB、token 失效连续 3 次要求重扫；**建议专用小号、默认关闭** | 零依赖（fetch + crypto） |
| M3 | 企业微信 | WebSocket（`@wecom/aibot-node-sdk`） | `skipMerge`（回调通道不能等合并窗口）、模板卡片只能在 5s 事件窗口内更新、回调帧 TTL 120s / 单聊天 20 帧 | `@wecom/aibot-node-sdk`（约 564 KB） |
| M3 | 钉钉 | Stream（`dingtalk-stream`） | 回复依赖上一条消息拿到的 `sessionWebhook`、AI Card 500ms 合帧（失败降级纯文本）、自定义机器人 20 条/分 | `dingtalk-stream`（约 68 KB） |
| M3 | QQ | 官方 WS 网关（v10 语义） | 被动回复依赖上一条 `msg_id`（没有就只能让用户重发）、markdown 被拒降纯文本、附件 ≤20MB | 零依赖；**仅扫码**用 `@tencent-connect/qqbot-connector` |
| M4 | Discord | Gateway WS v10 | 必须开 Message Content Intent，否则 4013/4014；自建 thread 内免重复 @；附件 ≤8 个 | 零依赖（内置 WebSocket） |
| M4 | Slack | Socket Mode | 双 token（xoxb + xapp）、频道内在线程里回复、Block Kit 菜单、`url_private` 只允许 `files.slack.com` | 零依赖 |

扫码 onboarding（M3）：飞书 / 钉钉 / 企业微信 / QQ / 微信 五套设备码轮询协议 + 本机二维码渲染；`saving` 阶段不允许取消（避免“机器人已建但本地没落盘”）。Telegram / Discord / Slack 不需要扫码，手填 token 即可。

### 6.4 依赖策略

| 依赖 | 谁用 | 是否必需 | 结论 |
|---|---|---|---|
| Node 内置 `fetch` / `WebSocket` / `crypto` | Telegram 及后续 Discord/Slack/QQ | 是 | 零依赖渠道的基础 |
| `@larksuiteoapi/node-sdk` | 飞书 / Lark | 飞书渠道必需 | **optionalDependency**；懒加载；缺包时飞书卡置灰并提示 `npm i` |
| `qrcode` | 扫码 onboarding（M3） | 否 | 到 M3 再引入；也可用前端纯 JS QR 生成，核心包保持零依赖 |
| 其它平台 SDK | M3 起的渠道 | 否 | 各自 optionalDependency，只有启用对应渠道的机器才需要装 |

> 结论：**M0–M2 真正的运行时依赖只有“装上飞书才需要”的 1 个**；M3 增加企微/钉钉/QQ 扫码三个可选依赖；核心库始终保持零依赖。

### 6.5 接入一个新平台的 checklist

1. `channels/registry.js` 增加元数据：label、凭据字段（secret 标记）、能力旗标、连接类型。
2. 新建 `channels/<platform>.js`，实现必选 5 项（start/stop/send/status/setMessageHandler）+ 可选能力。
3. 群聊 @ 规则写成纯函数并单测；不要信任“平台只在 @ 时推送”的假设（除企业微信这类确实如此的）。
4. 错误分类：把平台限流/明确拒收包装成 `DeliveryRejected`；其余一律 `unknown`。
5. 分片长度写进 `maxMessageLength`；验证长表格/围栏不被截断。
6. `probe()` 只做只读查询（身份/心跳），不建连接、不发消息。
7. 凭据字段写入 `registry`，由 `credentials.js` 统一落库，不在渠道内碰明文。
8. 补 fixtures（脱敏后的平台事件 JSON）+ 归一化单测；真机联调 checklist 落 docs。

---

## 7. 引擎语义

### 7.1 准入

```
入站消息
├─ kind=group
│   ├─ addressed=false → 忽略（不回复、不记录）
│   └─ addressed=true  → 放行（群内任何人可下任务）
└─ kind=dm
    ├─ account.privateAccess='all' → 有 userId 即放行
    ├─ userId ∈ allowlist → 放行
    ├─ 命令以 /pair 开头且配对码正确 → 放行并加入 allowlist
    └─ 否则 → 写入 pending（设置页待批准）+ 回一句“已申请访问，请在 DSH 设置中批准”
```

- 群聊**不按用户白名单卡**（DSH 原生 @ 已经表达了意图），但审批/提问只接受任务发起者。
- 私聊默认 `approved`；`all` 必须手动在账号设置里打开，UI 有风险提示。
- 配对码（P1）：设置页生成 6 位一次性码（10 分钟），用户在私聊发 `/pair 123456` 完成绑定；解决“手机上没登录 DSH 网页”的场景。
- 被拒消息**不进 agent、不落历史**，只回提示；`pending` 去重（同一用户 24h 只记一条）。

### 7.2 命令

**默认权限对齐 im-connect**：账号级 `commandPermissions.dm / group` 两个开关，缺省都开；**不做按用户白名单**（im-connect 里的 `users` 数组是只做格式兼容的死字段，我们不继承这个包袱）。需要收紧时按「账号 + 私聊/群聊」两档关。

命令表（按里程碑实现，未实现的命令明确回「该命令将在 x.y 提供」，不静默）：

| 命令 | 作用 | 里程碑 | 说明 |
|---|---|---|---|
| `/help` | 帮助 | M0 | 内置命令 + 宿主 `ctx.commands.list(agent)` 注册的命令 |
| `/id` | 显示 chatId / userId | M0 | 配白名单/排查用 |
| `/status` | 当前会话/任务状态 | M0 | 运行中、排队数、工作区、模型、权限 |
| `/stop` | 停止当前任务 | M0 | 旁路处理（不进主队列） |
| `/new`（`/clear`） | 轮换新会话 | M0 | 有未完成交互时先拦；旧会话保留 |
| 宿主命令透传 | `/compact` `/feedback` `/goal` 及插件注册命令 | M0 | `ctx.commands.execute(agent, line, [], signal)`（im-connect 同款） |
| `/sessions` `/session <n\|id>` | 列出/接续会话 | M1 | 分页；被别聊天占用时拒绝 |
| `/workspaces` `/workspace <n\|path>` | 列出/切换工作区 | M1 | 只允许宿主已登记工作区 |
| `/models` `/model` `/reasoning` | 模型与推理强度 | M1 | 走 `sessionController.modelCatalog/selectModel` |
| `/history` | 最近文字记录 | M1 | 只读 |
| `/menu`（`/m`） | 按钮菜单 | M2 | 依赖渠道按钮能力，缺能力降级文字菜单 |
| `/rename` `/fork` `/mute` `/unmute` `/unbind` | 会话管理 | M2 | 写操作，记审计日志 |
| `/delivery [retry id]` | 查看/重试补发 | M2 | 唯一允许把 unknown/blocked 再发的入口 |
| `/export` | 导出会话 ZIP | M2 | ≤32 MiB |

横切规则：

1. 命令解析器只认「整条消息以 `/` 开头且命令名在表内」；普通文本里出现 `/new` 不执行（im-connect 同款，防注入）。
2. `/help` 同时列出宿主注册命令；未知命令若宿主注册过 → 直接透传，否则回「未知命令」。
3. 命令回复用稳定 i18n key，zh/en 键完全一致（CI 强制）。
4. 命令执行写一行审计日志（账号/聊天/用户/命令/结果），不含参数原文。

### 7.3 合并窗口、队列、steer、中断

- **合并窗口**：默认 3s（可配 1–10s）。手机上打字经常分多段发，窗口把连续消息拼成一条注入；末段带 `..` = 继续等，`!!` = 立即提交（P1 支持）。
- **队列**：同一 `accountId:chatId` 串行；任务运行中再发消息默认排队，回合结束后自动注入下一条。
- **steer**：账号级开关；打开后新消息在“下一步边界”插入当前任务（`sessionController.prompt({mode:'steer'})`），适合“补充一句要求”；不打开则纯排队。
- **中断**：`/stop` → `sessionController.cancel`；账号停用/改模型/改工作区 → 取消该账号的输入作用域、清合并缓冲、清卡片与进度；插件卸载 → 退订事件、停定时器、**不**把 journal 记录标 blocked。
- **交互旁路**：审批/提问答复、`/stop`、`/delivery retry` 不进主队列。这是 im-connect 用注释写明的坑（`src/engine/gateway.ts:342-345`），必须保留。

### 7.4 会话路由

| 操作 | 语义 |
|---|---|
| `getOrCreate` | 有活动映射 → 取宿主 agent（活句柄 / `resume`）；无 → 新建会话并写映射 |
| `/new` / 切工作区 | `rotate()`：先建新会话成功，再把旧句柄挪到历史，解除本聊天对旧会话的活动登记 |
| `/sessions` 切换 | `bind()`：`adopted=true`（不套用账号默认配置），已被别聊天占用则拒绝 |
| `/unbind` | 标记 `detached`，保留历史元数据，不再投递 |
| `/mute` | 保留登记，不投递该会话输出 |
| 归档/删除 | 命中已归档 → 自动轮换；宿主删除会话 → 清理映射（先确认日志确实不存在） |

配置变更副作用：

- 改**模型/权限**：只卸载句柄，下次接续按新配置 resume（不换会话）。
- 改**工作区/预设**：`resetSessions`，下一条消息新建会话（避免历史会话漂移）。
- 改**发送方式**：只影响后续注入，不动会话。

### 7.5 注入

- 纯文本走 `sessionController.prompt({requestId, sessionId, mode, content}, signal)`——与 Web Chat 同一入口，复用会话级模型选择、附件校验、排队语义。
- 图片/文件：先按平台下载（限制大小/数量/域名白名单）→ 宿主附件服务上传换 `receiptId` → 作为 content part 提交。
- 首条消息决定会话标题（截断到 N 字，`titleSource='message'`）；宿主后续给出的标题不覆盖用户手动改名。
- `requestId`（UUID）是关联“注入 → 回合 → 投递 journal”的唯一键，**不要在注入路径之外另生成**，否则补发记录永远停在 waiting。

### 7.6 出站投递

```
turn 结束
 ├─ 取最终 assistant 文本（可抑制含 tool-call 的中间叙述）
 ├─ splitText(maxMessageLength) → 分片（围栏/表格整体装、序号前缀只加纯文字片）
 ├─ 逐片 send，共享 30s 预算；退避 [0,1,3,8,20]s
 ├─ 每片结果：delivered / rejected / unknown
 │    ├─ 全部 rejected 且一片未送达 → definite=true → journal=ready（可自动补发）
 │    ├─ 任一片 unknown → journal=unknown（只允许用户 /delivery retry，绝不自动重发）
 │    └─ 全 delivered → sent
 └─ 文件（P2）：正文成功后再发；逐文件失败提示，不阻断
```

> 这条“三态 + definite”是整个插件最值得照抄的设计：**送达未知 ≠ 失败**，把“可能已送达”当失败重发，用户就会收到两条甚至多条。

### 7.7 审批与提问

审批：

- 触发：宿主 `approval/request` 事件（`prepend`）；仅当 sessionId 有 IM 绑定时接管，否则 `next()` 交回宿主。
- 流程：`wait()` 挂起 → 把“批准/拒绝”提示**送达成功后** `activate()` → 此时才接受答复（两段式）；带一次性 token，旧卡批不了新审批。
- 答复：文字关键词（批准/同意/yes/allow，拒绝/不同意/no/reject/deny）或按钮（P1）；**群里只接受任务发起者**（发起者未知时不设限，但要记日志）。
- 超时：5 分钟，按**取消**处理（不是“拒绝”）；期间其他文字不会进入下一轮。
- 提示内容：从会话历史里找对应 `tool/call` 的参数摘要，超长参数明说“参数暂时无法读取”。

提问：

- 触发：宿主 `user-questions/request`（`prepend`），同样只对 IM 绑定会话生效。
- 一次请求多题 → 逐题串行；单选回序号/标签/自由文本；多选 `1,3` / `1、3` / 换行，允许混合自定义答案。
- 提问卡片未就绪时收到的答案回“详情仍在发送”，不吞答案也不提前当答案。
- 会话销毁/插件卸载 → reject（不是 resolve 空答案）。

### 7.8 断线与重启补发

- journal 文件 `$DSH_HOME/dsh-im/deliveries.json`，0600，版本化；记录 `requestId/sessionId/accountId/parts/offset/state/attempts/updatedAt`。
- 状态机：`waiting`（已注入未发送）→ `ready`（待补发）→ `sending` → `sent`；失败分支 `unknown / rejected / blocked / expired`。启动时 `sending` 一律改 `unknown`（可能已发出）。
- 巡检：30s 定时 + 每条入站消息顺带触发，每轮最多 20 条，游标轮转。
- 补发前提：渠道在线且 `canDeliverDeferred()` 为真、绑定仍是原会话、准入未变；否则 `blocked`。
- 补发内容**只读历史文字**，不重跑模型、不重放工具、不补文件；文案明确写“补发此前结果，不会重新执行任务”。
- `/delivery retry <id>` 是唯一能把 `unknown/blocked` 重新尝试的路径，提示“可能重复”。

### 7.9 幂等与去重

- `seen.json` 保留最近 2000 条 `${accountId}:${messageId}`；先写后处理（宁可少跑一次，不重复执行）。
- 平台消息无 ID 时用 `chatId + 时间 + 文本哈希` 兜底。
- 同一会话同一回合已有 `sent/unknown/sending` 记录时不重复补发。
- offset/cursor 持久化在 `$DSH_HOME/dsh-im/accounts/<accountId>/cursor.json`，与 seen 配合实现至少一次投递 + 去重。

---

## 8. 会话模型与工作区

### 8.1 标识

| 概念 | 形态 | 说明 |
|---|---|---|
| 账号实例 | `<platform>_<sha256(platform\0identity)[:12]>` | 同一平台多账号隔离；首个账号可兼容裸平台名（迁移用） |
| 会话 id | `im:<accountId>:<dm\|group>:<13 位时间戳>:<chatId>` | 时间戳单调递增防撞号；`isTaskSession` 用 `im:` 前缀排除 |
| 映射键 | `<accountId>:<dm\|group>:<chatId>` | `sessions.json` 活动绑定 |
| 历史键 | `history:<sessionId>` | 换绑后旧记录降级存放，避免丢历史 |
| 队列键 | `<accountId>:<chatId>` | 串行与合并窗口域 |

### 8.2 映射记录

```json
{
  "version": 1,
  "active": {
    "telegram_ab12:dm:123456": {
      "sessionId": "im:telegram_ab12:dm:1792850000000:123456",
      "accountId": "telegram_ab12",
      "kind": "dm",
      "chatId": "123456",
      "title": "修复登录页跳转",
      "titleSource": "message",
      "cwd": "/path/to/workspace",
      "agentPreset": "standard",
      "ownerUserId": "123456",
      "muted": false,
      "detached": false,
      "adopted": false,
      "updatedAt": "2026-10-26T06:00:00.000Z"
    }
  },
  "history": { "history:im:...": { "...": "..." } }
}
```

### 8.3 与网页的关系

- IM 会话在网页里可见、可继续聊：任务列表（`sidebar.workspaces`）里带平台图标，「IM 频道」面板里按平台聚合；网页里改的标题/模型会同步回映射（宿主标题事件）。
- 网页删除会话 → 插件清映射（校验日志确实不存在后再清；拿不到全量列表时跳过）。
- 网页新建的普通任务不会出现在「IM 频道」面板；IM 会话也不会出现在普通任务列表（`isTaskSession` 用 `im:` 前缀过滤）。
- 一个会话同一时刻只允许一个聊天绑定；`/sessions` 接续别人正在用的会话会被拒绝。

---

## 9. 配置、凭据、状态目录

### 9.1 `accounts.json`（非密文）

```json
{
  "version": 1,
  "defaults": {
    "provider": "", "model": "", "reasoningEffort": "",
    "cwd": "/path/to/workspace", "permission": "standard",
    "agentPreset": "standard", "mergeTimeoutSecs": 3
  },
  "accounts": {
    "telegram_ab12": {
      "platform": "telegram",
      "label": "Telegram · pony",
      "enabled": true,
      "receiveEnabled": true,
      "config": { "tokenRef": "dsh-im/telegram_ab12/token" },
      "assistant": { "provider": "", "model": "" },
      "agentPreset": "standard",
      "cwd": "/path/to/workspace",
      "permission": "standard",
      "commandPermissions": { "dm": { "enabled": true }, "group": { "enabled": true } },
      "privateAccess": "approved",
      "sendMode": "queue",
      "lastError": "",
      "lastCheckedAt": ""
    }
  },
  "allowlist": { "telegram_ab12": ["123456"] },
  "pending": { "telegram_ab12": [{ "userId": "999", "username": "someone", "time": 1792850000000 }] }
}
```

### 9.2 凭据

- 优先 `ctx.credentials`：key 形如 `dsh-im/<accountId>/<field>`；`accounts.json` 只存 `<field>Ref`，不存明文。
- 无 `ctx.credentials` 时兜底 `$DSH_HOME/dsh-im/secrets.json`（0600，仅当前用户），UI 明确提示风险。
- 浏览器回包永不包含 token/appSecret；日志只打字段名与 `***`。
- 删除账号时同步删凭据与 allowlist/pending。

### 9.3 状态目录

```
$DSH_HOME/dsh-im/                  # 默认 ~/.dsh/dsh-im
├── accounts.json                  # 账号/白名单/待批准/默认设置（0600）
├── sessions.json                  # 聊天↔会话映射（0600，原子写）
├── deliveries.json                # 交付 journal（0600，7 天/1000 条）
├── seen.json                      # 去重窗口（0600，2000 条）
├── secrets.json                   # 仅当宿主无 credentials 时存在（0600）
├── im.log                         # 轮转日志（2 MiB × 3，0600）
└── accounts/
    └── telegram_ab12/
        └── cursor.json            # 平台游标（offset / sync token）
```

写入规则：全部 `writeFileAtomicSync`（同目录临时文件 + fsync + rename）；损坏文件先改名备份再回落空表；备份失败宁可报错也不覆盖唯一副本。

### 9.4 HTTP 管理面

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/dsh-im/state` | 账号树 + 在线状态 + 待批准 + 会话分组 + 默认设置 |
| POST | `/api/dsh-im/accounts` | 新建账号（platform + config + settings） |
| POST | `/api/dsh-im/accounts/:id/settings` | 改模型/工作区/权限/命令权限/发送方式/备注 |
| POST | `/api/dsh-im/accounts/:id/receive` | 开/关接收消息 |
| POST | `/api/dsh-im/accounts/:id/reconnect` | 手动重连 |
| POST | `/api/dsh-im/accounts/:id/diagnose` | 诊断（只读探测） |
| POST | `/api/dsh-im/accounts/:id/remove` | 删除账号 |
| POST | `/api/dsh-im/accounts/:id/approve` `/deny` | 私聊准入 |
| POST | `/api/dsh-im/sessions/:sid/rename` `/remove` `/ensure` | 会话标题/清理/补挂载 |
| GET/POST | `/api/dsh-im/defaults` | 全局默认模型/工作区/权限 |
| POST | `/api/dsh-im/accounts/:id/qr/start` `/cancel` | P2 扫码 |

鉴权：

1. `ctx.connection.admit(req)` → `{peer}` 或 `{rejection:401|403}`；被拒直接返回，成功才进路由。**禁止绕过认证**（im-connect 用等价的 `connection.requestRejection(req)`，两者在 0.2.1-rc.2 都存在；本插件统一用 `admit` 与 PonyDev 现有插件一致）。
2. 写请求额外要求 `content-type: application/json` + 客户端头 `x-dsh-im-client: 1`（防 CSRF/跨站表单）。
3. 请求体上限 1 MiB；超限 413，不掐断连接。
4. 错误统一 `{ok:false, error:{code,message}}`，内部异常只记日志，不回宿主细节。

### 9.5 插件配置（cordis）

```yaml
# cordis.patch.yml
- insert:
    - id: dsh-im
      name: '@ponydev/dsh-im'
      config:
        stateDir: ''            # 空 = $DSH_HOME/dsh-im
        cwd: ''                 # 空 = 进程 cwd
        mergeTimeoutSecs: 3
        provider: ''            # 空 = 宿主默认模型
        model: ''
        agentPreset: standard
```

---

## 10. 安全与隐私

### 10.1 威胁模型

| 威胁 | 面 | 对策 |
|---|---|---|
| 陌生人私聊驱动 agent | 私聊入口 | 默认 `approved`；未批准只进 pending；配对码一次性 + 过期 |
| 群聊被刷/被滥用 | 群聊入口 | 必须 @；命令默认关管理类；每聊天限流（P2） |
| 冒充发起者批审批 | 审批 | 审批答复绑定任务发起者 userId；群里非发起者拒绝；一次性 token |
| IM 内容当指令注入 | 所有入站文本 | IM 文本只是任务内容；命令/审批/提问有独立解析器；不因 IM 文本改权限 |
| 管理面被跨站调用 | `/api/dsh-im/*` | `connection.admit` + JSON + 客户端头 + 同源 Cookie |
| 凭据泄露 | 凭据存储/回包/日志 | `ctx.credentials` 优先；回包掩码；日志脱敏；0600 兜底文件 |
| 文件外泄 | 出站文件 | 只发 agent 明确 present 的文件；不猜测路径；目录/符号链接不发送 |
| 恶意图片 URL | 媒体下载 | 平台 CDN 域名白名单；拒绝 redirect 到非白名单域；大小/数量上限 |
| 插件被卸载/重载导致双实例 | 生命周期 | `disposed` 标记；启动链串行；事件全部可退订 |
| 远程访问被绕过 | 部署 | 依赖宿主 `trustedHosts` + HTTPS 反代；插件不额外开口 |

### 10.2 定位：个人为主，小团队可用

im-connect 没有任何多租户/角色/配额概念：群聊 @ 即下任务（不绑定用户）、私聊需批准、命令权限只看 dm/group 不看人、审批只认任务发起者。**它本质是“一个人一台机器的远程入口”，群聊只是让互信的几个人共用一个助手。**

`@ponydev/dsh-im` 保持同一档位：一个 DSH 实例服务一个人；团队场景只承诺「一个群里多人可用、结果可见、审批只认发起者」，**不做**用户级配额、租户隔离、审计合规。若以后真要多人，再单独设计（见 §14.2 待确认项）。

### 10.3 权限边界（三个独立开关，别混）

| 权限 | 管什么 | 位置 |
|---|---|---|
| **准入** | 谁能驱动机器人 | 账号 `privateAccess` + allowlist/pending |
| **命令权限** | 哪个聊天类型能用斜杠命令 | 账号 `commandPermissions.dm/group` |
| **工具审批** | 单次工具调用是否放行 | DSH 宿主审批链路（插件只在 IM 里代理答复） |

三者互不替代：命令权限不授予私聊准入，私聊准入也不等于自动批工具。

### 10.4 日志

- 轮转文件 + 宿主 logger；只记 `账号/平台/会话/事件类型/耗时/错误码`。
- 不记：凭据、完整请求头、平台返回正文里的身份信息、用户消息原文（可选：只记长度）。
- `probe()`/诊断只回静态原因码，不回平台原文。

### 10.5 远程访问

- DSH 默认 loopback；远程使用 Tailscale / HTTPS 反代 + 宿主 `trustedHosts`，并在该地址登录。
- IM 侧不需要任何公网入口；不要为了“方便”把管理 API 暴露到公网。
- 远程访问配置不属于本插件职责，README 只写“如何安全地访问 DSH Web”。

---

## 11. 版本兼容与发布

| 项 | 约定 |
|---|---|
| `engines.dsh` | `>=0.2.1-rc.2 <0.5.0-0`（0.3.0-rc.4 已验证路由鉴权与槽位；0.4 起工作区目录改读 `environments.mainDirectory`，两种形状兼容；事件/服务名变更仍需按宿主公告复核） |
| 版本门机制 | **声明一个 `engines.dsh` 就够**：宿主的 `evaluatePluginCompatibility()` 在有 `engines.dsh` 时只看它、忽略 peerDependencies；不满足时 profile 启动记 `SkippedBundle`、安装期抛 `incompatible-version`。不要学 im-connect 撒 7 条 `@deepseek-ai/dsh-*` peer（易漏包、易与 pnpm 解析纠缠） |
| 启动自检 | 必需服务缺失（webServer/connection/agents/sessionController/事件）→ 插件不启动，日志 + 设置页横幅说明；管理面返回 503 并提示升级宿主 |
| 可选服务 | `ctx.get(name)` 读取，缺失即关闭对应能力（媒体/补发/预设选择器） |
| bundle | `package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml` 的 `insert`（可被 profile 后续 patch 再覆盖） |
| client 入口 | `exports["./client"]` 必须指向真实 bundle（如 `./lib/client.js`），否则宿主报 `declares dsh.client but exports no "./client" bundle`；`dsh.client.platform` 必填且只认 `"web"` |
| client 依赖 | `dsh.client.inject` 是**信息性包依赖边**（不是 Cordis 注入）；`external` 只能声明超出「客户端基线 11 词条」的模块。手写 bundle 的 `require()` 只能用基线（react/react-dom/`@deepseek-ai/cordis`/zod/ui-slots/ui-primitives/dockkit 等） |
| 版本号 | semver；`0.x` 阶段 minor 提升即可含行为变化，但需 CHANGELOG 写清楚 |
| 发布 | 只由 `v*` tag 触发 GitHub Actions：门禁（i18n/privacy/shots）→ smoke → `npm publish`（Trusted Publishing，OIDC）→ GitHub Release |
| CHANGELOG | 每个版本必须有 `## <semver> — <YYYY-MM-DD>`；release-notes 从 CHANGELOG 抽正文 |
| i18n | zh/en 键完全一致，CI 强制；文案用稳定 key |
| 隐私 | 不提交真实凭据/聊天 ID/本机绝对路径；截图只允许离线 harness + 假数据并登记 |

兼容策略：

- **不侵入宿主内部结构**：只用公开服务与公开事件；不用 `prepend` 抢事件之外的 wrap/patch。
- 每个宿主大版本升级前跑一遍“事件/服务依赖表”（5.4）自检。
- 宿主事件缺失时降级路径必须明确（例如审批无法接管 → 提示去网页），不能静默失败。

---

## 12. 里程碑

> 人日为单线程估算，不含平台账号申请/审核等待。

### M0 · `0.1.0` Telegram 闭环（约 15–20 人日）

范围：

- Host 骨架：bundle 注册、状态目录、accounts.json、日志、启动链、API 骨架。
- Telegram 渠道：长轮询、offset 持久化、去重、私聊/群聊 @ 判定、分片发送、诊断。
- 引擎：准入（仅 approved）、命令（`/help /id /status /stop /new /clear` + 宿主命令透传）、审批/提问基础接管（文字答复、5 分钟超时、发起者校验）、合并窗口、per-chat 队列、会话映射、注入、事件→投递、三态 + journal。
- Client：设置页账号管理（增删/启停/模型/工作区/权限/私聊准入/诊断/待批准）+ IM 频道主面板（`main`+`sidebar.panellist`）+ 会话行标识；`test-render.html` 离线渲染验证。
- 门禁：i18n / privacy / smoke；CI + release workflow。

验收：

1. 手机 Telegram 发一句需求 → 本机 agent 执行 → 聊天里收到完整回复（长回答正确分片）。
2. 连续发 3 段话 → 合并成一条任务注入；任务运行中再发 → 排队，结束后自动执行。
3. 工具审批 → 聊天里回复“批准”继续；5 分钟不回 → 取消并提示。
4. 私聊陌生人 → 收到“已申请”，设置页出现待批准；批准后可对话。
5. 停止 DSH 进程再启动 → 映射恢复，历史会话在任务列表 / IM 频道面板可见；未送达结果可补发。
6. 关掉网络 10s → 恢复后消息不丢、不重复。

### M1 · `0.2.0` 飞书 + 交互增强（约 10–14 人日）

- 飞书渠道（WS 长连接、@ 判定、4000 分片、SDK 懒加载 + 缺包降级）。
- 审批/提问增强：两段式 `wait→activate` + 一次性 token + 按钮（有能力的渠道）。
- 私聊准入（网页批准；配对码视 §14.2 确认结果）；`/sessions /workspace /model`；会话静音/解绑。
- 状态表情 / typing（平台能力允许时）。
- 图片输入（下载 → 附件 → 注入）。

验收：飞书群里 @ 机器人能下任务；审批在群里由发起者回复生效；手机拍图提问可被理解。

### M2 · `0.3.0` 文件、补发、菜单（约 8–12 人日）

- 入站文件（≤4 个 / ≤20 MiB）；出站文件回传（present 交付）。
- `/delivery` + 后台补发完整化；`/export`。
- 原生按钮菜单（`/menu`）+ 选择卡片降级链。
- 限流与配额保护（每聊天每分钟条数、每账号每日注入上限）。
- 连接诊断面板完善。

### M3 · `0.4.0` 国内渠道 + 扫码（约 25–35 人日）

- 微信 iLink（6–8 人日）：官方协议、扫码登录、仅私聊、专用小号、`skipInterimText`、媒体 AES-128-ECB；**默认关闭**，设置页明示风险。
- 企业微信（4–6 人日）：`@wecom/aibot-node-sdk`、`skipMerge`、模板卡片 5s 窗口、回调帧 120s TTL。
- 钉钉（4–6 人日）：`dingtalk-stream`、`sessionWebhook` 回复依赖、AI Card 失败降级纯文本。
- QQ（4–6 人日）：官方 WS 网关、被动 `msg_id` 窗口、markdown 降级。
- 扫码 onboarding（8–12 人日）：飞书 / 钉钉 / 企微 / QQ / 微信 五套设备码协议 + 本机二维码渲染 + `saving` 阶段不可取消。

### M4 · `0.5.0` 国际渠道（约 8–12 人日）

- Discord（4–6 人日）：Gateway v10、Message Content Intent、自建 thread 免 @、附件 ≤8。
- Slack（3–5 人日）：Socket Mode、双 token、线程内回复、Block Kit 菜单。
- 语音消息转文字：评估后再定（不算在估时内）。

### 里程碑闸门

每个里程碑必须同时满足：离线 smoke 全过、i18n/privacy 门禁过、README/CHANGELOG 更新、真机验收清单勾完、无 P0 安全项。**任一不满足不发版。**

---

## 13. 测试与验收

### 13.1 离线测试（不触网）

| 层 | 内容 |
|---|---|
| 纯函数单测 | `splitText`（围栏/表格/序号前缀）、session id 生成/解析、准入决策、命令解析、三态判定 |
| 渠道归一化 | 脱敏后的平台事件 JSON → `ImMessage` 断言（Telegram/飞书 fixtures） |
| 引擎回路 | `smoke.mjs` 注入 fake channel：入站 → 合成 agent 事件 → 断言投递文本/分片、审批答复、提问解析、journal 状态 |
| 存储 | 原子写、损坏文件备份回落、seen 去重、映射换绑/历史保留 |
| i18n | zh/en 键一致、无硬编码中文 |
| Client 渲染 | `test-render.html` 离线加载 bundle：三个槽位假数据渲染，浅/深色 × 中文/英文，控制台 0 错误 |
| 宿主 API 契约 | 用安装态 DSH 的 `.d.ts` / shell bundle 核对槽位名、`SlotCore.register` 选项、事件签名；槽位不存在（如 `sidebar.channels`）时用 `ctx.slots.inject` 静默跳过，不报错 |

### 13.2 真机联调 checklist

Telegram：

1. 建 bot、拿 token、确认无 webhook。
2. 私聊 `开始` → `/id` 拿到 userId → 加入白名单。
3. 单条/多段/超长（>4000）/Markdown 表格回复。
4. 群聊 @ 与不 @；回复机器人消息。
5. 断网重连、重启恢复、重复消息去重。
6. 审批批准/拒绝/超时；提问单选/多选/自定义。

飞书：

1. 开放平台建应用、开消息事件、拿 appId/appSecret、加机器人进群。
2. 群 @ 与 @ 他人；私聊准入。
3. 长文本分片、卡片不可用时的纯文本路径。
4. 图片输入。
5. 与 Telegram 相同的可靠性场景。

### 13.3 回归场景（每次发布）

- 插件卸载/重载不双开、不丢 journal、不把记录标 blocked。
- 宿主删除会话后映射清理正确；拿不到会话列表时不误删。
- 账号停用/改模型/改工作区后不向旧会话残留注入。
- 管理 API 未登录 401、跨站 403、超大请求 413。

---

## 14. 风险与未决问题

### 14.1 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 飞书 SDK 体积大（约 29 MB，17 MB 是 `.d.ts`） | 安装成本、CI 体积 | 懒加载 + optionalDependency；只在启用飞书时要求安装；评估“HTTP + 自建 WS”替代（成本高，暂不做） |
| DSH 0.3 改事件/服务名 | 插件可能整体失效 | 启动自检 + 版本门 + 不侵入宿主内部；升级前跑依赖自检 |
| 审批接管依赖 `approval/request` 事件 | 宿主不提供时无法 IM 内批 | 降级为“请在网页批准”，不静默失败 |
| 群聊滥用/额度消耗 | 模型费用、上下文被刷 | 默认对齐 im-connect（命令开）；M2 加每聊天限流 + 每账号每日注入上限，设置页可一键收紧群聊命令 |
| 微信/QQ 协议变化快 | 渠道易碎 | M3 接入；只走官方能力、默认关闭微信、不做逆向 |
| 多账号身份冲突 | 数据串号 | accountId 派生规则 + 裸 id 迁移兼容 + 会话键带账号实例 |
| 手机端没有 DSH 网页登录态 | 无法批准私聊 | 配对码（待确认）或先手机浏览器登录一次 DSH |
| 送达未知导致重复回复 | 用户体感差 | 三态 + definite + 只允许手动 retry |

### 14.2 已定 / 待确认

**已定（2026-10-26）**

| 项 | 决定 |
|---|---|
| 渠道范围 | 按 im-connect 的 9 个平台，分 M0–M4 四批交付（见 §6.3、§12） |
| 飞书 SDK | 接受 `@larksuiteoapi/node-sdk`（约 29 MB，懒加载 + optional） |
| 个人 / 团队 | 与 im-connect 同档：个人为主、互信小团队可用；不做多租户与用户级配额 |
| 微信 iLink | 跟随 im-connect 纳入 M3：官方协议、默认关闭、专用小号、UI 明示风险 |
| 默认命令权限 | 对齐 im-connect：dm/group 都开；命令集按 §7.2 里程碑实现，宿主命令透传 |

**待确认**

1. **语音消息**：要不要接（宿主有 speech-to-text，但平台侧音频授权/格式要先评估）。
2. **群聊管理类命令**：`/new /workspace /model` 在群里是否要保持「不二次确认」（im-connect 行为），还是加一次性确认？
3. **配对码**：M1 是否要做 `/pair <code>`（方便手机端批准私聊），还是只靠网页批准？
4. **文档语言**：README 中文为主 + 英文简版，还是双语完整？

---

## 附录 A：im-connect 逆向证据索引

| 主题 | 文件 | 关键结论 |
|---|---|---|
| 分层与模块地图 | [research/core-engine.md](research/core-engine.md) | 40 个模块职责/行数/导出；入站 20 步数据流；5 级串行域 |
| 会话映射与恢复 | [research/core-engine.md](research/core-engine.md) | `channel:kind:chatId` + `im:` 前缀；双键映射；三段式启动恢复 |
| 审批/提问/命令 | [research/core-engine.md](research/core-engine.md) | 两段式审批、5 分钟超时、多题串行、完整命令表 |
| 渠道契约与 9 平台矩阵 | [research/channels.md](research/channels.md) | 连接方式/凭据/@ 规则/长度/卡片/文件/重连；扫码状态机 |
| 依赖与体积 | [research/channels.md](research/channels.md) | 5 个依赖体积；首版只需飞书 SDK；零依赖渠道清单 |
| 客户端 UI 与宿主 API | [research/ui-host-api.md](research/ui-host-api.md) | 设置页/主面板/会话行槽位；宿主服务与事件；bundle 加载 |
| 宿主扩展面速查 | [architecture-surfaces.md](architecture-surfaces.md) | 可用槽位表、服务/事件签名、打包与版本门、脆点清单 |

> 逆向对象：`~/.dsh/profiles/web/node_modules/@michengai/dsh-im-connect`（v1.0.9）与 DSH `0.2.1-rc.2` 安装态。均为**读代码结论**，未经真机验证的部分在各自笔记的“未验证项”里列明。

## 附录 B：术语

| 术语 | 含义 |
|---|---|
| 账号实例 | 一个平台下的一套凭据 + 配置，id 形如 `telegram_ab12` |
| 聊天键 | `${accountId}:${kind}:${chatId}`，映射表的活动键 |
| 会话 id | `im:<accountId>:<kind>:<时间戳>:<chatId>` |
| 回合 | 一次用户输入触发的 agent 执行（turn） |
| 注入 | 把 IM 消息提交给 DSH 会话（`sessionController.prompt`） |
| 投递三态 | `delivered` / `rejected` / `unknown` |
| 补发 | 从历史文字恢复未送达结果，不重跑任务 |
| 合并窗口 | 把同一聊天连续多段消息拼成一条注入的时间窗 |
| 旁路 | 不进主串行队列、立即处理的交互消息 |

---

## 修订记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1 | 2026-10-26 | 初稿：定位、三方案对比、UI/架构/引擎/安全/里程碑，附三份逆向笔记 |
| v1.1 | 2026-10-26 | 按确认更新：渠道范围对齐 im-connect 9 平台并分 M0–M4 四批；飞书 SDK 29MB 接受；定位明确为「个人为主、小团队可用」；微信 iLink 纳入 M3（默认关闭）；默认命令权限对齐 im-connect（dm/group 都开、不做 per-user） |

*本文是设计草案，尚未创建 `@ponydev/dsh-im` 仓库与代码。下一步：按 M0 范围建仓，先写离线 smoke + fake channel，再接 Telegram。*
