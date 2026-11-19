# T-004 Attempt 01 · Review

## 结论

**approve**。打车式抢单核心完成，65 个 Vitest 测试通过，10 个 verify 阶段通过。

## 验证证据

```text
node node_modules/vitest/vitest.mjs run
Test Files  14 passed (14)
Tests       65 passed (65)

node scripts/verify.mjs --task T-004
[schema] PASS
[scope] PASS
[test_integrity] PASS 7/7
[typecheck] PASS
[lint] PASS
[unit] PASS
[invariant] PASS（3 条 uncovered，T-004 无投标）
[i18n_parity] PASS
[build] PASS
[security] PASS
结果：PASSED（0 项违规，2 条告警，实跑阶段 10 个）
```

## 已完成

- 发单：标题/描述/地点/预算/期望时间，状态 OPEN
- 抢单大厅只展示 OPEN 订单
- 服务商先到先得接单；发单方不能接自己的单；第二个服务商 409
- 两个并发接单只有一个成功（JSON store 串行队列）
- `CLAIMED → IN_PROGRESS`（服务商）→ `COMPLETED`（发单方）
- `OPEN/CLAIMED → CANCELLED`（发单方）
- 创建订单自动生成 demand 板块讨论帖，`refType=ORDER/refId=订单 id`
- 页面：`/orders`、`/orders/new`、`/orders/:id`
- 首页导航加入抢单大厅；T-001 竞标评审保留 legacy
- T-001/T-002/T-003 测试全部继续通过

## 非阻断项

1. 没有浏览器点击 E2E；当前是 Vitest + 真实 HTTP 服务。
2. 没有支付、评价、通知，属于 out_of_scope。
3. `bids/T-004` 不存在，INV-001..003 按 uncovered 告警；抢单不涉及投标评分。
4. 文件存储单实例，不是生产数据库。

## 产物

- `reports/T-004/attempt-01/verify.json`
- `reports/T-004/attempt-01/verify.log`
- `reports/T-004/attempt-01/unit.log`
- `reports/T-004/attempt-01/junit.xml`
- `reports/T-004/attempt-01/review.json`
- `reports/T-004/attempt-01/review.md`
- `reports/T-004/attempt-01/builder.md`
