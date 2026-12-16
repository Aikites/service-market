# 第三轮检查问题修复记录（v36）

对应报告：`docs/audit/2026-12-16/full-check-round3.md`
时间：2026-12-16 22:52–23:05（GMT+8）

## 一、修复内容

### P1-1 接单人重复确认支付不再误退保证金
- 文件：`src/payments/routes.mjs`（`handleConfirm`）
- 改动：接单人确认前先查订单；若订单已是本人接下的 `CLAIMED / IN_PROGRESS / COMPLETED`，直接返回 200（`alreadyPaid` 按原值），不再走 `claimOrder`，也不再触发退款。
- 测试：`tests/site/deposit.test.mjs` 新增「接单人重复确认支付保持幂等：不误退保证金，订单仍归本人」。

### P1-2 抢单失败只退本次那一笔保证金
- 文件：`src/payments/service.mjs`（`settleOrderDeposits` 新增可选 `paymentId` / `userId` 过滤）、`src/payments/routes.mjs`（抢单失败退款传 `paymentId: payment.id`）
- 改动：`settleOrderDeposits` 在按 `orderId + role` 匹配基础上，可用 `paymentId` 或 `userId` 收窄；抢单失败只退失败者本次流水，同单其他接单人的 PAID 保证金不受影响。
- 测试：现有「两个人抢同一单」用例补断言：先到者保证金仍为 `PAID`、订单快照 `providerDeposit.status` 仍为 `PAID`。

### P2-1 封禁 / 注销在途订单补齐保证金结算
- 文件：`src/orders/service.mjs`（`cancelOrdersOfUser`、`settleDepositsForOrder`）
- 改动：`cancelOrdersOfUser` 在订单写锁内收集 `settlements`，锁外逐单调用 `settleDepositsForOrder`：
  - 发单方被封/注销：`PENDING_DEPOSIT` 单也直接关闭并退已缴保证金；`OPEN/CLAIMED/IN_PROGRESS` 单关闭，双方保证金退回；
  - 接单人被封/注销的 `CLAIMED` 单：释放回大厅，用 `userId` 只退该接单人本人那一笔，发单方保证金保持 `PAID`；
  - 接单人被封/注销的 `IN_PROGRESS` 单：服务中止（`cancelledBy = SYSTEM`），发单方退回、接单人用 `userId` 精准没收；
  - 封禁与注销清理（`src/auth/purge.mjs` 调用同一函数）同时生效。
- 测试：`tests/site/deposit.test.mjs` 新增导出测试组「保证金：封禁清理」3 条（封禁发单方、封禁接单人进行中、封禁接单人已接未开始并换人完成）。

### P3-1 会话解析拒绝所有非 ACTIVE 账号
- 文件：`src/auth/session.mjs`（`resolveSession`：`if (user.status !== 'ACTIVE') return null;`）
- 测试：`tests/site/account-purge.test.mjs` 新增「非 ACTIVE 状态的旧会话立即失效（即使会话记录还残留）」：手工把账号置为 `DELETED` 但不删会话，`/api/auth/me` 与写接口均 401。

### P3-2 实名撤回拦下违约争议冻结单
- 文件：`src/auth/realname.mjs`（`withdrawRealname` 新增 `FROZEN_DISPUTE_STATUSES` 检查）
- 口径：`BUYER_BREACH / PROVIDER_BREACH` 冻结单留作举证，争议处理完毕前不能撤回实名，返回 409「你有尚未处理完毕的违约争议订单，暂不能撤回实名信息，请联系管理员」。
- 测试：`tests/site/realname.test.mjs` 新增「有违约争议冻结单时不能撤回实名」。

### P3-3 文档数字同步
- `docs/功能开发说明书.md`、`docs/runbook.md`：全量测试数更新为 72 文件 / 291 用例。

## 二、验证结果

| 项目 | 结果 |
| --- | --- |
| `npx vitest run` | 72 文件 / 291 用例全绿（新增 6 条） |
| `npx eslint .` | 0 错误 0 警告 |
| `npx tsc --noEmit` | 通过 |
| `node scripts/site-check.mjs` | 27/27 |
| `node scripts/verify.mjs` | 10 个阶段全 PASS，0 违规 |
| 本地浏览器只读走查 | 61 次加载，0 JS 异常/坏图/溢出（仅 2 条刻意越权的预期 403） |
| 线上浏览器只读走查 | 同上 |
| 界面/协议核对（本地 + 线上） | 0 问题 |
| 本地 / 线上哈希 | 104 vs 104，完全一致 |

## 三、部署

- 脚本：`deploy/r32_deploy_round3.sh`（工作区 `C:/Users/fx/WorkBuddy/2026-11-19-20-53-20/deploy/`）
- 上传文件：`src/payments/service.mjs`、`src/payments/routes.mjs`、`src/orders/service.mjs`、`src/auth/session.mjs`、`src/auth/realname.mjs`
- 线上备份：`~/backups/round3-20261216-225938`
- 部署脚本 17 项核对全 PASS；线上重启后健康检查 200，与本地 104 文件 sha256 一致。
