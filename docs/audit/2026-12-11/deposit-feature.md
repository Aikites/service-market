# 保证金与支付页（v33 / 2026-12-11）

发单、接单都要先缴一笔**可退的保证金**，最低 ¥10。这一版把「钱」这一环补上了：以前发单直接进大厅，
接单直接落 CLAIMED，双方都没有任何履约成本，跑单和放鸽子只影响信用分，对演示来说说服力不够。

## 一、规则

| 场景 | 金额 | 何时缴 | 退/没收 |
|---|---|---|---|
| 发布保证金 | 发单方自填，**≥ ¥10**，默认 ¥10 | 发完单，进大厅**之前** | 完成 / 取消 / 超时关闭 / 删单 → 原路退回；发单方违约 → 没收 |
| 接单保证金 | **≥ ¥10**，默认 ¥10 | 点「接单」时，抢单**之前** | 完成 / 被发单方取消 / 放弃接单 → 退回；开始服务后跑路、被判违约 → 没收 |

- 金额一律整数分，服务端校验；前端只能决定「多缴」，不能「少缴」。
- 未缴发布保证金的单是 `PENDING_DEPOSIT` 状态：**不进大厅、不占接单额度、不能接单**，24 小时未支付自动关闭。
- 演示环境没有真实网关：支付页的「支付完成」把流水直接置为 `PAID`（`method=DEMO`），不会真实扣款。

## 二、状态机变化

```
PENDING_DEPOSIT --支付--> OPEN --接单(需接单保证金)--> CLAIMED --开始--> IN_PROGRESS --确认--> COMPLETED
        |                    |                              |                |
        +--取消/超时--------> CANCELLED <------------------+----------------+
```

`PENDING_DEPOSIT` 只在保证金开启时写入；`DEPOSIT_REQUIRED=0` 时发单直接落 `OPEN`（老测试/巡检用）。

## 三、接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/payments/summary?orderId=&role=BUYER\|PROVIDER` | 订单要缴多少、我缴过什么、订单快照 |
| POST | `/api/payments/deposit` | `{orderId, role, amountCents?}` 创建/复用待支付流水（30 分钟有效） |
| POST | `/api/payments/:id/confirm` | 演示「支付完成」。BUYER → 订单进 OPEN；PROVIDER → 当场抢单 |
| GET | `/pay?order=<id>&role=BUYER\|PROVIDER` | 支付页（未登录会带完整 next 跳登录） |

关键的一致性处理：**接单保证金付完但抢单失败**（被人抢先 / 额度用尽 / 被拉黑）时，服务端把流水
退回并回 409，错误文案带「（保证金已退回）」——不能先扣钱再告诉用户单没了。

## 四、数据

- 新文件 `data/payments.json`（`PAYMENTS_DATA_FILE` 可覆盖），一条记录一次缴纳：
  `{ id, orderId, userId, role, amountCents, status, method, createdAt, paidAt, refundedAt, forfeitedAt }`
  状态：`PENDING → PAID → REFUNDED / FORFEITED`，`PENDING → EXPIRED`。
- 订单上只存快照 `deposits.buyer / deposits.provider = { amountCents, paymentId, status, paidAt, refundedAt }`，
  支付流水是唯一账本，订单展示读快照。
- `/api/health` 纳入 `payments`（13 个数据文件）；备份脚本把 `payments.json` 一起打包。
- 结算都在订单写锁**之外**做（payments 有自己的写队列），避免两把锁互等；结算失败只记日志，不回滚订单状态。

## 五、老数据迁移

功能上线前创建的订单没有保证金字段。`scripts/migrate-deposits.mjs` 给它们补流水：

- `PAID`（进行中的单）/ `REFUNDED`（已完成、已取消）/ `FORFEITED`（违约责任方）；
- `method=MIGRATED`，`paidAt` 用订单创建时间，可在后台/数据里一眼区分补录与真实支付；
- 幂等：已有 `deposits` 的订单跳过。

## 六、演示脚本（3 分钟）

1. 用 `liming@qq.com / abc123456` 登录 → 「发布订单」，填完表单把**发布保证金**保持 ¥10 → 发布。
2. 自动跳到支付页：左边订单信息，右边金额 + 三种支付方式 → 点「支付完成」。
3. 成功页点「查看订单」：状态从「待缴保证金」变成「待接单」，标签显示「发布保证金 ¥10.00 · 已缴」。
4. 换 `wangfang@qq.com / abc123456` 打开同一单 → 点「接单」→ 支付页（接单保证金 ¥10）→ 支付完成。
5. 回到订单：状态「已接单」，标签多出「接单保证金 ¥10.00 · 已缴」。
6. 想演示退回：发单方「取消订单」→ 两个保证金标签都变成「已退回」。

演示要点：金额输入里填 5 元会被当场拦下（「保证金不得低于 ¥10」），服务端同样拒绝——
前端改不动这条规则。

## 七、开关

- `DEPOSIT_REQUIRED`（默认开）：`0/false/off/no` 关闭保证金，回到 v32 的「发单即 OPEN」行为。
- `DEPOSIT_MIN_CENTS`（默认 1000）：最低保证金，改它会让文案与校验一起变。
- `ORDER_DEPOSIT_TTL_HOURS`（默认 24）：待缴保证金订单的自动关闭时限。
