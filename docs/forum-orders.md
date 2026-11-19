# 论坛与订单讨论帖（T-003）

本文说明论坛的存储、接口与「订单讨论帖」复用点，供 T-004（抢单）直接调用，不需要复制论坛代码。

## 1. 数据文件

- 默认 `data/forum.json`，可用 `FORUM_DATA_FILE` 覆盖；`data/` 已 gitignore。
- 原子写：`tmp + rename`，同进程写操作用 Promise 队列串行（与 `src/auth/store.mjs` 同一思路）。
- 首次访问且文件不存在时自动写入三个板块：`tech`（技术交流）、`demand`（需求讨论）、`chat`（闲聊灌水）。
- 帖子/回复**不物理删除**：删除只把 `status` 改成 `DELETED`，列表与详情一律只返回 `PUBLISHED`。
- 明确限制：v0 单实例文件存储，多进程/多实例会互相覆盖；不是生产数据库。

```json
{
  "version": 1,
  "boards": [{ "slug": "demand", "name": "需求讨论", "description": "需求澄清与订单讨论" }],
  "threads": [
    {
      "id": "thr_...",
      "boardSlug": "demand",
      "authorId": "usr_...",
      "title": "订单讨论：标题",
      "content": "正文",
      "status": "PUBLISHED",
      "pinned": false,
      "refType": "ORDER",
      "refId": "ord_...",
      "createdAt": "2026-11-19T00:00:00.000Z",
      "updatedAt": "2026-11-19T00:00:00.000Z"
    }
  ],
  "replies": [
    { "id": "rep_...", "threadId": "thr_...", "authorId": "usr_...", "content": "回复", "status": "PUBLISHED", "createdAt": "..." }
  ],
  "likes": [{ "threadId": "thr_...", "userId": "usr_...", "createdAt": "..." }]
}
```

## 2. 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/forum/boards` | 公开 | 板块列表（含帖数与回复数） |
| GET | `/api/forum/threads?board=tech&page=1` | 公开 | 帖子列表，`pinned desc, createdAt desc`，每页 20 |
| POST | `/api/forum/threads` | 登录 | 发帖；`boardSlug`、`title` 4–80、`content` 10–5000 |
| GET | `/api/forum/threads/:id?page=1` | 公开 | 详情 + 回复（`createdAt asc`，每页 20） |
| POST | `/api/forum/threads/:id/replies` | 登录 | 回复；`content` 1–2000 |
| POST | `/api/forum/threads/:id/like` | 登录 | 点赞切换；`(threadId,userId)` 唯一 |
| DELETE | `/api/forum/threads/:id` | 作者 | 软删除；非作者 403，未登录 401 |

错误统一 `{ "ok": false, "error": "..." }`；未登录 401，越权 403，不存在/已删除 404，校验失败 400。

页面：`/forum`、`/forum/board/:slug`、`/forum/thread/:id`、`/forum/new`。用户内容在前端一律用 `textContent` 渲染，禁止 `innerHTML`。

## 3. 订单讨论帖：给 T-004 的契约

T-004 创建订单后调用 `src/forum/service.mjs` 的 `createThread`（也可从 `src/forum/index.mjs` 引入）：

```js
import { createThread } from '../forum/service.mjs';

const thread = await createThread({
  boardSlug: 'demand',              // 需求讨论板块
  title: `订单讨论：${order.title}`,  // 4–80 字
  content: `${order.description}\n地点：${order.location}\n预算：¥${order.priceCny}`,
  authorId: buyerId,                // 服务端会话里的 user.id，不来自请求 body
  refType: 'ORDER',                 // 目前支持 ORDER / REQUIREMENT
  refId: order.id,                  // 1–64 位字母/数字/下划线/连字符
});

order.threadId = thread.id;         // 订单详情页链接 /forum/thread/{threadId}
```

约束：

- `refType` 与 `refId` 必须同时提供或同时省略；`refType` 只接受 `ORDER`、`REQUIREMENT`。
- `createThread` 直接抛 `HttpError`（400/401）；T-004 若要对外返回 JSON，需在路由层捕获转换。
- 函数签名被 T-004 依赖后不要随意改动；要扩展请只加可选字段。
- 标题建议带订单前缀（如 `订单讨论：`），前端用 `refType === 'ORDER'` 显示「订单讨论」标签。

## 4. 测试

- `tests/site/forum.test.mjs`：公开读、登录发帖、标题/正文长度校验、页面路由、T-001 接口不回归。
- `tests/site/forum-interactions.test.mjs`：回复立即可见、回复长度校验、点赞两次取消且不重复。
- `tests/site/forum-delete.test.mjs`：作者软删除后列表/详情不可见、非作者 403、重复删除 404。
- `tests/site/forum-order-link.test.mjs`：`createThread` 写入 `refType=ORDER/refId`，详情返回关联。

测试统一用临时 `AUTH_DATA_FILE` + `FORUM_DATA_FILE`，不写仓库 `data/`。
