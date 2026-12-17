# 真实支付网关接入规划（v41 沙箱闭环已落地；生产仍待商户资质）

> 当前状态（2026-12-18 v41）：默认 `PAYMENT_PROVIDER=demo` 仍是**站内演示流程**——`POST /api/payments/:id/confirm` 直接置为已支付；
> 新增 `PAYMENT_PROVIDER=sandbox` 沙箱网关闭环（下单生成 `gatewayTradeNo` → 只能经 HMAC 回调验签后置 `PAID` → 金额/币种/交易号核对 → 幂等 → 推进订单 → 退款单号），
> 代码与测试已就绪，生产真实网关只需按同一回调契约接入商户参数（见 §5）。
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

## 5. v41 已实现（沙箱模式）与真实网关接入契约

- 渠道开关：`PAYMENT_PROVIDER=demo`（默认）/ `sandbox`（沙箱）；`PAYMENT_WEBHOOK_SECRET` 配回调密钥。
- 路由：
  - `GET /api/payments/summary` 返回 `provider` 与流水 `provider/gatewayTradeNo/checkoutUrl`；
  - `POST /api/payments/deposit` 在 sandbox 下为每条 PENDING 流水生成 `gatewayTradeNo=sbx_<时间>_<随机>` 与 `checkoutUrl`；
  - `POST /api/payments/:id/confirm` 仅 demo 渠道可用，sandbox 下返回 409；
  - `POST /api/payments/:id/sandbox/pay` 模拟沙箱收银台：仅本人、服务端用密钥签发与外部回调同格式的报文并调用同一处理函数；
  - `POST /api/payments/notify/sandbox` 外部回调入口：无需会话，读取原始 JSON 体，校验 `X-Payment-Timestamp`（5 分钟内）+ `X-Payment-Signature=hex(HMAC-SHA256(secret, ts + "." + rawBody))`。
- 回调幂等与核对：只处理 `event=payment.paid`；`provider/金额/币种/交易号` 必须与本地流水一致（否则 409 不入账）；同一笔重复回调返回 `alreadyPaid=true`；`PENDING → PAID` 后统一走 `finalizePaidPayment`（买家推进 OPEN；接单方抢单失败仍只退本次一笔）。
- 流水新增字段：`provider`、`gatewayTradeNo`、`checkoutUrl`、`notifyHash`、`refundNo`（老流水缺省 `provider=demo` 兼容）。
- 退款/没收：沙箱与 demo 在订单完成/取消/违约时按原口径把流水置 `REFUNDED/FORFEITED`，sandbox 的 REFUNDED 流水生成 `refundNo`。
- 测试：`tests/site/payment-gateway.test.mjs`（缺签/错签/过期/少额/错币种不入账、有效回调推进 OPEN、重复回调幂等、沙箱收银台接单与退款单号）。

**接入生产真实网关仍需补齐的只有外部条件与渠道适配**：

1. 域名 + HTTPS（§2.5）与商户号/密钥/证书；把 `~/site.env` 的 `PAYMENT_PROVIDER` 从 `demo` 切到真实适配器名，并配置 `PAYMENT_WEBHOOK_SECRET`；
2. 真实渠道适配器（微信支付 V3 / 支付宝）负责：统一下单返回 `gatewayTradeNo/checkoutUrl`、回调验签（证书/平台公钥）后转成上面的标准 `payment.paid` 报文、原路退款/关单 API、日终账单；
3. 生产默认仍 `demo`，未获商户资质前不产生真实资金流；切换与回滚只需改 `~/site.env` 的 `PAYMENT_PROVIDER` 并重启。
