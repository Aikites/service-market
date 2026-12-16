# 第四轮后按优先级优化记录（v38）

时间：2026-12-16 23:41–次日 00:05（GMT+8）
对应报告：`docs/audit/2026-12-16/full-check-round4.md` 之后的「下一步改进思路」8 项。

## 一、逐项完成情况

### 1. 恢复演练、备份完整性校验与镜像（✅ 完成）
- 新增 `scripts/lib/backup-sources.mjs`：备份源清单唯一维护处（13 份业务 JSON + `uploads.json`），`backup.mjs` / `backup-check.mjs` / `restore-drill.mjs` 共用。
- `scripts/backup-check.mjs`：回读归档，校验 manifest 每个文件与图片 sha256/数量，并对照当前 `data/` 现存数据文件——**任何一个没进归档即失败**（正对第四轮漏 `payments.json` 的故障模式）；退出码 0/1/2，支持 `--dir`/`--archive`/`--no-live-check`/`--json`。
- `scripts/restore-drill.mjs`：演练归档 → 解包到系统临时目录（不碰 `data/`）→ 复核解包文件 sha256 → 13+1 份数据指到临时目录跑 `checkDataHealth()` → 保证金对账（流水↔订单 `deposits` 快照的 paymentId/状态/金额、已结束订单不得残留 PAID）→ 打印摘要并清理；`--keep` 保留现场。
- `scripts/backup.mjs` 新增 `--mirror <dir>`：成功后复制归档到镜像目录并回读大小校验，失败退出 1；镜像目录同样按 `--keep` 清理。
- 测试：`tests/scripts/backup-ops.test.mjs`（镜像复制、backup-check 通过 / 漏现存文件判失败 / 篡改 sha 判失败、restore-drill 通过）。

### 2. 主动告警（✅ 完成）
- 新增 `scripts/ops-watch.mjs`：每轮检查 ①`/api/health` 200 且 data ok；②磁盘 ≤ `OPS_DISK_WARN_PCT`（默认 85%）；③最新备份 ≤26h 且通过 backup-check；④镜像目录含同名最新归档。异常经现有 SMTP 模块发信到 `OPS_ALERT_EMAIL`（缺省 `SMTP_FROM`）；新异常立即发、持续异常 360 分钟重发、恢复发「已恢复」；状态文件 `data/.ops-watch-state.json`。
- 线上：cron 每 10 分钟执行；**实测告警链路**（故意指向不存在备份目录）`delivered: "smtp"` 投递成功；正常巡检输出 OK。
- 测试：`tests/scripts/ops-watch.test.mjs`（健康/过期/缺失/磁盘/镜像检查 + 告警降噪与恢复）。

### 3. 域名 + HTTPS 预备（✅ 代码与文档就绪，域名/证书仍待外部条件）
- `server.js` 新增 `isHttpsRequest()` / `securityHeadersFor(req)`：HTTPS 请求自动附加 `Cross-Origin-Opener-Policy: same-origin` 与 `Strict-Transport-Security: max-age=31536000`，纯 HTTP 不下发（避免控制台警告）；`X-Forwarded-Proto` 仅在 `TRUST_PROXY` 配置时采信。全部 7 处响应头写出点统一走 `securityHeadersFor(res.req)`。
- 测试：`tests/site/security-headers.test.mjs`（HTTP 头齐全且无 COOP/HSTS；伪造转发头在未开 TRUST_PROXY 时无效；TRUST_PROXY=1 + https 时页面与接口均出现 COOP/HSTS）。
- 文档：`docs/runbook.md` §2.5「域名 + HTTPS 上线清单」（DNS/证书/反代/环境变量/验收命令）。

### 4. 真实支付网关（⏸ 需外部资质与决策）
- 新增 `docs/payment-gateway-plan.md`：列出商户资质/合规前置条件、代码接入点（`payments/service`、`payments/routes`、`pay.html`、`payments.json` 字段）、必须守住的幂等与安全要求（回调验签、金额以服务端为准、退款/没收原路、超时关单、密钥不进仓库）、建议实施顺序。未改演示支付行为。

### 5. 邮箱验证门禁与实名/未成年人（✅ 门禁完成，默认关闭；第三方核验与未成年人拦截待决策）
- 新增 `src/auth/email-gate.mjs`（`EMAIL_VERIFY_REQUIRED`，默认关；管理员不受限），`src/orders/service.mjs` 发单与接单入口接入 `assertEmailVerified`。
- 新增 `scripts/email-verify-report.mjs`（只读覆盖报告，脱敏名单）；线上实测 ACTIVE 15 人已验证 2 人（13.3%），**尚不宜开启**，需先引导用户验证。
- 测试：`tests/site/email-gate.test.mjs`（未验证发单 403 → 验证后可发单；未验证接单 403 → 验证后可接单）。
- 文档：`docs/runbook.md` §2.6 上线与回滚步骤。第三方实名核验、未成年人拦截未接入（供应商/合规决策）。

### 6. 三个后端接口接入前端（✅ 完成）
- `messages.html`：左栏新增「我拉黑的人（N）」折叠面板，调用 `GET /api/messages/blocks`，逐条「取消拉黑」（`DELETE /api/messages/block/:id`），拉黑/取消后同步刷新。
- `orders-new.html`：发单页显示 `GET /api/risk/quota` 的「今日还可发 X 单 · 同时在途剩余 Y 单（档位）」，受限/零额度时高亮；接口不可用静默隐藏不阻塞。
- `profile.html`：主页从 `GET /api/users/:id/status` 追加信用档位与违约标签徽章；`forum-thread.html`：帖子作者旁显示信用/违约徽章（HIGH/LOW 或违约才显示，NORMAL 不打扰）。
- 浏览器实测（本地 + 线上 `deploy/_ui_v38.mjs`）：三处均正常渲染，0 JS 异常。

### 7. 容量与日志（✅ 完成）
- 新增 `scripts/log-rotate.mjs`：copytruncate 切割（不重启进程），默认 5MB / 保留 3 份；线上 cron 每周日 04:05 切割 `~/app.log,~/watchdog.log,~/backup.log,~/ops-watch.log`（已实测 `--dry-run`）。
- `docs/runbook.md` 新增 §7「容量、日志与演进」：JSON 单实例边界、迁移 SQLite/Postgres 的触发条件（单文件 20MB / 备份 >30s / 需多实例 / 需聚合查询 / 写锁排队可感知）、图片与日志策略、下一步路线。

### 8. 测试与发布流程（✅ 完成，CI 告警仍属遗留）
- 新增 `scripts/e2e-smoke.mjs`：零依赖 API 端到端冒烟（临时数据 + 真实 HTTP）：注册买家/接单方 → 管理员登录 → 双方实名提交与审核 → 买家发单（待缴发布保证金）→ 缴发布保证金（OPEN）→ 接单方缴接单保证金并抢单（CLAIMED）→ 开始（IN_PROGRESS）→ 完成（COMPLETED）→ 双方保证金 REFUNDED，共 17 步通过。
- `.github/workflows/ci.yml` 在完整性测试后追加该冒烟步骤。
- 新增 `scripts/release-manifest.mjs`：固化发布清单（`server.js`、`package.json`、`*.html`、`assets/`、`src/`、`scripts/` 全量，共 128 个文件）并支持 `--check` 在线上核对；部署脚本统一用它替代手写 sha 列表。
- `verify.mjs` 的 2 条既有告警（价格表未核对、INV-002 敞口口径）属 legacy 任务卡配置，未改动。

## 二、本地验证

| 项 | 结果 |
|---|---|
| `npx vitest run` | **76 文件 / 303 用例**全部通过（新增 4 个文件 12 条） |
| `npx eslint .` / `npx tsc --noEmit` | 0 错误 / 0 告警；0 错误 |
| `node scripts/site-check.mjs` | 27/27 通过 |
| `node scripts/e2e-smoke.mjs` | 17 步全 PASS |
| 本地 `backup --mirror` + backup-check + restore-drill | 全通过 |
| 本地/线上浏览器（`deploy/_ui_v38.mjs`） | 额度提示、黑名单面板、主页/帖子徽章均渲染，0 JS 异常 |

## 三、线上部署（v38）

- 脚本：`deploy/r34_deploy_round5.sh`（16 个文件 `.new` → 语法预检 → 备份旧文件到 `~/backups/round5-20261216-235651/` → 替换 → 重启）。
- **发布清单**：`scripts/release-manifest.mjs --check` **128 个发布文件 sha256 全部一致**。
- 服务：健康检查 200 且 data ok，首页/大厅/发单页 200，`/messages` 匿名按设计 302 登录；旧进程 1589673 已替换。
- 线上备份：`data-20261216-235658.tar.gz`（152353 B，11 数据文件 + 3 图片）已生成并镜像到 `~/backups-mirror/`；backup-check PASS；restore-drill PASS（11 份数据 + 3 图，健康 ok，保证金对账 ok：13 单 / 16 笔流水 / 16 个快照）。
- 线上 cron（旧 crontab 存 `round5-.../crontab.before`）：
  - 03:25 备份（加 `--mirror ~/backups-mirror --keep 14`）→ 03:35 `backup-check`；
  - 每 10 分钟 `ops-watch`（带 `OPS_BACKUP_DIR=~/backups OPS_MIRROR_DIR=~/backups-mirror OPS_DISK_PATH=~/app`，source `~/site.env`）；
  - 每周日 04:05 `log-rotate`。
- 告警链路实测：故意指向不存在备份目录 → 邮件经 SMTP 投递成功；正常巡检 OK。
- 线上未开启 `EMAIL_VERIFY_REQUIRED`（保持默认关闭）。
- 说明：部署脚本首轮 39 PASS / 5 FAIL，均为断言笔误（匿名 `/messages` 302、grep 计数应为 7/3/4）与巡检 cron 未指定 `OPS_BACKUP_DIR`（默认指向 `~/app/backups` 而线上在 `~/backups`）；已修 cron 并独立复核通过，runbook §4.3 已补该注意事项。

## 四、剩余需要做的（按建议顺序）

1. **域名与 HTTPS**（需域名/证书）：按 `docs/runbook.md` §2.5 执行即可，代码已就绪（COOP/HSTS 自动出现）。
2. **把告警从「只发给自己」变成「能叫醒人」**：目前兜底收件人是站点 QQ 邮箱本身，建议在 `~/site.env` 设 `OPS_ALERT_EMAIL` 为常用邮箱/群机器人，并考虑把巡检结果接到短信/企业微信；同时验证 `COOKIE_SECURE`、SMTP 与崩溃告警联动。
3. **真正的异地备份**：线上只有一块盘，`~/backups-mirror` 目前是同一磁盘上的第二份；建议挂第二块盘/NAS 或定时 `rsync`/对象存储拉走，并每周跑一次 `restore-drill` 留存输出。
4. **真实支付网关**：按 `docs/payment-gateway-plan.md` 准备商户资质、回调 HTTPS 域名、协议 v1.2；沙箱打通后再灰度。
5. **邮箱验证门禁启用**：线上 ACTIVE 账号仅 2/15 已验证（13.3%）；先让用户完成验证，再按 §2.6 打开 `EMAIL_VERIFY_REQUIRED=1`。可给未验证用户首页加提醒条/批量重发邮件。
6. **实名与未成年人合规**：接入第三方实名核验、未成年人拦截策略、人工审核 SLA 与抽查机制（供应商与产品决策）。
7. **数据层演进**：按 §7 监控 `data/*.json` 体积与备份耗时，达到触发条件即启动 SQLite/Postgres 迁移（当前数据量远未到）。
8. **CI 与告警收敛**：确认 GitHub Actions 能跑 `e2e-smoke.mjs`（无外部依赖）并开启通知；把 `verify` 的两条 legacy 告警（价格表 `verified=false`、INV-002 敞口口径）交由任务卡负责人决定是否收敛；后续可把 Playwright 走查（`deploy/_ui_v38.mjs`、`_audit_v35.mjs`）也纳入定期执行。
9. **小改进项**：截图/图片存储按需分片或对象存储；短信/站内推送；管理后台对巡检/备份状态的展示（当前只有日志与邮件）。
