# 渠道退款任务闭环（v42 第一步）实施记录

时间：2026-12-18 03:17–03:33（GMT+8）
范围：按 v42 方案先落第一步——退款数据层、退款 worker、沙箱渠道适配器、退款回调/主动查询、人工重推 CLI、测试与文档；对账脚本与巡检告警留第二步。

## 一、数据层与适配层

- `src/payments/store.mjs`：流水新增 `refund` 子对象（`status: PENDING|SUCCESS|FAILED`、`no` 即我方退款单号/渠道 `out_refund_no`、`requestedAt/succeededAt/channelRefundNo/attempts/queries/lastAttemptAt/nextTryAt/error/manual/notifyHash`），`refundNo` 保留为 `refund.no` 镜像；老流水无 `refund` 时不做任何渠道动作。
- 新增 `src/payments/channels/{index,demo,sandbox}.mjs`：渠道注册表与统一契约（`name/gateway/issueTradeNo/checkoutUrl/refund/queryRefund`）；`demo` 不接网关、同步退回；`sandbox` 用 `PAYMENT_SANDBOX_REFUND_MODE=sync|pending|retry|fatal` 模拟退款受理/丢回调/可重试失败/不可重试失败，渠道退款单号 `sbxrf_*` 由 `refund.no` 确定性派生。
- `src/payments/service.mjs`：`createDepositPayment`/`markGatewayPaymentPaid` 改为按渠道 `gateway` 能力分支；`settleOrderDeposits` 对 gateway 渠道由「同步伪造退款成功」改为 `REFUNDED` + `refund=PENDING` 任务（同一 `mutateStore` 写盘，流水即 outbox）；新增 `markGatewayRefundResult`（回调/查询共用，校验渠道/退款单号/金额/币种，已 SUCCESS 幂等不回退）；`publicPayment` 暴露 `refund` 子状态。
- `src/payments/gateway.mjs`：新增 `newRefundNo()`（`rf_<ts>_<hex>`）。

## 二、退款执行与回调

- 新增 `src/payments/refund-worker.mjs`：`listDueRefunds` 选到期任务；新任务/可重试失败调 `channel.refund()`，已受理 `PENDING`（`attempts>0`）改调 `channel.queryRefund()` 补查（`PAYMENT_REFUND_QUERY_AFTER_MS` 默认 5 分钟）；可重试失败按 30s→2m→10m→1h→6h 退避，8 次上限或不可重试失败 → `FAILED + manual=true`，查询 96 次上限转人工；`startRefundWorker()` 进程内定时器（默认 15s，`PAYMENT_REFUND_WORKER=0` 关）。
- `server.js`：启动时按开关启动退款 worker 并打印 `[payments] 退款 worker：每 15s ...` 日志；`demo` 渠道无退款任务时不动作。
- `src/payments/routes.mjs`：`processGatewayNotification` 按 `event` 分发：`payment.paid`（原逻辑）、`refund.succeeded`/`refund.failed`（`refundNo/channelRefundNo/amountCents/currency/reason/retryable` → `markGatewayRefundResult`），响应含 `event/already/refund`；未识别事件仍返回 `ignored:true`。
- 新增 `scripts/pay-refunds.mjs`（`npm run pay:refunds`）：`--once`、`--retry <payId>`（重置 manual/attempts/queries/error 并重推）、`--now <ISO|ms>`、`--limit`、`--json`；退出码 0/1/2。

## 三、测试与文档

- 新增 `tests/site/payment-refund.test.mjs`（4 用例）：结算只生成 PENDING 任务 → worker 同步成功且幂等、接口暴露 refund；受理 PENDING 丢回调到期主动查询补齐；`refund.succeeded/failed` 回调验签/金额与币种 409/未知退款单 404/重复回调幂等/成功不回退、可重试失败回调转自动重推；可重试失败 30s 退避后成功、连续 8 次转人工不再处理、不可重试直接转人工。
- 新增 `tests/scripts/pay-refunds.test.mjs`（2 用例）：`--once --json` 成功入账与重跑 0 笔、文本摘要；`--retry` 重置并成功、找不到流水/demo 流水退出 1、`--now` 非法退出 2。
- `tests/site/payment-gateway.test.mjs`：beforeAll 加 `PAYMENT_REFUND_WORKER=0`；订单完成后断言流水 `refund` 为 `PENDING` 任务（`no=refundNo`）。
- `README.md`、`.env.example`（`PAYMENT_REFUND_WORKER/INTERVAL_MS/QUERY_AFTER_MS`、沙箱退款模拟开关）、`docs/runbook.md` 新增 §2.8 渠道退款任务与人工重推、`docs/payment-gateway-plan.md` 更新 §3.4 并新增 §6、`docs/功能开发说明书.md` 测试数改为 83/325。
- 本地校验：`vitest` **83 文件 / 325 用例**全过；eslint 0、tsc 0；e2e-smoke 17 步、site-check 27/27；`verify` 10 阶段 PASSED（仅 1 条既有价格表告警）；`test:integrity` 8/8（提交时 hook）。
- 提交 `a0f8d15`（19 文件）；GitHub Actions run `50138597251`（a0f8d15）**success**。

## 四、线上部署（线上仍 demo，无真实资金流）

- 发布清单 `deploy/release_v42.sha`：**139 文件**（新增 `channels/index/demo/sandbox.mjs`、`refund-worker.mjs`、`scripts/pay-refunds.mjs`）。
- 上传 11 个运行时文件（`server.js`、`package.json`、`src/payments/{gateway,routes,service,store}.mjs`、新 5 文件）到 `~/app/*.new`，先建 `~/app/src/payments/channels`；`deploy/r39_deploy_round9.sh`：语法/JSON 预检 → 备份 `~/backups/round9-20261218-032947` → 替换 → `release-manifest --check` **139 文件全部一致** → 重启 → 35 PASS / 1 FAIL。
- 唯一 FAIL：`demo-reset --check` 报 `auth.json` 与基线不一致——上一轮只读回归脚本用 `liming` 登录会更新 `auth.json`，属预期内数据变动（非故障）；跑 `demo_prepare.sh` 还原基线后一致。同时给部署/复核脚本约定：基线校验放登录之前，登录走查后要还原就执行 `demo_prepare.sh`。
- `deploy/r40_verify_v42.sh` 只读复核 **13 PASS / 0 FAIL**：清单 139 一致、健康 200、`/` `/hall` `/pay` 200、demo 渠道回调 409 拒收、未确认年龄注册 400、`site.env` 未设 `PAYMENT_PROVIDER`、`pay-refunds --once --json` 退出 0 且 `attempted=0`、基线一致、`ops-watch OK`、`backup-check PASS`。
- 启动日志已出现 `[payments] 退款 worker：每 15s 扫描待退流水...`；`~/site.env` 未改，无真实资金流。

## 五、下一步（第二步）

- 对账：`channels/<name>.fetchBill` + `scripts/pay-reconcile.mjs`（渠道账单 ↔ `payments.json` ↔ `orders.deposits` 快照三方比对，差异分类与报告，`--fix-snapshots`）。
- 巡检：`scripts/ops-watch.mjs` 增加 `refund:failed`、`refund:stuck`、`reconcile:missing/reconcile:diff`。
- 前端：`pay.html`/`order.html`/`my-orders.html` 按 `refund.status` 显示「退款处理中 / 已退回 / 退款异常」。
- 真实渠道：`channels/alipay.mjs` / `channels/wechat.mjs`，并把 `routes.mjs` 的回调验签从沙箱 HMAC 泛化为渠道 `verifyNotify` 契约（当前 notify 仍只接受 `sandbox`）。
