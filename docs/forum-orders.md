# 论坛数据与接口（T-003）

本文说明论坛的存储与接口。**论坛与发单/抢单是两套独立数据**：订单服务不导入论坛模块，建单、改单、删单都不会写入或删除论坛帖子；需要讨论时由用户自行到 `/forum/new` 发帖。

## 1. 数据文件

- 默认 `data/forum.json`，可用 `FORUM_DATA_FILE` 覆盖；`data/` 已 gitignore。
- 原子写：`tmp + rename`，同进程写操作用 Promise 队列串行（与 `src/auth/store.mjs` 同一思路）。
- 首次访问且文件不存在时自动写入三个板块：`tech`（技术交流）、`demand`（需求讨论）、`chat`（闲聊灌水）。
- 帖子/回复**不物理删除**：删除只把 `status` 改成 `DELETED`，列表与详情一律只返回 `PUBLISHED`。
  但**附图引用会清空并回收文件**：删帖后图片 URL 立即 404，配额同步释放。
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
| POST | `/api/admin/threads/:id/pin` | ADMIN | 置顶/取消置顶 `{ pinned: boolean }`；`pinned` 非布尔 400，已删除帖子 409 |

置顶是运营位：列表按 `pinned desc` 排序，`pinned` 只能由后台接口写入（发帖接口不接受该字段），
取消后按时间自然回落。已删除的帖子不占置顶位。

错误统一 `{ "ok": false, "error": "..." }`；未登录 401，越权 403，不存在/已删除 404，校验失败 400。

页面：`/forum`、`/forum/board/:slug`、`/forum/thread/:id`、`/forum/new`。用户内容在前端一律用 `textContent` 渲染，禁止 `innerHTML`。

## 3. 与订单的关系（已解耦）

早期版本会在建单时自动生成一条「订单讨论」帖，并保存 `order.threadId`。该机制已移除：

- `src/orders/service.mjs` 不再导入 `src/forum/**`，建单/改单/删单只读写 `data/orders.json`；
- 订单接口不再返回 `threadId`；
- 论坛列表不再显示「订单讨论」标签，帖子详情也不再展示 `ORDER ord_xxx`；
- 历史数据里可能仍有旧的 `threadId` 字段与旧帖，代码会忽略它们，不影响任何功能。

`createThread` 仍接受可选的 `refType` / `refId`（同时提供或同时省略），用于将来可能的「需求帖」标记；订单服务不再使用。

## 3.1 订单附图与服务凭证

跑腿、维修类需求需要"拍一张现场"，完成时也需要留证据，所以订单支持两类图片：

| 字段 | 谁能写 | 数量 | 时机 |
|---|---|---|---|
| `images`（发单附图） | 发单方 | ≤ 3 | 建单时；`PATCH` 可改（订单仍 `OPEN` 时），详情页编辑表单可查看/删除/补传 |
| `proofs`（服务凭证） | 该单接单人 | ≤ 4（累计） | `CLAIMED` / `IN_PROGRESS` 期间，`POST /api/orders/:id/proofs { images }` |

- 两类图片都必须是本站 `/uploads/<name>`、文件真实存在，**且必须是自己上传的**：
  伪造地址 400，引用别人上传的图同样 400（否则知道 URL 就能把别人的图挂到自己名下，
  那条记录一删还会把别人的文件回收掉）；配额索引之前的历史文件没有归属，保持可用；
- 图片先经 `POST /api/uploads/image`（base64）上传，**服务端剥离 EXIF/XMP**，
  手机照片里的 GPS 与机型不会跟着公开；
- 上传有每用户配额（默认 20MB / 100 张，可用 `UPLOAD_USER_QUOTA_BYTES`、
  `UPLOAD_USER_MAX_FILES` 调整），超限 413，且不会产生文件；
- **可见性分两档**：`images` 公开（接单人要靠它判断能不能接）；`proofs` 只给发单方、
  接单人和管理员，其他人（含匿名）拿到的是空数组 + `proofCount`，页面显示「仅双方可见」。
  凭证里常有门口、门牌、室内照片，不该出现在公开订单页上；
- 订单取消或违约后不再接受新凭证；
- **凭证可删**：`DELETE /api/orders/:id/proofs { url }`，只有该单接单人、只在
  `CLAIMED` / `IN_PROGRESS` 期间可删；完成/取消后凭证是举证材料，返回 409；
- **删图即回收**：删单、删帖、删凭证、编辑时换图，都会在事务落盘后删除不再被任何数据引用的
  文件并释放配额；未提交表单留下的孤图由 GC 兜底（默认 24 小时宽限，每 12 小时一次）。

> 回收顺序是「先改引用、后删文件」：反过来的话，新图还没落库就会被当成孤儿删掉。
> 回收前会重新扫一遍全站引用，任一数据文件读不出来就整体放弃，宁可留着也不误删。

## 4. 测试

- `tests/site/forum.test.mjs`：公开读、登录发帖、标题/正文长度校验、页面路由、T-001 接口不回归。
- `tests/site/forum-interactions.test.mjs`：回复立即可见、回复长度校验、点赞两次取消且不重复。
- `tests/site/forum-delete.test.mjs`：作者软删除后列表/详情不可见、非作者 403、重复删除 404。
- `tests/site/orders-forum-separation.test.mjs`：建单/改单/删单不改论坛数据，论坛发帖也不影响订单。
- `tests/site/orders-images.test.mjs`：订单附图与服务凭证的权限、数量上限、状态边界与可见性。
- `tests/site/uploads-ownership.test.mjs`：附图归属（不能引用别人的图）、历史无归属文件仍可用。
- `tests/site/orders-proof-reclaim.test.mjs`：凭证通知、删除权限、完成后的锁定与文件回收。
- `tests/site/order-edit-images.test.mjs`：编辑订单换图/清空/上限，旧图立即回收。
- `tests/site/uploads-reclaim.test.mjs`：删帖删单回收、GC 宽限期与账本清理。
- `tests/auth/email-flow.test.mjs`：注册验证邮件、令牌一次性、找回密码与安全通知。
- `tests/site/forum-pin.test.mjs`：后台置顶入口、类型校验与列表排序。
- `tests/site/uploads-metadata.test.mjs`：EXIF/PNG 文本块剥离、配额上限。
- `tests/site/profile-privacy.test.mjs`：公开资料不下发 `role`。
- `scripts/site-check.mjs`：全站巡检（临时目录 + 随机端口，21 项端到端断言，不碰仓库 data/）。

测试统一用临时 `AUTH_DATA_FILE` + `FORUM_DATA_FILE`，不写仓库 `data/`。
