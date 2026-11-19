# T-004 Attempt 01 · Builder Note

## 本次完成

- 新增 `src/orders/**`：status、store、validation、service、routes、index
- 新增 `orders.html`、`orders-new.html`、`order.html`
- `server.js` 接入 `/api/orders/**` 与页面路由
- `index.html` 增加抢单大厅入口
- 创建订单时调用 T-003 `createThread` 自动生成 demand 讨论帖
- 新增 4 个订单测试文件；全量 65 个测试通过

## 验证

```text
Test Files  14 passed (14)
Tests       65 passed (65)

node scripts/verify.mjs --task T-004
10 个阶段 PASS，0 违规，2 条告警
```

## 说明

- JSON 文件存储：`data/orders.json`，测试用 `ORDERS_DATA_FILE` 临时文件
- 先到先得用 JSON store 串行队列 + 状态检查；并发接单测试通过
- 不改 `src/bid/**`；T-001 竞标评审保留 legacy
- 没有支付/评价/通知
