# T-003 Attempt 01 · Builder Note

## 本次完成

- 新增 `src/forum/**`：store、service、routes、validation、index
- 新增四个论坛页面：`forum.html`、`forum-board.html`、`forum-thread.html`、`forum-new.html`
- `server.js` 接入 `/api/forum/**` 和 `/forum` 页面路由
- `index.html` 增加论坛导航
- `createThread` 支持 `refType=ORDER` / `refId`，供 T-004 创建订单讨论帖
- 新增 4 个 `tests/site/forum*.test.mjs`，论坛 18 个测试

## 验证

```text
Test Files  10 passed (10)
Tests       56 passed (56)

node scripts/verify.mjs --task T-003
10 个阶段 PASS，0 违规，2 条告警
```

## 说明

- 使用 `data/forum.json` 文件存储，首次访问自动写入三个板块
- 没有数据库、没有第三方依赖
- 没有举报/管理员治理，属于 out_of_scope
- T-001 的 19 个测试继续通过
