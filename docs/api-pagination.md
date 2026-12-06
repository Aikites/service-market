# 接口分页约定

本站有三类列表，各自的分页方式不同。**这不是随手写的三套，是三种不同的翻页语义**；
但同一站点里三套并存确实增加了前端的记忆成本，所以在这里统一说明，新接口优先复用其中一种。

## 1. 论坛：页码分页（`page` / `pageSize` / `total` / `totalPages`）

```
GET /api/forum/threads?board=tech&page=2&pageSize=20
GET /api/forum/threads/:id?page=1          # 帖子详情里的回复分页
```

响应：

```json
{ "ok": true, "page": 2, "pageSize": 20, "total": 43, "totalPages": 3, "items": [] }
```

**为什么用页码**：帖子列表有"第 N 页"的直觉，楼层也有天然的页概念，
运营和用户都会说"翻到第 3 页"。页码越界会被夹到合法范围（不报错），
`totalPages` 最小为 1。

适用：论坛帖子列表、帖子内回复、后台帖子列表（后台实际是 `total` + 一次取 200 条）。

## 2. 订单 / 后台列表：游标式 offset（`limit` / `offset` / `hasMore`）

```
GET /api/orders?status=OPEN&limit=20&offset=40
GET /api/orders?scope=mine&limit=20&offset=0
GET /api/admin/orders?limit=50&offset=100
```

响应：

```json
{ "ok": true, "total": 137, "orders": [], "hasMore": true }
```

**为什么用 offset**：订单列表会随抢单实时变化，页码会漂移（第 2 页可能因为
新单插入而重复或漏项）。前端是"加载更多"而不是页码条，用 offset 累加即可；
`total` 始终是过滤后的全量条数，`hasMore` 由服务端算，前端不要自己推。

适用：发单广场、我的发单 / 我接的单、后台订单与用户列表。

## 3. 通知：时间游标（`before`）

```
GET /api/notifications?limit=20&before=2026-12-06T10:00:00.000Z
```

响应：

```json
{ "ok": true, "items": [], "unread": 3, "hasMore": true }
```

**为什么用时间游标**：通知是持续插入的流，"未读"状态还会变。
`before` 取"比这个时间更早的"，新通知插进来不会把已加载的列表顶走。
服务端不额外下发 `nextBefore`：前端把本页最后一条的 `createdAt` 原样回传即可，
少一个需要保持同步的字段。

## 4. 新增接口的选择建议

| 场景 | 用哪种 | 理由 |
|---|---|---|
| 有稳定"页"概念、用户会跳页 | 页码 | 可分享链接、可回跳 |
| 无限滚动、数据实时变化 | limit/offset | 实现简单，前端累加即可 |
| 时间流、持续插入 | 时间游标 | 不会重复/漏项 |

无论哪种，都必须：

- 服务端夹取上限（论坛 `pageSize` ≤ 50、订单 `limit` ≤ 50、后台 ≤ 200），
  防止一次拉全表；
- `total` / `page` / `hasMore` 由服务端返回，前端不自行推算；
- 非法参数回退到默认值而不是 500。

## 5. 已知差异（不改的理由）

- 论坛返回 `items`，订单返回 `orders`，通知返回 `items`：字段名跟业务实体走，
  强行统一成 `items` 会让订单接口的调用方多一层解包。
- 订单 `scope=mine|taken` 与公开列表共用 `/api/orders`，靠 `scope` 区分；
  两者分页字段一致，前端可以复用同一段加载逻辑。
