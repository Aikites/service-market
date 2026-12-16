# 第四轮全站检查（2026-12-16 23:07 起）

- 检查对象：本地 `E:/网站/交易网站`（`http://127.0.0.1:3000`，v36，提交 `6eb4d99`）与线上 `http://175.24.207.162:9022`（v36）。
- 口径：只读检查，未改动站点代码与数据。
- 上轮：`docs/audit/2026-12-16/full-check-round3.md`（P1-1 / P1-2 / P2-1 / P3 三项，已修复于 `fixes-applied-round3.md`）。

## 一、通过的检查

| 项 | 结果 |
|---|---|
| `npx vitest run` | **72 文件 / 291 用例**全部通过（含上轮新增 6 条回归） |
| `npx eslint .` / `npx tsc --noEmit` | 0 错误 / 0 错误 |
| `node scripts/site-check.mjs` | **27/27** 通过 |
| `node scripts/verify.mjs` | 10 个阶段全 PASS、0 违规（2 条既有 INV 告警） |
| 本地/线上文件哈希 | server.js、21 个 HTML、assets、locales、src、purge 脚本共 **104 个文件 sha256 完全一致** |
| 浏览器只读走查（`deploy/_audit_v35.mjs`） | 本地 61 次、线上 61 次加载，0 JS 异常 / 0 坏图 / 0 横向溢出；后台 7 个 tab 均正常。仅 2 条 403 为脚本刻意用他人订单测 `/pay` 越权，属预期 |
| 新界面与协议文本（`/tmp/ui_round2*.mjs`） | 本地、线上各 7 项全过、0 问题（李明显示撤回按钮、陈杰隐藏、后台注销计数与用户表正常、协议/隐私 v1.1） |
| 接口权限与 CSRF（`/tmp/perm.mjs`） | 本地、线上各 11/11 通过 |
| 数据对账（本地） | 6 用户 / 11 单（OPEN 10、CANCELLED 1）/ 11 笔支付（PAID 10、REFUNDED 1）/ 11 帖 / 10 回复，0 问题 |
| 数据对账（线上） | 16 用户 / 13 单（OPEN 9、IN_PROGRESS 1、COMPLETED 1、CANCELLED 2）/ 16 笔支付（PAID 11、REFUNDED 5）/ 14 帖 / 10 回复，0 问题 |
| 安全头与敏感路径 | CSP / X-Frame-Options / nosniff / Referrer-Policy / Permissions-Policy 齐全；11 个敏感路径全部 404 |
| 运维状态 | 线上监听 9022 为当前进程 PID 1589673；磁盘 41%；`watchdog` 与每日 03:25 备份 cron 均在；本地/线上日志无报错；`purge-accounts.mjs` 两端预览均输出「没有到期的注销申请」 |
| 代码卫生 | `src` / `assets` / `scripts` / HTML 无 TODO/FIXME/HACK 残留；git 工作区干净（提交 `6eb4d99`） |

上轮问题的回归确认：`deposit.test.mjs` 覆盖接单人重复确认幂等、抢单失败只退本次流水、封禁发单方（双方退回）、封禁接单人进行中（发单方退/接单人没收）、封禁接单人已接未开始（只退本人且新接单人可正常完成退款）；`account-purge.test.mjs` 覆盖非 ACTIVE 旧会话失效；`realname.test.mjs` 覆盖违约冻结单禁止撤回。均通过。

## 二、发现的问题

### P1-1 线上自动备份漏掉保证金流水 `payments.json`（且多个运维脚本未同步）

- 线上 `scripts/backup.mjs` 仍是 v32 之前的旧版（sha256 `092a4fb1…`，本地为 `edf2344b…`），`SOURCES` 里没有 `payments.json`。
- 实测 `~/backups/data-20261211-032501.tar.gz` 至 `data-20261216-032501.tar.gz` 共 6 份每日备份，`tar tzf | grep -c payments.json` **全部为 0**；最新一份（12-16 03:25）只含 9 份数据 JSON。线上现有 10 份业务 JSON（`social/reports/favorites` 尚未生成），唯一被漏掉的就是 `payments.json`（7740 B、16 笔保证金流水）。
- 线上目前唯一的 `payments.json` 备份是 12-16 22:25 手工放的 `~/backups/round2-20261216-222433/data/payments.json`（不在 cron 链路上）。一旦 `payments.json` 损坏或误删，没有自动备份可恢复，订单里的 `deposits` 快照无法还原流水、退款/没收对账断裂。
- 同一原因导致线上运维脚本停留在旧版：`scripts/lib/deposits.mjs` 线上**不存在**；`scripts/seed.mjs`、`scripts/seed-drill.mjs`、`scripts/migrate-deposits.mjs`、`scripts/site-check.mjs` 哈希均与本地不同。
- 原因：历次部署后的哈希核对清单只覆盖 `server.js`、`*.html`、`assets/*.js`、`src/*/*.mjs`、`purge-accounts.mjs`，未覆盖 `scripts/` 全量与 `package.json`。

### P2-1 本地备份脚本漏掉收藏与上传配额索引

- `src/health.mjs` 检查 13 份业务 JSON（含 `favorites`、`payments`），但本地 `scripts/backup.mjs:82-97` 的 `SOURCES` 只有 12 项，**没有 `favorites.json`**。
- 本地 `node scripts/backup.mjs --dry-run` 清单里确实没有 `favorites.json`（`social.json` 缺失被跳过属正常）。恢复备份后用户收藏会清零。
- 另外 `data/uploads.json`（上传配额索引，`src/uploads/quota.mjs`）也不在备份清单里；它不属于 13 份健康检查文件，丢失只影响每用户配额记账（图片本体在 `uploads/` 内不受影响），风险低。
- `docs/runbook.md:149` 写「归档 12 份 JSON」，与当前实际一致，但正确口径应为 13 份业务 JSON。

### P3-1 运维手册中备份份数自相矛盾

- `docs/runbook.md:15`「含 9 份 JSON + uploads + manifest」与 `:141`「确认 9 份 JSON」仍是旧数字，`:149` 已是「12 份 JSON」；而 13 份业务 JSON（或含 `uploads.json` 的 14 份）才是完整口径。`~/backup.log` 也仍打印「9 个数据文件」——这正是线上旧脚本的运行痕迹。

### P3-2 `README.md` 严重过时

- 第 125 行：`当前：96 个 Vitest 用例（21 个文件）`，实际为 72 文件 / 291 用例。
- 第 130–131 行已知限制仍写「没有真实支付、退款」「没有文件上传、全文搜索、举报/封禁后台」「没有浏览器 E2E」，均与现状不符（有保证金支付/退款/没收、图片上传、搜索、举报与封禁后台、Playwright 走查）。
- 第 108 行「归档内含五份 JSON」、数据文件章节只列 5 份（实际 13 份业务 JSON + `uploads.json`）。
- 页面表缺 `/pay`、`/favorites`、`/feed`、`/forum/new`、`/forum/:id`、`/orders/:id` 等现行入口；环境变量表缺 `PAYMENTS_DATA_FILE`、`FAVORITES_DATA_FILE`、`DEPOSIT_REQUIRED` 等。
- 建议：要么按现行功能重写，要么在文首加一句「历史原型说明，最新文档见 `docs/功能开发说明书.md`」。

## 三、观察项（非缺陷）

- 保证金相关页面无回归：支付页、协议 v1.1、后台注销/用户表、实名撤回按钮两端一致。
- 三个既有接口仍无前端入口：`/api/messages/blocks`、`/api/risk/quota`、`/api/users/:id/status`。
- 订单被释放后（接单人放弃或被封禁），订单快照 `providerDeposit` 会显示「已退回」直到下一位接单人重新缴纳；对发单方只是展示信息，不影响金额。
- 已知限制未变：无域名与 HTTPS（届时补 COOP、`COOKIE_SECURE=1`）、邮箱验证非强制、实名核验为人工审核、支付为站内演示流程。

## 四、建议修复顺序

1. **P1-1**：把本地 `scripts/backup.mjs`、`scripts/lib/deposits.mjs`、`scripts/seed.mjs`、`scripts/seed-drill.mjs`、`scripts/migrate-deposits.mjs`、`scripts/site-check.mjs` 同步到线上；立即在线上手动执行一次备份并核对归档含 `payments.json` 与 `manifest.json`；之后部署核对清单加入 `scripts/` 与 `package.json`。
2. **P2-1**：`scripts/backup.mjs` 补 `favorites.json`（并加 `uploads.json`），同步修改脚本头注释与 runbook 份数（13 份业务 JSON + `uploads.json` + manifest）。
3. **P3**：修 runbook 第 15/141 行数字；更新 `README.md` 或加过时标注。
