# 第四轮检查问题修复记录（v37）

对应报告：`docs/audit/2026-12-16/full-check-round4.md`
时间：2026-12-16 23:23–23:40（GMT+8）

## 一、修复内容

### P1-1 线上自动备份漏 `payments.json`（运维脚本落后）已修复
- 线上与本地逐文件比对：落后的正是 `scripts/backup.mjs`、`scripts/seed.mjs`、`scripts/seed-drill.mjs`、`scripts/migrate-deposits.mjs`、`scripts/site-check.mjs`，且线上缺 `scripts/lib/deposits.mjs`；`package.json` 两端一致。
- 已把上述 6 个脚本同步到线上（先上传 `.new` → `node --check` → 旧文件备份到 `~/backups/round4-20261216-233142/scripts/` → 替换）。
- **全量核对**：部署脚本改为核对 `server.js`、`package.json`、`*.html`、`assets/`、`src/`、`scripts/` 全量共 **119 个文件** sha256，全部一致。
- **线上立即备份验证**：以与 cron 相同口径执行 `node scripts/backup.mjs --out ~/backups --keep 14`，产出 `~/backups/data-20261216-233143.tar.gz`（152358 B，11 个数据文件，3 张图片）：
  - 归档含 `payments.json`、`uploads.json`、`manifest.json` 与 3 张图片（`uploads/` 下 2 png + 1 jpg，与 `manifest.uploads.count` 一致）；
  - `manifest.files` = `auth / forum / messages / notifications / orders / payments / profiles / reviews / risk / shares / uploads.json`（线上 `favorites.json`、`social.json`、`reports.json` 尚未生成，按缺失跳过，属正常）；
  - 每日 03:25 的 cron 未变，下一次自动备份将走新版脚本。
- `docs/runbook.md` §3 增补：部署后 sha256 核对清单必须覆盖 `scripts/` 全量（含 `scripts/lib/`）与 `package.json`，并给出核对命令。

### P2-1 `scripts/backup.mjs` 补全备份范围
- 文件：`scripts/backup.mjs`
- 改动：`SOURCES` 新增 `favorites.json`（`src/favorites/store.mjs` 的 `favoritesFilePath()`）与 `uploads.json`（`src/uploads/quota.mjs` 的 `indexFilePath()`）；头注释改为「13 份业务 JSON + `uploads.json` + `uploads/` + `manifest.json`」。
- 测试：`tests/scripts/data-tools.test.mjs`
  - 备份用例补 `favorites.json` 夹具并断言进入归档与 `manifest.files`（现列 8 个：`auth / favorites / forum / messages / notifications / orders / payments / reviews`）；补 `FAVORITES_DATA_FILE`、`UPLOAD_INDEX_FILE` 隔离，避免仓库 `data/` 漂移；
  - 图片用例补 `uploads.json` 夹具并断言进入归档。
- 本地 `node scripts/backup.mjs --dry-run`：清单含 `favorites.json`、`uploads.json`、`payments.json`（`social.json` 缺失跳过）。

### P3-1 运维手册备份份数统一
- `docs/runbook.md` 第 15、141、149 行统一为：**13 份业务 JSON + `uploads.json` + `uploads/` 图片 + `manifest.json`（共 14 份 JSON）**。

### P3-2 `README.md` 按现行版本重写
- 测试数改为 72 个文件 / 291 个用例；补 `site-check` / `verify` / `eslint` / `tsc` 命令。
- 页面表补 `/hall`、`/pay`、`/favorites`、`/feed`、`/forum/new`、`/forum/board/:slug`、`/forum/thread/:id`、`/verify-email`、`/forgot-password`、`/reset-password`，并纠正 `/` 为论坛首页。
- 环境变量表补 13 份数据文件变量、`UPLOAD_*`、保证金、订单超时、风控、SMTP、`SITE_ORIGIN` 等，完整清单指向 `.env.example`。
- 数据文件章节改为 13 份业务 JSON + `uploads.json` + `uploads/` + `outbox/`；备份章节改为 14 份 JSON + `uploads/` + `manifest.json`。
- 已知限制按现状重写（支付为站内演示流程、实名人工审核、无域名 HTTPS、邮箱验证非强制、搜索非全文索引、三个接口前端未接等），并指向 `docs/功能开发说明书.md` 为权威口径。

## 二、验证结果

| 项 | 结果 |
|---|---|
| `npx vitest run` | 72 文件 / 291 用例全部通过 |
| `npx eslint .` / `npx tsc --noEmit` | 0 错误 / 0 错误 |
| `node scripts/site-check.mjs` | 27/27 通过 |
| `node scripts/verify.mjs` | 10 个阶段全 PASS（见提交后复核） |
| 线上文件哈希 | 119 个文件（含 `scripts/` 全量、`package.json`）sha256 一致 |
| 线上备份 | 新归档含 `payments.json`、`uploads.json`、`manifest.json`、3 张图片，manifest sha256 齐全 |
| 线上服务 | `/api/health` 200 且 `data: ok`、首页 200、cron 仍在 |

> 说明：部署脚本第一次运行报 1 项 FAIL「归档含 uploads/ 图片（期望 4，实际 2）」，原因是脚本把图片数写死为 4 且只匹配 `.png`；实际归档含 3 张（2 png + 1 jpg），与 `manifest.uploads.count = 3` 一致，属断言错误，已在 `deploy/r33_deploy_round4.sh` 改为「归档图片数 = manifest.uploads.count」。线上 21:47 曾有 4 张图，23:31 备份时为 3 张（期间孤图回收/清理生效），业务数据与图片无异常。

## 三、上线脚本与备份

- 部署脚本：`deploy/r33_deploy_round4.sh`（上传 `.new` 到 `~/app/scripts/` 后执行）
- 线上脚本备份：`~/backups/round4-20261216-233142/scripts/`
- 线上验证备份：`~/backups/data-20261216-233143.tar.gz`

## 四、仍未处理（沿用观察项）

- 三个接口前端未接：`/api/messages/blocks`、`/api/risk/quota`、`/api/users/:id/status`
- 域名与 HTTPS、邮箱验证强制、真实支付网关、第三方实名核验、未成年人拦截、PDF/Word 上传等仍待决策
