# 发布规范（自动发布 · Tag 触发）

本项目**不手动 `npm publish`**。发布唯一入口是**推送 `v*` tag**，由 GitHub Actions 自动完成。

## 一、链路总览

```
git push --follow-tags
        │
        ▼
GitHub Actions: .github/workflows/release.yml   (触发: push tags: v*)
  1. 校验 tag 与 package.json 版本一致（不一致 → 失败，防误发）
  2. 门禁：语法 + i18n 键一致性 + 隐私（本机路径/私有主机名/凭据）
           + 截图来源（MANIFEST）+ UI 门禁（check-ui）
  3. 离线 smoke（37 项）+ 全部 test-*.mjs 单测（257 项）
  4. npm Trusted Publishing（OIDC）发布，附 SLSA provenance
     - 版本已存在则跳过（幂等，可安全重跑）
  5. 从 CHANGELOG.md 抽取当前版本条目（缺失/为空 → 失败）
  6. gh release create：正文 = 第 5 步产物
```

CI（`.github/workflows/ci.yml`）在 push `main` / PR 时只跑检查（`npm run check` + `npm run smoke` + `npm test` + `npm pack --dry-run`），**不会发布**。

## 二、CHANGELOG 与 Release 正文（强制）

- **每个版本必须在 `CHANGELOG.md` 有对应 `## <semver> — <YYYY-MM-DD>` 条目**，缺失或正文为空时 release workflow 直接失败（`scripts/release-notes.mjs` 退出码 1）；
- GitHub Release 正文 = 自动从 CHANGELOG 抽取当前版本条目（不是全文、不是手写）；
- 分类固定：`新增` / `变更` / `修复` / `移除` / `安全` / `已知限制`（无内容的分类省略）；
- 写「用户可感知的变化」，不写实现流水账；`### 测试` 可单独一节写测试数量变化。

本地预演（打 tag 前跑一次，确认能抽到正文）：

```bash
node scripts/release-notes.mjs /tmp/release-notes.md
cat /tmp/release-notes.md
```

## 三、认证方式（OIDC，永不过期）

使用 **npm Trusted Publishing（OIDC）**：GitHub Actions 用工作流身份直接换取 npm 发布权限，**不需要 `NPM_TOKEN` secret、不需要 OTP、不会过期**。

npm 包设置 → Trusted Publisher → GitHub Actions，三项必须与仓库完全一致：

| 项 | 值 |
|---|---|
| Package | `@ponydev/dsh-im` |
| Organization or user | `PonyDevAI` |
| Repository | `PonyDevAI/dsh-im` |
| Workflow filename | `release.yml` |

- workflow 权限：`id-token: write` + `contents: write`，不引用任何 npm token；
- 发布包自动获得 `dist.attestations.provenance`（SLSA v1）。

### 首次发布（包在 npm 上还不存在时）

Trusted Publisher 只能在**已存在的包**的设置页里配置，所以首个版本需要引导一次：

1. 维护者在本机用一次性 granular access token（勾选 `@ponydev` 范围、写权限、开启 2FA）手动发布首个版本：
   ```bash
   npm publish --access public --otp=<OTP>   # 本机首发没有 OIDC 环境，不带 --provenance
   ```
2. 包出现在 npm 后，打开包设置 → Trusted Publisher，按上表填三项。
3. **立即 revoke 那个一次性 token**；之后所有版本都走 tag + OIDC，不再需要任何长期 token。

## 四、标准发版步骤

```bash
# 0. 确认工作区干净、检查通过
git status
npm run check && npm run smoke && npm test && npm pack --dry-run

# 1. 更新 CHANGELOG.md（新增当前版本条目，写日期）与 package.json version
#    手动改版本号，或：
npm version patch     # 修 bug / 文案 / 样式
npm version minor     # 新功能（兼容）
npm version major     # 破坏性变更

# 2. 推送（--follow-tags 会带上 tag，触发发布）
git push --follow-tags

# 3. 验证
gh run watch --repo PonyDevAI/dsh-im
npm view @ponydev/dsh-im version
npm view @ponydev/dsh-im@<ver> dist.attestations
gh release view vX.Y.Z --repo PonyDevAI/dsh-im
```

## 五、版本规则

| 变更类型 | 版本 | 示例 |
|---|---|---|
| 修 bug / 文案 / 样式 | patch | 0.6.0 → 0.6.1 |
| 新功能（兼容） | minor | 0.6.1 → 0.7.0 |
| 破坏性（改配置结构、`/im` 契约、渠道契约、去除功能） | major | 0.7.0 → 1.0.0 |

- `engines.dsh` 兼容范围变化视为 major；
- `ChannelAdapter` 契约（必选方法/错误语义）变化视为 major；
- 每个版本必须在 `CHANGELOG.md` 增加条目。

## 六、发布前检查清单

- [ ] `npm run check` 通过（语法 + i18n + privacy + shots + check-ui）
- [ ] `npm run smoke` 通过（37 项，无网络）
- [ ] `npm test` 通过（10 组 / 257 项）
- [ ] `npm pack --dry-run` 内容正确（含 `lib/`、`locale/`、`docs/*.md`、`README/AGENTS/CONTRIBUTING/RELEASE/CHANGELOG/LICENSE`、`cordis.patch.yml`；无临时文件 / 密钥 / 本机状态）
- [ ] `CHANGELOG.md` 已更新，`## <版本> — <日期>` 条目非空
- [ ] `README.md` 的安装命令 / 包名 / 渠道矩阵 / 命令表 / 数据目录与实际代码一致
- [ ] `docs/screenshots/` 截图与实际 UI 一致（UI 变更时更新，且必须 harness + 假数据生成并登记）
- [ ] `package.json` 的 `version` 与将要打的 tag 一致
- [ ] 安全边界没有回归：`connection.admit` / `x-dsh-im-client` / 私聊默认批准 / 群聊 @ / 审批只认发起者 / 凭据不回包 / 三态投递

## 七、故障处理

| 现象 | 原因 | 处理 |
|---|---|---|
| `tag x != package.json y` | 版本没改或 tag 打错 | 删本地 tag `git tag -d vX`，改版本后重打 |
| publish 报 `E403 / trusted publisher` | npm 未配置 OIDC，或 repo / workflow 名不匹配 | 核对 Trusted Publisher 三项（`PonyDevAI` / `dsh-im` / `release.yml`） |
| 发布步骤 "already published, skipping" | 该版本已存在 | 正常；要重发请升版本 |
| `CHANGELOG.md 缺少当前版本 …` | 忘了写 CHANGELOG | 补条目后重跑（同一 tag 重跑即可，发布幂等） |
| `CHANGELOG.md 中 ## x.y.z 条目内容为空` | 只有标题没内容 | 补内容 |
| npm 页面差几分钟才出现新版本 | registry 同步延迟 | 等待 2–5 分钟，或直接查版本接口 |
| 门禁失败 | 隐私 / 截图 / UI 规则被触发 | 按 `check-privacy` / `check-shots` / `check-ui` 的错误行修，不要注释规则 |

### 撤回 / 废弃

```bash
# 72 小时内：删除版本（需 2FA/OTP）
npm unpublish @ponydev/dsh-im@<ver> --force --otp=<OTP>

# 超过 72 小时：标记废弃（推荐）
npm deprecate @ponydev/dsh-im@<ver> "原因，建议升级到 x.y.z"
```

撤回后如需重发同一版本，先删远端 tag 再重新打；不要改写已发布 tag 的历史，也不要手工编辑历史 GitHub Release。
