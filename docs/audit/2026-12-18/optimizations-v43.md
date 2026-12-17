# v43 实施记录：清单收敛、日终对账、退款/对账巡检、管理台退款视图、基线续期与凭据收敛

时间：2026-12-18（GMT+8）
关联：`docs/audit/2026-12-18/site-inspection-v42.md`（v42 全站检查报告）、提交 `96a5de5`（代码与文档）、部署 142 个发布文件。

## 一、v42 检查清单整理与逐项状态

### P1 · 演示基线订单超 TTL（已修复并上线）

- `scripts/demo-reset.mjs`：`--restore` 新增 `--retime`（必须与 `--yes` 同用）：在还原前把基线 JSON 中**不晚于当前时间**的 ISO 时间戳整体平移——`orders.json`/`payments.json` 以各自数组最新 `createdAt` 对齐到 `now - 20m`，其余文件以最新过去时间对齐到 `now - 5m`，超过 `now` 的值夹到 `now`，未来时间（如会话 `expiresAt`）不动；相对间隔保留；同步更新 `baseline.json` 的 `size/sha256/retimedAt/retime`，之后 `--check` 仍通过。
- `deploy/demo_prepare.sh` 第 2 步默认加 `--retime`；线上 2026-12-18 实际执行：`已重排基线时间（--retime）：9 份文件、293 个时间戳已对齐到当前时间`，还原后大厅 `OPEN` 单 `total=9`（未再被惰性扫单清空）。
- 测试：`tests/scripts/demo-ops.test.mjs` 新增 `--retime` 用例（相对间隔保留、未来时间不动、baseline 元数据更新、未 `--yes` 不改基线）。

### P1 · 公开仓库凭据暴露（已收敛；仓库转 private 待用户决定）

- `scripts/ensure-demo-admin.mjs` 重写：不再硬编码邮箱口令；口令只从环境变量 `DEMO_ADMIN_PASSWORD` 读取（≥12 位，否则退出码 2），支持 `--reset`（重写 `passwordHash` 并清理该账号会话；输出不含明文）与 `--remove`；已存在时默认跳过。
- 线上口令已轮换：生成 24 位随机强口令 → 线上 `DEMO_ADMIN_PASSWORD=... ensure-demo-admin --reset` → 实测旧口令登录 401、新口令登录 200（角色 ADMIN）、管理台页面与 `/api/admin/payments` 200；新口令只记录在本地 gitignored 的 `docs/账号与访问地址.md`，未写入任何受版本控制的文件。
- 轮换后已重新生成 `~/demo-baseline`（`demo-reset --snapshot --force`），旧基线备份在 `~/demo-baseline.bak-v42-*`，避免下次还原把旧口令哈希带回来。
- 脱敏：`docs/audit/2026-12-18/site-inspection-v42.md` 中线上 IP/端口与旧管理员口令、演示用户旧口令替换为占位符。
- **仍需用户操作**：GitHub 仓库 `Aikites/service-market` 转 private（或接受仍为公开）；历史审计文档/`docs/demo-data-2026-12-11.md` 等仍留有旧 IP 与演示用户口令（见本地 gitignored 的 `docs/账号与访问地址.md`，不在此记录）（演示用户口令未轮换，演示脚本仍在使用）。

### P3 · 文档/数据小偏差（已处理）

- `README.md` 目录说明 `tests/ Vitest（77 个文件）` → `tests/ Vitest`；测试数更新为 85 文件 / 334 用例；`ui-smoke` 25 项。
- 本地 `docs/账号与访问地址.md`（gitignored）更新管理员新口令与「王芳 4 笔在途 + 1 笔已完成」等计数说明。
- 线上 `~/app.log` 残留的 4 行历史 `EADDRINUSE` 崩溃栈未清理（非当前故障，下次日志切割会滚走）。
- `/pay` 自有订单点接单方支付返回 403 的控制台提示：按报告结论保留，未改。

### v42 第二步代码项（全部实现）

1. **渠道回调契约泛化**：`src/payments/channels/index.mjs` 契约新增 `verifyNotify({headers, rawBody, now})`（返回 `{event, notifyHash, ignored, data}`，事件 `payment.paid / refund.succeeded / refund.failed`）与 `fetchBill({date})`；`src/payments/routes.mjs` 的 `readRawBody` 只限 64KB、不再强制 `application/json`（为支付宝表单回调铺路），`processGatewayNotification` 改为「取渠道 → `channel.verifyNotify` → 按事件分发到支付入账或退款结果」；沙箱收银台改为自签报文后走同一入口，`channels/sandbox.mjs` 实现 `verifyNotify`（沿用 `X-Payment-Timestamp` + `X-Payment-Signature`，5 分钟窗、timingSafeEqual）与 `fetchBill`（由本地流水投影，仅用于链路与快照漂移）。
2. **日终对账**：新增 `src/payments/reconcile.mjs`（北京时间自然日 `[00:00, 次日 00:00)`；差异 6 类 `only_channel / only_local / amount_mismatch / status_mismatch / duplicate_trade / snapshot_drift`；`reconcileProvider`、`reconcileSnapshots`、`applySnapshotFixes` 仅修状态/金额/refundedAt/forfeitedAt 且要求 `paymentId` 指向同单）与 `scripts/pay-reconcile.mjs`（`--date / --provider / --bill-file / --out / --fix-snapshots / --now / --json`，退出码 0 平账 / 1 有差异 / 2 用法错误；报告写 `reports/reconcile/reconcile-<date>.json`，含 `ok/summary/byType/diffs/inputs/matched`）；`package.json` 加 `pay:reconcile`。
3. **巡检告警**：`scripts/ops-watch.mjs` 从 6 类扩到 8 类——新增 `refund:failed`（FAILED 且转人工/无 `nextTryAt`，或 `manual=true` 非 SUCCESS/PENDING）、`refund:stuck`（PENDING 超 `OPS_REFUND_STUCK_MINUTES`，默认 30）、`reconcile:missing / reconcile:diff`（应有日期=北京时间昨天，00:00–03:00 宽限为前天；`OPS_RECONCILE_DIR` 默认 `reports/reconcile`；`OPS_RECONCILE_REQUIRED=0` 可关）。
4. **前端退款状态**：`src/orders/service.mjs` 的保证金快照在 `status=REFUNDED` 时附带 `refundStatus`（渠道 `refund.status` 或 null）与 `refundManual`（不暴露 `paymentId`）；`pay.html`（`refundText/refundHint`）、`order.html`、`my-orders.html` 按 `PENDING→退款处理中 / FAILED→退款异常 / SUCCESS→已原路退回` 显示并给出转人工提示。
5. **管理台退款视图与重推**：新增 `src/payments/admin.mjs`（统计与筛选：状态 5 种、退款筛选 ALL/PENDING/SUCCESS/FAILED/MANUAL；`MANUAL` 口径 `manual===true && status!=='SUCCESS'`）；`src/admin/routes.mjs` 新增 `GET /api/admin/payments` 与 `POST /api/admin/payments/:id/retry-refund`（`assertSameOrigin`+`requireAdmin`，重置为 PENDING 清 manual/attempts/queries/error，用同一 `refund.no`，立即跑一轮 `runRefundBatch`），总览增加 `payments` 统计；`admin.html` 新增「支付退款」页签（第 8 个）、筛选、统计、行内「重推退款」按钮。

### 外部条件项（未做，本地不可生效）

真实支付宝/微信适配器（需商户号、证书、域名 HTTPS；接入时还需处理支付宝纯文本 `success` 应答与微信 V3 AES-GCM 解密/应答格式——当前 `handleNotify` 固定返回 JSON）、第三方实名供应商、外部 NAS/对象存储与备份 cron 接入、群机器人 webhook、域名 HTTPS、短信/推送、`chain/pricing.json` 人工核对 `--mark-pricing-verified --by`、`chain/` 自动任务链。

## 二、测试与校验（本地）

| 项 | 结果 |
|---|---|
| `npx vitest run` | **85 文件 / 334 用例全过**（新增 `tests/scripts/pay-reconcile.test.mjs` 4 例、`tests/site/admin-payments.test.mjs` 2 例；扩充 `demo-ops` 至 4 例、`ops-watch` 至 6 例、`payment-refund` 断言） |
| `npx eslint .` | 0 错误 0 警告（修掉 `payment-refund.test.mjs` 未用 `provider` 解构） |
| `npx tsc --noEmit` | 0 错误 |
| `node scripts/verify.mjs` | 提交后复跑 **PASSED**：10 阶段 0 违规，1 条既存 `pricing.unverified` 告警（提交前 `scope` 因工作区未提交改动报越界，符合 runbook 口径） |
| `node scripts/e2e-smoke.mjs` | 17 步 PASS |
| `node scripts/site-check.mjs` | 27/27 通过 |
| `node scripts/ui-smoke.mjs` | 25 项 PASS（新增「管理台支付退款页签加载」：点击 `#tabs button[data-tab="payments"]`，断言面板可见、`#payment-count` 含「共」且 `#payment-rows tr` 非空） |
| `npm run test:integrity` | 8/8 通过 |
| GitHub Actions | 推送 `96a5de5` 后 run #11 **success** |

## 三、上线记录（2026-12-18 04:19–04:21 GMT+8）

1. 上传 17 个变更文件（`admin.html`、`my-orders.html`、`order.html`、`package.json`、`pay.html`、`scripts/demo-reset.mjs`、`scripts/ensure-demo-admin.mjs`、`scripts/ops-watch.mjs`、`scripts/pay-reconcile.mjs`、`scripts/ui-smoke.mjs`、`src/admin/routes.mjs`、`src/orders/service.mjs`、`src/payments/admin.mjs`、`src/payments/channels/index.mjs`、`src/payments/channels/sandbox.mjs`、`src/payments/reconcile.mjs`、`src/payments/routes.mjs`）为 `.new`，并上传 `release_v43.sha`（142 个发布文件）。
2. 部署脚本 `deploy/r41_deploy_v43.sh`：语法预检 17/17 → 备份旧文件到 `~/backups/round10-20261218-041932` → 替换 → 生成 `reports/reconcile/reconcile-2026-12-17.json`（`ok=true`、demo 渠道 `providers: []`、快照检查 16 笔无漂移）→ `release-manifest --check` 142 文件全部一致 → 重启服务（新 pid，健康检查 200、`data: ok`、`[payments] 退款 worker` 启动行正常）→ 写入 crontab `10 2 * * * ... scripts/pay-reconcile.mjs >> ~/pay-reconcile.log`（1 条）→ 只读核对匿名 `/api/admin/payments` 401、demo 渠道回调 409、未知渠道 404、`pay-refunds --once` attempted=0、`ops-watch --dry-run` OK。脚本里 3 条页面探针用了不存在的短路径（`/order`、`/my-orders`、`/admin`）而报 FAIL，属探针路径错误，复核脚本已改用正确路径。
3. `bash deploy/demo_prepare.sh`：拉取最新归档并校验 → 线上 `demo-reset --restore --yes --retime`（9 份文件 293 个时间戳续期、还原前备份已生成并镜像）→ `--check` 一致、`/api/health` 200、`ops-watch --dry-run` OK。
4. 管理员口令轮换（`DEMO_ADMIN_PASSWORD` 环境变量传入）→ 旧口令 401 / 新口令 200（ADMIN）/ 管理台 HTML 200 / `/api/admin/payments` 200 含 `stats/items` / `/api/admin/overview` 200 含 `payments` / 重推不存在流水 404 → 重新 `demo-reset --snapshot --force` 刷新基线并 `--check` 通过。
5. 最终只读复核 `deploy/r44_verify_v43.sh`：23 项 PASS，唯一 FAIL 为 `/order.html` 不是有效路由（页面路由是 `/order?id=<订单>`），非缺陷；发布清单 142、`ops-watch` OK（8 类检查含退款与对账）、`backup-check` 通过（`data-20261218-041959.tar.gz`）、大厅 `OPEN total=9`、对账报告存在且 `ok=true`、旧管理员口令 401、基线一致。
6. 收尾：含新口令的临时脚本与本地口令文件已删除（本地与线上 `/tmp`），备份目录与旧基线备份保留在 `~/backups/round10-20261218-041932`、`~/demo-baseline.bak-v42-*`。

## 四、运维口径变化（已写入 runbook §2.8/§2.9/§4.3/§4.4）

- 每天 02:10 自动生成前一日对账报告；`ops-watch` 默认要求应有日期存在平账报告（仅调试可 `OPS_RECONCILE_REQUIRED=0` 关闭）。
- 演示前固定流程 `deploy/demo_prepare.sh` 自动带 `--retime`，基线每次演示都在 TTL 内。
- 演示管理员重置：`DEMO_ADMIN_PASSWORD='<新口令>' node scripts/ensure-demo-admin.mjs --reset`，随后需 `demo-reset --snapshot --force` 刷新基线。
- 管理台「支付退款」页签可筛选并重推失败/转人工退款；命令行仍可用 `pay-refunds.mjs --retry <payId>`。

## 五、后续改进建议

1. **仓库转 private**（用户操作）；演示用户口令（见本地 gitignored 的 `docs/账号与访问地址.md`，不在此记录） 如需继续降低暴露面，可在演示脚本允许时一并轮换，并把历史审计文档中的旧 IP/口令统一脱敏。
2. **真实渠道适配器**：新增 `channels/alipay.mjs` / `channels/wechat.mjs` 实现 `verifyNotify`（表单/RSA2、V3 证书 + AES-GCM）、`fetchBill`（真实日终账单）、`refund/queryRefund`，并让回调应答格式按渠道可配置；上线前用真实账单跑 `pay-reconcile --provider ... --bill-file` 复现差异。
3. **对账报告反映的是生成时刻的数据**：若当日之后又还原/修改数据，报告不会自动重算；需要重算时手动 `pay-reconcile --date <日期>`。
4. `~/app.log` 历史 `EADDRINUSE` 残留可忽略；若要清理，等日志切割或手工截断。
5. 其余外部条件项（实名供应商、NAS、webhook、价格表核对、域名 HTTPS、短信/推送、chain 自动任务链）保持原计划。
