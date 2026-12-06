# 论坛数据与接口（T-003）

本文说明论坛的存储与接口。**论坛与发单/抢单是两套独立数据**：订单服务不导入论坛模块，建单、改单、删单都不会写入或删除论坛帖子；需要讨论时由用户自行到 `/forum/new` 发帖。

## 1. 数据文件

- 默认 `data/forum.json`，可用 `FORUM_DATA_FILE` 覆盖；`data/` 已 gitignore。
- 原子写：`tmp + rename`，同进程写操作用 Promise 队列串行（与 `src/auth/store.mjs` 同一思路）。
- 首次访问且文件不存在时自动写入三个板块：`tech`（技术交流）、`demand`（需求讨论）、`chat`（闲聊灌水）。
- 帖子/回复**不物理删除**：删除只把 `status` 改成 `DELETED`，列表与详情一律只返回 `PUBLISHED`。
- 明确限制：v0 单实例文件存储，多进程/多实例会互相覆盖；不是生产数据库。

```json
{
  "version": 1,
  "boards": [{ "slug": "demand", "name": "需求讨论", "description": "需求澄清与自由讨论" }],
  "threads": [
    {
      "id": "thr_...",
      "boardSlug": "demand",
      "authorId": "usr_...",
      "title": "示例帖子标题",
      "content": "正文",
      "status": "PUBLISHED",
      "pinned": false,
      "refType": null,
      "refId": null,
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

## 3. 与订单的关系（已解耦）

早期版本会在建单时自动生成一条「订单讨论」帖，并保存 `order.threadId`。该机制已移除：

- `src/orders/service.mjs` 不再导入 `src/forum/**`，建单/改单/删单只读写 `data/orders.json`；
- 订单接口不再返回 `threadId`；
- 论坛列表不再显示「订单讨论」标签，帖子详情也不再展示 `ORDER ord_xxx`；
- 历史数据里可能仍有旧的 `threadId` 字段与旧帖，代码会忽略它们，不影响任何功能。

`createThread` 仍接受可选的 `refType` / `refId`（同时提供或同时省略），用于将来可能的「需求帖」标记；订单服务不再使用。

## 4. 测试

- `tests/site/forum.test.mjs`：公开读、登录发帖、标题/正文长度校验、页面路由、T-001 接口不回归。
- `tests/site/forum-interactions.test.mjs`：回复立即可见、回复长度校验、点赞两次取消且不重复。
- `tests/site/forum-delete.test.mjs`：作者软删除后列表/详情不可见、非作者 403、重复删除 404。
- `tests/site/orders-forum-separation.test.mjs`：建单/改单/删单不改论坛数据，论坛发帖也不影响订单。

测试统一用临时 `AUTH_DATA_FILE` + `FORUM_DATA_FILE`，不写仓库 `data/`。
