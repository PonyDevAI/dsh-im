# AGENTS.md — dsh-im 项目规范（AI / 自动化代理）

本文件是**在这个仓库里工作时必须遵守的项目级规范**。全局规范见 `~/.dsh/AGENTS.md`；本文件只写项目特有约束。架构、里程碑与取舍见 [`docs/DESIGN.md`](docs/DESIGN.md)，Host ⇄ Client 协议见 [`docs/api-contract.md`](docs/api-contract.md)。

## 0. 一句话

DSH Web 插件：把 Telegram / 飞书等即时通讯接到本机 DSH——在聊天里下任务、收回复、批工具、答问题；一个聊天 = 一个可回看的 DSH 会话。

**能力边界**：只做出站长连接（HTTP 长轮询 / WebSocket），不需要公网 webhook、不做多租户、不做插件自更新、不做逆向个人号协议。0.6（M5）已实现 9 个平台（Telegram、飞书/Lark、钉钉、企业微信、微信 iLink、QQ、Discord、Slack）+ 扫码绑定（5 平台）+ 文字/图片/文件双向、按钮回调、会话命令、限流、飞书/Slack 渲染增强——渠道覆盖与 im-connect 对齐。IM 只是入口，工具审批 / 权限预设 / 沙箱仍由 DSH 宿主决定，IM 不能绕过。

关键标识（改动前先确认一致）：包名 `@ponydev/dsh-im`，插件 id `im`，路由前缀 `/im`，状态目录 `$DSH_HOME/im`，i18n NS `dsh-im`，engines.dsh `>=0.2.1-rc.2 <0.5.0-0`。

## 1. 目录与职责

```
lib/index.js       Host 入口：/im 路由、connection.admit 认证围栏、启动链、日志、状态目录
lib/api.js         管理面端点（state / account.* / session.* / delivery.retry / qr.*）
lib/accounts.js    账号 / 白名单 / 待批准 + accounts.json 原子读写
lib/credentials.js 凭据桥（ctx.credentials 优先；无则 0600 secrets.json 兜底）
lib/store.js       原子 JSON 状态（0600、tmp+fsync+rename、损坏先备份）
lib/log.js         轮转日志 + redact() 脱敏
lib/manager.js     账号生命周期（启停 / 重连 / 诊断 / 启动链）
lib/engine/        准入、命令、队列、会话映射、审批、提问、媒体与文件、按钮令牌、限流、三态投递与 journal
lib/engine/qr/     PairingHub + 飞书/钉钉/企微/微信 connector + 本地二维码渲染
lib/channels/      contract.js 渠道契约；registry.js 平台元数据；telegram / feishu / dingtalk / wecom / weixin / qq / discord / slack 适配器
lib/client.js      手写 ModuleLoader bundle：设置页 + IM 频道面板 + 会话行标识 + i18n
cordis.patch.yml   bundle patch（插入 id: im + 默认配置）
locale/            zh / en 元数据（title / description）
test-render.html   离线 UI 渲染页（假数据，浏览器直接打开，0 控制台错误）
scripts/           门禁与离线测试（check-i18n / check-privacy / check-shots / check-ui / release-notes / smoke / test-*.mjs / render-test）
docs/              DESIGN.md、api-contract.md、qr-onboarding.md、9 个渠道文档、architecture-surfaces.md、research/、screenshots/MANIFEST.md
```

**约束**：Host 与 Client 不能互相 import；Client 不读文件 / 环境变量；跨端数据只走 `/im` 的 JSON 协议（见 `docs/api-contract.md`）。核心零运行时依赖；平台 SDK 只允许在 `channels/<platform>.js` 内懒加载。

## 2. 修改前必须做

1. `git status`、`git log --oneline -3` 确认工作区状态；
2. 改协议字段先改 [`docs/api-contract.md`](docs/api-contract.md)，再同时改 Host 与 Client；
3. 新增平台：先在 `lib/channels/registry.js` 补元数据（label / 凭据字段 / secret 标记 / 能力旗标 / 连接类型），再新建 `lib/channels/<platform>.js` 实现契约；不要在内核里写平台分支；
4. 涉及安全不变量（认证、准入、审批归属、凭据、投递三态）的改动，先在本文件第 5 节核对，改动必须能说明为什么不破坏它。

## 3. 提交前必须通过

```bash
npm run check              # 语法 + i18n + 隐私 + 截图来源 + UI 门禁（check-ui）
npm run smoke              # 离线引擎冒烟（fake channel，不触网，37 项断言）
npm test                   # 全部 test-*.mjs 离线单测（10 组 / 257 项：9 渠道 + 命令 + 扫码）
npm run check-i18n         # 单独跑 i18n（zh/en 键完全一致）
node scripts/check-ui.mjs  # 单独跑 UI 门禁（lib/client.js 的 token / 字号 / 圆角 / 槽位）
npm pack --dry-run         # 发布内容检查
```

其中 `npm run check` 含三道仓库门禁：`scripts/check-privacy.mjs`（本机绝对路径 / 私有主机名 / 真实凭据 / 私钥）、`scripts/check-shots.mjs`（docs 下每张截图必须在 `docs/screenshots/MANIFEST.md` 登记且来源为 `scripts/*.mjs`）、`scripts/check-ui.mjs`（client.js 的 require 白名单 / 无 console / token 颜色 / 字号圆角白名单 / 四槽位 + locale）。CI 重复执行以上检查；失败不合并。

## 4. 代码规范

- plain ESM、Node `>=22.5`、**无构建**：不引入 TypeScript 编译链 / 打包器 / 运行时框架依赖；
- 渠道只实现 [`lib/channels/contract.js`](lib/channels/contract.js) 定义的 `ChannelAdapter`：必选 `start/stop/status/setMessageHandler/send`，其余能力 optional，缺能力自动降级；`send()` 失败必须抛分类错误（明确拒收抛 `DeliveryRejected`，其余视为送达未知）；
- 可选宿主服务一律 `ctx.get(name)` 读取并幂等降级，**不要**把可选服务写进 `inject`（未 inject 直接取属性会把宿主打挂）；
- 状态文件只用 `lib/store.js` 的原子写：目录 0700、文件 0600、`tmp + fsync + rename`；解析失败先备份 `.corrupt-<ts>-<pid>` 再回落空表，绝不覆盖唯一副本；
- 账号 id = `<platform>_<sha256(platform\0identity)[:12]>`；会话 id = `im:<accountId>:<dm|group>:<13 位时间戳>:<chatId>`；映射键/队列键见 `docs/DESIGN.md`；
- 文案全走 i18n 稳定 key（如 `im.account.add`），zh/en 键**完全一致**，由 `scripts/check-i18n.mjs` 强制；不要在 UI 里硬编码中文；
- 日志只用 `lib/log.js` 的 `redact()` / `oneLine()` 后落盘；不打印凭据、完整请求头、平台正文里的身份信息；
- 错误统一 `{ ok:false, error:{ code, message } }`；内部异常只记日志，不把宿主细节回传前端。

## 5. 安全不变量（不可破坏）

1. **管理面认证**：`/im` 下所有请求先过 `ctx.connection.admit(req)`，未认证 401/403 直接返回；写请求必须校验 `x-dsh-im-client: 1`；请求体上限 1 MiB、只收 JSON；禁止绕过认证或让 IM 消息改权限。
2. **私聊默认仅已批准**：`privateAccess: 'approved'` 时只有白名单用户可驱动 agent；未批准只写 `pending` 并回提示，**不进 agent、不落会话历史**；`'all'` 必须用户手动打开。
3. **群聊必须 @**：未 addressed（@ 或回复 bot 消息）的群消息直接忽略，不回复、不记录。
4. **审批 / 提问归属**：只接受该任务发起者 `userId` 的答复（群里尤其）；审批两段式（提示送达成功后才接受答复）+ 一次性 token + 5 分钟超时按取消处理。
5. **凭据不落地明文到非私有位置**：优先 `ctx.credentials`（key `dsh-im/<accountId>/<field>`）；无该服务时 `$DSH_HOME/im/secrets.json`（0600）。`accounts.json` 只存 `<field>Ref`；接口回包只给字段名（`configuredKeys`）；前端永远拿不到明文。
6. **投递三态**：`delivered / rejected / unknown`。只有 `DeliveryRejected`（平台明确拒收）允许自动退避重试；**送达未知绝不自动重发**，只能手动 `/delivery retry`。journal 里启动时 `sending` 一律改判 `unknown`。
7. **状态与日志**：`$DSH_HOME/im` 目录 0700、文件 0600、原子写；轮转日志脱敏；不记用户消息原文（可选只记长度）。
8. **诊断只读**：`probe()` 只做只读查询（身份 / 心跳），不建新连接、不发消息；只回静态原因码，不回平台原文。
9. **不引入高风险面**：不做公网 webhook 入口、不做插件自更新、不做多租户、不逆向个人号协议；远程访问依赖宿主 `trustedHosts` + HTTPS 反代。
10. **不提交隐私**：禁止真实凭据 / 真实聊天 ID / 本机绝对路径 / 私有主机名；示例值用 `<token>`、`123456789:AAH...` 之类占位符。

## 6. UI 规范（DSH 原生）

- 只用 `--dsw-*` token 与 DSH primitives，禁止硬编码色值 / 字号（fallback 除外）；
- 位置：① 设置 → **IM**（`settings.section`）；② **IM 频道**主面板（`sidebar.panellist` + `main` keyed + `ctx.layout.selectPanel()`）；③ 会话行平台标识（`sidebar.session.row.leading`，仅 idle 行）；打开会话用 `ctx.uiWorkspace.openSession()`；
- 不用 DOM / CSS 注入、MutationObserver、私有页签协议，不劫持 `sidebar.workspaces`；槽位不存在时用 `ctx.slots.inject` 静默跳过，不报错；
- 文案全走 i18n；凭据字段只显示掩码；诊断只显示「通过 / 失败 / 未验证 + 耗时 + 静态原因码」，不显示平台正文、凭据、真实 ID；
- 设置页只放短标签 + 控件，不写大段说明文（说明放 README / DESIGN）；
- **UI 数值白名单**（`scripts/check-ui.mjs` 强制）：字号只允许 `9.5 / 11 / 12 / 13 / 14 / 16 / 20`（px）；圆角只允许 `4 / 8 / 12 / 16 / 999`（px）以及 `50%`（8 = DSH radius-sm，表单控件用）；新增值先改本规范与脚本，再使用；
- **品牌图标**：平台 Logo 用内联 SVG（真实品牌图形），品牌色只允许写在 client.js 的 `// #region brand-icons … // #endregion brand-icons` 内（门禁放行该 region）；图标路径来源与商标声明见 README「品牌图标与商标」，新增平台时同步更新 `BRAND_ICONS` 与声明；
- **客户端 bundle 约束**（`scripts/check-ui.mjs` 强制）：只允许 `require('react')` / `require('react-dom')` / `require('@deepseek-ai/dsh-client-ui-primitives')`；禁止 `console.*`；颜色只能出现在 `var(--dsw-*, fallback)` 或 `var(--ds-*, fallback)` 里；
- 四个槽位必须注册（`settings.section` / `main` / `sidebar.panellist` / `sidebar.session.row.leading`），且必须 `ctx.locale.register(NS, { zh, en })`（NS = `dsh-im`）；
- 离线自测用 `test-render.html`（假数据，浅/深色 × 中/英），**不要重启 dsh 做 UI 自测**；截图必须由离线 harness 用假数据生成并在 `docs/screenshots/MANIFEST.md` 登记，禁止真机 / 真实账户截图。

## 7. 版本与发布

- 版本号语义化；`0.x` 阶段 minor 提升可含行为变化，但必须在 CHANGELOG 写清楚；
- **发布只由 `v*` tag 触发**（`.github/workflows/release.yml`），禁止手动 `npm publish`；
- 每个版本必须更新 `CHANGELOG.md`（`## <semver> — <YYYY-MM-DD>`），GitHub Release 正文从它抽取（`scripts/release-notes.mjs`），缺失时发布失败；
- npm Trusted Publishing（OIDC）：`PonyDevAI/dsh-im` + workflow `release.yml`，**不使用** `NPM_TOKEN`；
- 版本门：只声明 `engines.dsh`（`>=0.2.1-rc.2 <0.5.0-0`），不撒 `@deepseek-ai/dsh-*` peerDependencies；宿主大版本升级前先核对事件 / 服务依赖表。

## 8. 提交规范

- 提交信息用 Conventional Commits（`feat:` / `fix:` / `docs:` / `chore:` / `test:` / `refactor:`）；
- 作者使用全局 git config（`Pony <205503242+jmaubay7@users.noreply.github.com>`），不写 AI 名称、不加 `Co-authored-by`；
- 只提交本次任务相关改动；不提交 `node_modules/`、`*.tgz`、`secrets.json`、真实凭据、真实聊天截图、本机绝对路径；
- 提交前必须跑第 3 节的全部检查；改 UI 额外自查 `test-render.html`。
