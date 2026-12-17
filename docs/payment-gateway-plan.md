# 真实支付网关接入规划（v41 沙箱闭环已落地；生产仍待商户资质）

> 当前状态（2026-12-18 v43）：默认 `PAYMENT_PROVIDER=demo` 仍是**站内演示流程**——`POST /api/payments/:id/confirm` 直接置为已支付；
> 新增 `PAYMENT_PROVIDER=sandbox` 沙箱网关闭环（下单生成 `gatewayTradeNo` → 只能经 HMAC 回调验签后置 `PAID` → 金额/币种/交易号核对 → 幂等 → 推进订单），
> 并在 v42 加上**渠道退款任务闭环**（业务 `REFUNDED` 与渠道资金 `refund.status` 分层 → 退款 worker 调渠道退款 → 退款回调/主动查询 → 退避重试/转人工）；
> v43 再补**日终对账**（`scripts/pay-reconcile.mjs`：渠道账单 ↔ `payments.json` ↔ `orders.deposits` 快照）、巡检 `refund:failed/refund:stuck/reconcile:*` 告警、管理台「支付退款」页签与人工重推，并把渠道契约泛化为 `verifyNotify()`（验签+事件归一）与 `fetchBill({date})`（日终账单）；
> 代码与测试已就绪，生产真实网关只需按同一契约接入商户参数（见 §5、§6）。
> 订单与流水口径已按真实账本设计（金额整数分、一次缴纳一条记录、状态机 `PENDING → PAID → REFUNDED / FORFEITED`，
> 抢单失败只退本人那笔、重复确认幂等、封禁/注销按角色结算）。本文件列出接入真实网关前必须补齐的部分，
> 以及不依赖网关、现在就能定的口径。

## 1. 必须由业务/商户提供的前置条件

| 项 | 说明 |
|---|---|
| 商户号与密钥 | 微信支付/支付宝商户号、API 密钥、证书（`cert.pem`/`key.pem`）、回调验签公钥 |
| 结算与退款权限 | 至少需要「预授权或支付 + 原路退款 + 部分退款」能力；保证金没收需要能「退给平台/不退」，需与支付渠道确认合规路径 |
| 域名与 HTTPS | 支付回调必须是公网 HTTPS 且域名已备案；依赖 `docs/runbook.md` §2.5 完成 |
| 合规文本 | 协议 v1.2：明确收款主体、保证金性质（履约担保）、退款时效、争议处理与发票口径；隐私政策补充支付机构共享信息的说明 |

## 2. 代码接入点（已预留）

| 位置 | 现状 | 接入真实网关需要做的 |
|---|---|---|
| `src/payments/service.mjs` | 创建流水（PENDING）、标记已支付、退款、没收 | 新增 `createGatewayOrder(payment)`：调用网关统一下单，返回二维码/跳转链接；`confirm` 改为由回调驱动 |
| `src/payments/routes.mjs` | `POST /api/payments/:id/confirm` 演示确认 | 保留为 `PAYMENT_PROVIDER=demo` 模式；新增 `POST /api/payments/notify/:provider` 回调路由（验签、幂等、只接受 `PAID` 前状态） |
| `pay.html` | 「支付完成」按钮 | 显示网关二维码/跳转；轮询流水状态；回跳页只做展示，状态以回调为准 |
| `payments.json` | `id/orderId/userId/role/amountCents/status/method/...` | 新增 `gatewayTradeNo`、`notifyRawHash`、`paidAt`（回调时间）、`refundNo`；迁移脚本回填历史 `DEMO` 流水 |
| 对账 | v43：`scripts/pay-reconcile.mjs` 已做渠道账单 ↔ 流水 ↔ 订单快照三方对账（6 类差异、报告 `reports/reconcile/reconcile-<date>.json`、`--fix-snapshots`） | 真实渠道实现 `channel.fetchBill({date})` 返回渠道日终账单行；沙箱 `fetchBill` 由本地流水投影，仅用于跑通链路与发现快照漂移 |

## 3. 必须守住的幂等与安全要求

1. **回调先验签再落库**；同一 `gatewayTradeNo` 多次回调只生效一次（状态机只允许 `PENDING → PAID`，其余直接返回成功）。
2. **金额以服务端流水为准**：回调金额、币种与本地 `amountCents` 不一致时置为异常并告警，绝不入账。
3. **订单状态与支付状态解耦**：只有流水 `PAID` 后才允许推进订单（沿用现有 `ensureBuyerDeposit / claimWithDeposit` 的校验点）。
4. **退款/没收走网关原路（v42 起以 `refund` 子状态落地）**：业务判定应退时流水立即 `status=REFUNDED` 并生成 `refund.status=PENDING` 任务（`refund.no` 即渠道 `out_refund_no`、幂等键）；只有渠道受理并确认成功才把 `refund.status` 置 `SUCCESS`（带 `channelRefundNo`）；失败保持/重试，达上限转 `FAILED + manual` 由人工重推（`scripts/pay-refunds.mjs --retry <payId>`）。`demo` 渠道无 `refund` 子对象，维持同步退回；`FORFEITED` 不调渠道退款。
5. **超时关闭**：`PENDING` 流水超时（当前 `ORDER_DEPOSIT_TTL_HOURS` 24h）调网关关单，再置 `EXPIRED`。
6. **密钥不进仓库**：只放 `~/site.env`（权限 600）或服务器密钥文件；日志与错误响应不得回显密钥、完整回调报文中的敏感字段。

## 4. 建议实施顺序

1. 完成域名 + HTTPS 与 `SITE_ORIGIN`（§2.5）；
2. 用沙箱商户号接通「下单 → 回调 → 支付成功」最小闭环，`PAYMENT_PROVIDER=sandbox` 开关默认关闭；
3. 补退款/没收/关单三条路径与日终对账脚本；
4. 更新协议 v1.2 与隐私政策并重新收集同意；
5. 灰度：先单人小额，再放开。

## 5. v41 已实现（沙箱模式）与真实网关接入契约

- 渠道开关：`PAYMENT_PROVIDER=demo`（默认）/ `sandbox`（沙箱）；`PAYMENT_WEBHOOK_SECRET` 配回调密钥。
- 路由：
  - `GET /api/payments/summary` 返回 `provider` 与流水 `provider/gatewayTradeNo/checkoutUrl`；
  - `POST /api/payments/deposit` 在 sandbox 下为每条 PENDING 流水生成 `gatewayTradeNo=sbx_<时间>_<随机>` 与 `checkoutUrl`；
  - `POST /api/payments/:id/confirm` 仅 demo 渠道可用，sandbox 下返回 409；
  - `POST /api/payments/:id/sandbox/pay` 模拟沙箱收银台：仅本人、服务端用密钥签发与外部回调同格式的报文并调用同一处理函数；
  - `POST /api/payments/notify/:provider` 外部回调入口：无需会话，读取原始请求体（v43 起不限定 `Content-Type`，最多 64KB），由渠道 `verifyNotify({headers, rawBody, now})` 验签并归一为 `payment.paid / refund.succeeded / refund.failed`；sandbox 校验 `X-Payment-Timestamp`（5 分钟内）+ `X-Payment-Signature=hex(HMAC-SHA256(secret, ts + "." + rawBody))`。
- 回调幂等与核对：只处理 `event=payment.paid`；`provider/金额/币种/交易号` 必须与本地流水一致（否则 409 不入账）；同一笔重复回调返回 `alreadyPaid=true`；`PENDING → PAID` 后统一走 `finalizePaidPayment`（买家推进 OPEN；接单方抢单失败仍只退本次一笔）。
- 流水新增字段：`provider`、`gatewayTradeNo`、`checkoutUrl`、`notifyHash`、`refundNo`（老流水缺省 `provider=demo` 兼容）。
- 退款/没收：订单完成/取消/违约时按原口径把流水置 `REFUNDED/FORFEITED`，订单快照继续镜像；`sandbox` 的 `REFUNDED` 流水在 v42 起不再同步伪造退款成功，而是生成 `refund` 子对象进入渠道退款队列（见 §6）。
- 测试：`tests/site/payment-gateway.test.mjs`（缺签/错签/过期/少额/错币种不入账、有效回调推进 OPEN、重复回调幂等、沙箱收银台接单与退款单号）。

**接入生产真实网关仍需补齐的只有外部条件与渠道适配**：

1. 域名 + HTTPS（§2.5）与商户号/密钥/证书；把 `~/site.env` 的 `PAYMENT_PROVIDER` 从 `demo` 切到真实适配器名，并配置 `PAYMENT_WEBHOOK_SECRET`；
2. 真实渠道适配器（微信支付 V3 / 支付宝）负责：统一下单返回 `gatewayTradeNo/checkoutUrl`、回调验签（证书/平台公钥）后转成上面的标准 `payment.paid` 报文、原路退款/关单 API、日终账单；
3. 生产默认仍 `demo`，未获商户资质前不产生真实资金流；切换与回滚只需改 `~/site.env` 的 `PAYMENT_PROVIDER` 并重启。

## 6. v42–v43 已实现：渠道退款任务闭环、回调契约泛化与日终对账（沙箱可跑通）

- **数据（`payments.json` 流水 `refund` 子对象，仅 gateway 渠道）**：
  `{ status: 'PENDING'|'SUCCESS'|'FAILED', no: 'rf_<ts>_<hex>', requestedAt, succeededAt, channelRefundNo, attempts, queries, lastAttemptAt, nextTryAt, error, manual, notifyHash }`；
  `refund.no` 即我方退款单号 = 渠道 `out_refund_no`（幂等键，生成后不再变化）；`refundNo` 字段保留为其镜像。
  老流水没有 `refund` 对象时不做任何渠道动作（不会把历史沙箱/演示流水误当真退款重推）。
- **产生**：`settleOrderDeposits`（订单侧唯一退款收口）在 `status=REFUNDED` 的同一次写盘里生成 `refund=PENDING` 任务，不新建队列文件（流水本身即 outbox）。
- **执行**：`src/payments/refund-worker.mjs`；`server.js` 启动进程内定时器（默认 15s，`PAYMENT_REFUND_WORKER=0` 可关）。到期任务：新任务/可重试 `FAILED` → `channel.refund({payment, refundNo, attempt, now})`；已受理 `PENDING` 且 `attempts>0` → `channel.queryRefund({payment, refundNo, now})`（`PAYMENT_REFUND_QUERY_AFTER_MS`，默认 5 分钟起查）。可重试失败退避 30s→2m→10m→1h→6h，8 次后或不可重试失败 → `FAILED + manual=true`；查询上限 96 次。`scripts/pay-refunds.mjs` 支持 `--once / --retry <payId> / --now / --limit / --json`。
- **回调**：`POST /api/payments/notify/:provider` 验签后按 `event` 分发：`payment.paid`（原逻辑）、`refund.succeeded` / `refund.failed`（`{ refundNo, channelRefundNo?, amountCents, currency, reason?, retryable? }`）。`markGatewayRefundResult` 校验渠道/退款单号/金额/币种，已 `SUCCESS` 的退款再收到任何结果幂等忽略且不回退。
- **沙箱模拟（仅联调/测试）**：`PAYMENT_SANDBOX_REFUND_MODE=sync|pending|retry|fatal`；`sync` 默认同步成功（`channelRefundNo = sbxrf_*`）；`pending` 受理后等回调、`queryRefund` 返回成功（模拟丢回调）；`retry` 前 `PAYMENT_SANDBOX_RETRY_FAILS` 次可重试失败；`fatal` 不可重试失败。
- **测试**：`tests/site/payment-refund.test.mjs`（4 用例）、`tests/scripts/pay-refunds.test.mjs`（2 用例）；`tests/site/payment-gateway.test.mjs` 改为断言结算只生成 `PENDING` 任务。v43 新增 `tests/scripts/pay-reconcile.test.mjs`（4 用例）、`tests/site/admin-payments.test.mjs`（2 用例）并扩充 `ops-watch`/`demo-ops`/`payment-refund`。总数 85 文件 / 334 用例。
- **渠道适配契约（接入真实渠道时新增 `channels/wechat.mjs`、`channels/alipay.mjs` 并注册到 `channels/index.mjs`）**：
  `name/gateway/issueTradeNo()/checkoutUrl({orderId,role})/refund({payment,refundNo,attempt,now})/queryRefund({payment,refundNo,now})`，退款与查询返回 `{ state: 'SUCCESS'|'PENDING'|'FAILED', channelRefundNo?, retryable?, error? }`；
  v43 新增两项契约：
  - `verifyNotify({ headers, rawBody, now })` → `{ event: 'payment.paid'|'refund.succeeded'|'refund.failed', notifyHash, ignored?, data }`；`payment.paid` 的 `data` 为 `{ paymentId, tradeNo, amountCents, currency, method }`，退款事件为 `{ refundNo, state, channelRefundNo?, amountCents, currency, reason?, retryable? }`。`routes.mjs` 统一按 `event` 分发（不再内置沙箱验签）；渠道验签失败抛 401、报文非法抛 400。
  - `fetchBill({ date })`（`date` 为北京时间 `YYYY-MM-DD`）→ 已结算行数组 `[{ type: 'PAY'|'REFUND', outTradeNo, refundNo?, channelTradeNo?, channelRefundNo?, amountCents, status: 'SUCCESS', channelTime, feeCents }]`；`reconcile.mjs` 只消费 `SUCCESS` 行，非 `SUCCESS` 行忽略。
  - 注意：`handleNotify` 目前固定按 JSON `{ok:true,code:'SUCCESS'}` 应答；接支付宝（要求纯文本 `success`）或微信 V3（需 AES-GCM 解密资源）时，需让渠道应答格式可配置。
- **v43 第二步已实现（本地/线上沙箱）**：
  - 日终对账 `src/payments/reconcile.mjs` + `scripts/pay-reconcile.mjs`：按北京时间自然日比对，6 类差异 `only_channel / only_local / amount_mismatch / status_mismatch / duplicate_trade / snapshot_drift`；输出 `reports/reconcile/reconcile-<date>.json`（含 `ok/summary/byType/diffs`）；`--fix-snapshots` 仅修订单快照漂移且要求 `paymentId` 指向同单；退出码 0 平账 / 1 有差异 / 2 用法错误；`--bill-file` 可注入账单复现差异。
  - 巡检告警：`refund:failed`、`refund:stuck`（默认 30 分钟，`OPS_REFUND_STUCK_MINUTES`）、`reconcile:missing`、`reconcile:diff`（`OPS_RECONCILE_DIR` 默认 `reports/reconcile`，应有日期=北京时间昨天、00:00–03:00 宽限为前天；`OPS_RECONCILE_REQUIRED=0` 可关）。
  - 前端与管理台：订单保证金快照附带 `refundStatus/refundManual`（不暴露 `paymentId`），`pay.html`/`order.html`/`my-orders.html` 显示退款子状态；`/admin.html` 「支付退款」页签（`GET /api/admin/payments`）与人工重推（`POST /api/admin/payments/:id/retry-refund`，重置后立即跑一轮退款批处理）。
- **仍未做**：真实渠道适配器（微信支付 V3 / 支付宝的表单与证书验签、AES-GCM 回调解密、退款 API、真实日终账单、应答格式差异）；这些与商户资质、域名 HTTPS 绑定，线上 `demo` 模式下对账报告为 `providers: []` 的空平账。
