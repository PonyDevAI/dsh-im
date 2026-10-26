# 发布规范（自动发布 · Tag 触发）

本项目**不手动 `npm publish`**。发布唯一入口是**推送 `v*` tag**，由 GitHub Actions 自动完成。

## 链路

```
git push --follow-tags
        │
        ▼
GitHub Actions: .github/workflows/release.yml   (触发: push tags: v*)
  1. 校验 tag 与 package.json 版本一致（不一致 → 失败）
  2. 门禁：语法 + i18n 键一致性 + 隐私（本机路径/私有主机名/凭据）+ 截图来源（MANIFEST）
  3. 离线 smoke + Telegram 单测（node --test scripts/test-telegram.mjs）
  4. npm Trusted Publishing（OIDC）发布，附 provenance
     - 版本已存在则跳过（幂等，可安全重跑）
  5. GitHub Release 正文 = CHANGELOG 当前版本条目（gh release create --notes-file）
```

CI（`.github/workflows/ci.yml`）在 push `main` / PR 时只跑检查（`npm run check` + `npm run smoke` + Telegram 单测 + `npm pack --dry-run`），**不会发布**。

## CHANGELOG 与 Release 正文（强制）

- **每个版本必须在 `CHANGELOG.md` 有对应 `## <semver> — <YYYY-MM-DD>` 条目**，缺失或正文为空时 release workflow 直接失败（`scripts/release-notes.mjs` 退出码 1）；
- GitHub Release 正文 = 自动从 CHANGELOG 抽取当前版本条目，不手写；
- 分类固定：`新增` / `变更` / `修复` / `移除` / `安全` / `已知限制`（无内容的分类省略）。

## 认证方式（OIDC，永不过期）

使用 **npm Trusted Publishing（OIDC）**：GitHub Actions 用工作流身份直接换取 npm 发布权限，**不需要 `NPM_TOKEN` secret、不需要 OTP、不会过期**。

**OIDC 前提**：npm 包已存在且已配置 Trusted Publisher（Package settings → Trusted Publisher），四项必须与仓库完全一致。若是全新包（npm 上还没有 `@ponydev/dsh-im`），先用有 2FA 的账号手动 `npm publish --access public` 发布一次创建包记录，再配置 Trusted Publisher；此后所有版本只走 tag（workflow 检测到版本已存在会自动跳过 publish）。

| 项 | 值 |
|---|---|
| Package | `@ponydev/dsh-im` |
| Organization or user | `PonyDevAI` |
| Repository | `PonyDevAI/dsh-im` |
| Workflow filename | `release.yml` |

- `release.yml` 只声明 `permissions: id-token: write` + `contents: write`，不引用任何 npm token；
- 发布包自动获得 `dist.attestations.provenance`（SLSA v1）。

## 标准发版步骤

```bash
# 1. 更新 package.json 的 version 与 CHANGELOG.md（新增当前版本条目）
npm run check && npm run smoke && node --test scripts/test-telegram.mjs
# 2. 提交并打 tag
git add -A && git commit -m "chore(release): vX.Y.Z"
git tag vX.Y.Z
git push --follow-tags
# 3. 验证
gh run watch --repo PonyDevAI/dsh-im
npm view @ponydev/dsh-im version
gh release view vX.Y.Z --repo PonyDevAI/dsh-im
```

## 排障

- publish 报 trusted publisher 错误：核对 repo / workflow 文件名 / environment 与 npm 设置完全一致（大小写敏感）；
- 版本已存在但 Release 没建：workflow 中 publish 会自动跳过，检查 `CHANGELOG.md` 是否缺当前版本条目；
- 门禁失败：按 `scripts/check-privacy.mjs` / `check-i18n.mjs` 的错误行修，不要为过门禁而注释掉规则；
- 需要临时救火时可在本地 `npm publish`（需要 2FA/OTP），事后仍以 tag 为唯一发版入口。
