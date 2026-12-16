# 全站检查报告（第三轮，v35 之后）

- 时间：2026-12-16 22:35–22:55（GMT+8）
- 对象：本地 `http://127.0.0.1:3000`、线上 `http://175.24.207.162:9022`，代码版本 `351d162`（v35）
- 方式：只读检查 + 测试进程内独立数据目录复现（未修改本地/线上任何业务数据与站点代码）

## 一、结论

整体质量稳定：自动化测试、巡检、规范、类型、权限、数据对账、浏览器走查全部通过；本地与线上 104 个文件哈希一致。

但本轮在**保证金链路**发现 2 个可复现的记账缺陷（P1）和 1 个封禁/注销场景的保证金滞留缺陷（P2），均已用临时 vitest 用例在隔离数据目录中复现并留证。另有 3 项 P3（会话状态兜底、实名撤回口径、文档数字漂移）。

## 二、已通过的检查

| 检查项 | 结果 |
| --- | --- |
| `npx vitest run` | 72 文件 / 285 用例全绿（首轮与 eslint/tsc/site-check 并行时出现 1 次 vitest 内部 `writeFile` 报错、仅跑出 71/275，单独复跑两次均全绿，判定为并发跑测试的偶发，与站点代码无关） |
| `npx eslint .` / `npx tsc --noEmit` | 0 错误 / 0 错误 |
| `node scripts/site-check.mjs` | 27/27 通过 |
| `node scripts/verify.mjs` | 10 个阶段全部 PASS，0 违规（2 条 INV-002 告警为既有说明） |
| 卫生：`/api/health` | 本地、线上均 200 |
| 本地/线上文件哈希 | 104 vs 104，diff 0（`server.js`、`*.html`、`assets/*.js`、`src/**/*.mjs`、`scripts/purge-accounts.mjs`） |
| 浏览器走查（`deploy/_audit_v35.mjs`） | 本地 61 次、线上 61 次页面加载：0 JS 异常、0 坏图、0 横向溢出；后台 7 个 tab 正常。仅 2 条预期内 403（故意用李明访问王芳的订单支付页、反之），属越权拦截，不是缺陷 |
| 新界面核对（`/tmp/ui_round2.mjs`） | 本地、线上均 0 问题：李明可见「撤回实名信息」、陈杰不可见、后台「待处理注销 0」与用户表正常、协议/隐私 v1.1 文案 7 项全过 |
| 数据对账（本地/线上） | 本地 6 用户/11 单/11 流水（PAID 10、REFUNDED 1），线上 16 用户/13 单/16 流水（PAID 11、REFUNDED 5）；无孤儿流水、无低于 ¥10 流水、无已关闭订单仍 PAID、无 PENDING_DEPOSIT 却已付款 |
| 新增接口权限与 CSRF | 11 项全过：匿名 DELETE 实名 401、匿名/普通用户 purge 401/403、未实名接单保证金 403、跨源 purge 与跨源 DELETE 实名 403 等 |
| 安全头与敏感路径 | CSP、X-Content-Type-Options、X-Frame-Options、Referrer-Policy、Permissions-Policy 本地线上一致；12 个敏感路径（data/*.json、server.js、src/、.git、docs、scripts、tests 等）全部 404 |
| 站内链接与资源 | 8 个静态引用全部 200；`/hall`、`/orders/new`、`/forum/new` 等动态路由由服务端处理 |
| 注销清理脚本预览 | `node scripts/purge-accounts.mjs` 输出「没有到期的注销申请」，未写文件 |
| 仓库状态 | 工作区干净（`git status` 0 项），提交 `351d162` |

## 三、发现的问题

### P1-1 接单人重复确认支付会把自己的保证金退掉（幂等缺陷）

- 位置：`src/payments/routes.mjs:74-98`（`handleConfirm`）
- 原因：`confirmPayment` 对已支付流水正确返回 `alreadyPaid: true`，但随后仍无条件调用 `claimOrder`。订单此时已是 `CLAIMED` 且接单人就是本人，`claimOrder` 抛 409「订单已被别人接走」，进入 `catch` 后又调用 `settleOrderDeposits({ roles: ['PROVIDER'] })`，把刚缴的保证金标成 `REFUNDED`。
- 复现（隔离测试服务，`DEPOSIT_REQUIRED=1`）：

  ```
  发单方缴发布保证金 → 接单方缴接单保证金并确认（成功，订单 CLAIMED）
  对同一笔流水再次 POST /api/payments/:id/confirm
  结果：first=200 second=409 err=订单已被别人接走（保证金已退回）
        order=CLAIMED provider=本人 deposits=BUYER:PAID,PROVIDER:REFUNDED
  ```

- 影响：网络重试、双击、双标签页等任何重复确认，都会让已接单的接单人失去保证金担保，订单快照仍显示 `PAID`，两边账不一致；页面还会向已成功的用户弹出误导性错误。
- 建议：
  1. `handleConfirm` 在 `alreadyPaid` 且订单 `providerId === 该用户`、状态为 `CLAIMED/IN_PROGRESS/COMPLETED` 时直接返回 200（真幂等），不再调 `claimOrder`；
  2. 抢单失败退款只针对**本次**支付流水（见 P1-2）。

### P1-2 抢单失败退款会连带退掉另一位接单人的保证金

- 位置：`src/payments/routes.mjs:85-90`；`src/payments/service.mjs:224-256`（`settleOrderDeposits` 按 `orderId + role` 匹配全部流水）
- 原因：退款调用只传 `orderId` 和 `roles: ['PROVIDER']`，会把该订单所有 `PROVIDER + PAID` 流水全部置为 `REFUNDED`。
- 复现（隔离测试服务）：

  ```
  A 创建接单保证金流水（不确认） → B 缴款并确认抢单成功（订单 CLAIMED，接单人为 B）
  A 确认自己的流水 → 抢单失败返回 409「（保证金已退回）」
  结果：order=CLAIMED provider=B
        deposits=BUYER:buyer:PAID,PROVIDER:A:REFUNDED,PROVIDER:B:REFUNDED
  ```

- 影响：B 仍在履约，但其保证金已被退回，订单快照与流水不一致，保证金对 B 失去约束；后续完成/违约结算也找不到这笔 PAID 流水。
- 建议：`settleOrderDeposits` 增加可选 `paymentId`（或 `userId`）过滤条件；抢单失败退款只退本次 `payment.id`。同时可考虑在 `claimOrder` 成功时把同单其他用户的 `PENDING/PAID` 接单保证金一并清理并退回。

### P2-1 封禁 / 注销用户时在途订单关闭了，但保证金没有结算

- 位置：`src/orders/service.mjs:1111-1206`（`cancelOrdersOfUser` 只改订单状态并发通知，没有调用 `settleDepositsForOrder`）；调用方 `src/admin/routes.mjs:355`（封禁）、`src/auth/purge.mjs:53`（注销清理）
- 对照：发单方取消（854 行）、接单人放弃（947/959 行）、超时清扫（454/457 行）、删单（1242 行）、违约判定（1280 行）都会在锁外结算保证金，唯独封禁/注销这条路径漏了。
- 复现（隔离测试服务，`DEPOSIT_REQUIRED=1`，已 `start` 的进行中订单）：

  ```
  封禁发单方：order=CANCELLED cleanup={"closed":1} deposits=BUYER:PAID,PROVIDER:PAID
  封禁接单人：order=CANCELLED cleanup={"abandoned":1} deposits=BUYER:PAID,PROVIDER:PAID
  ```

- 影响：
  - 发单方被封、订单关闭后，无辜接单人的保证金一直挂在 `PAID`，永远等不到完成/取消结算；
  - 接单人被封且订单中止后，发单方保证金不退回、接单人保证金也没被没收；
  - 接单人被封但订单只是 `CLOSED→OPEN` 释放时，被释放方的 `PAID` 流水会残留，等下一任接单人完成时被一起「退回」；
  - 注销清理走同一函数，问题相同。另外 `PENDING_DEPOSIT` 状态不在 `cancelOrdersOfUser` 处理范围内，只能等 24h 自动关单。
- 建议：在 `cancelOrdersOfUser` 的 `mutateStore` 之后，参照 `cancelOrder`/`abandonOrder` 的口径对涉及订单逐单结算：发单方被封（订单关闭）→ 退接单人、发单方按规则没收（或至少退无辜方）；接单人被封（CLAIMED 释放）→ 没收或退回其保证金并将快照改回一致；接单人被封（IN_PROGRESS 中止）→ 退发单方、没收接单方；`PENDING_DEPOSIT` 同步置为 `CANCELLED`。并把这条路径补进 `tests/site/deposit.test.mjs` 或 `ban-cleanup.test.mjs`。

### P3-1 会话解析只拦截封禁，不拦截已注销账号

- 位置：`src/auth/session.mjs:90`（`if (user.status === 'BANNED') return null;`）
- 说明：`purgeAccount` 里 `revokeUserSessions(...).catch(() => {})` 吞掉了失败；一旦撤销失败，`DELETED` 账号的旧 Cookie 仍能通过 `requireUser` 继续读写（`resolveSession` 只判 BANNED）。
- 建议：改为 `if (user.status !== 'ACTIVE') return null;`（登录入口已对非 ACTIVE 返回 401，这里补齐兜底）。

### P3-2 实名撤回只拦普通在途单，不拦已冻结的违约争议单

- 位置：`src/auth/realname.mjs:271`（`ACTIVE_ORDER_STATUSES` 只有 `PENDING_DEPOSIT/OPEN/CLAIMED/IN_PROGRESS`）
- 说明：`BUYER_BREACH/PROVIDER_BREACH` 是后台判定违约后冻结保全的订单；当事人此时仍可撤回实名，清除姓名与证件指纹。是否允许属产品/合规口径，若要保留举证身份，应把违约冻结单也计入禁止撤回条件，或在协议里写明。
- 建议：明确口径；如禁止，把 breach 状态加入集合并在提示文案说明。

### P3-3 文档中的测试数字已过时

- `docs/功能开发说明书.md:369`：`全量：71 文件 / 278 用例` → 实际 72 文件 / 285 用例
- `docs/runbook.md:180`：`# 71 文件 / 279 项` → 实际 72 文件 / 285 项

## 四、观察项（非缺陷）

1. 三个后端接口仍未接入前端入口：`/api/messages/blocks`、`/api/risk/quota`、`/api/users/:id/status`（与上一轮一致，可选增强）。
2. 运行测试时若与 `site-check`/eslint/tsc 同时并行执行，偶发 vitest 内部 `writeFile` 报错；串行复跑两次全绿，建议后续 CI/本地巡检串行执行。
3. 已知限制未变：无域名与 HTTPS、邮箱验证非强制、支付为站内演示流程（无真实资金划转）、未成年人只能靠实名年龄校验。
4. 演示账号李明、王芳各 5 张在途单仍踩发单上限，再发第 6 单会 429。

## 五、建议修复顺序

1. **P1-1 + P1-2**（同一处 `handleConfirm`/`settleOrderDeposits`，一起改并补测试）；
2. **P2-1**（封禁/注销补充保证金结算，补测试）；
3. **P3-1**（`resolveSession` 一行兜底）；
4. **P3-2** 口径确认后按需调整；**P3-3** 改文档数字；
5. 之后部署线上并复跑 vitest、site-check、verify 与两端哈希比对。
