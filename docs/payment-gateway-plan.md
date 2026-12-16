# 真实支付网关接入规划（待决策 / 需求方提供商户资质后实施）

> 当前状态：保证金为**站内演示流程**——`POST /api/payments/:id/confirm` 直接置为已支付，`method` 记为 `DEMO`；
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
| 对账 | 本地 `orders.deposits` 与 `payments.json` 自洽 | 增加与网关账单的日终对账脚本（按 `gatewayTradeNo` 匹配，差异进人工队列） |

## 3. 必须守住的幂等与安全要求

1. **回调先验签再落库**；同一 `gatewayTradeNo` 多次回调只生效一次（状态机只允许 `PENDING → PAID`，其余直接返回成功）。
2. **金额以服务端流水为准**：回调金额、币种与本地 `amountCents` 不一致时置为异常并告警，绝不入账。
3. **订单状态与支付状态解耦**：只有流水 `PAID` 后才允许推进订单（沿用现有 `ensureBuyerDeposit / claimWithDeposit` 的校验点）。
4. **退款/没收走网关原路**：网关退款成功（或受理成功）后才把流水改为 `REFUNDED`；失败保持 `PAID` 并重试，记 `settleReason`。
5. **超时关闭**：`PENDING` 流水超时（当前 `ORDER_DEPOSIT_TTL_HOURS` 24h）调网关关单，再置 `EXPIRED`。
6. **密钥不进仓库**：只放 `~/site.env`（权限 600）或服务器密钥文件；日志与错误响应不得回显密钥、完整回调报文中的敏感字段。

## 4. 建议实施顺序

1. 完成域名 + HTTPS 与 `SITE_ORIGIN`（§2.5）；
2. 用沙箱商户号接通「下单 → 回调 → 支付成功」最小闭环，`PAYMENT_PROVIDER=sandbox` 开关默认关闭；
3. 补退款/没收/关单三条路径与日终对账脚本；
4. 更新协议 v1.2 与隐私政策并重新收集同意；
5. 灰度：先单人小额，再放开。
