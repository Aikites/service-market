# 第一批 7 项 · 可执行开发计划

> 依据：`docs/audit/2026-12-06/module-comparison-v18.md` 第五节「第一批」与 `recheck-v18.md` 的 V18-2/3/4/5。
> 目标：把「规则可套利」的剩余漏洞清零，并补上通知与分页这两处使用体验硬伤。
> 约束：不引入第三方服务、不依赖域名/支付、不改变既有接口语义（只做加法）。

---

## 〇、三个需要先拍板的口径

计划里已按推荐值写死，改的话只改 `rules.mjs` 一处常量。

| # | 决策 | 推荐值 | 理由 |
|---|---|---|---|
| D1 | 接单上限按信用浮动吗 | 浮动：正常 3 单在途 / 10 单每日；高信用 4 / 15 | §0.1 要求「高信用放宽」；幅度小于发单侧（5→7），因为接单是履约承诺 |
| D2 | 发单方取消要不要并进 §4 的 `BUYER_BREACH` 计数 | **不并**，单独 `BUYER_CANCEL`，阶梯 3 次→2h、5 次→24h | 取消是「未造成损害」，违约是「已造成损害」；混计会让轻行为触发 24h 重罚。与 §3 的阶梯对称 |
| D3 | 通知是否包含私信 | **不包含**，私信已有未读数与 5 秒轮询 | 否则每发一条私信就多一条通知，双份未读会打架 |

---

## 一、交付总览

| 编号 | 项 | 主要落点 | 改动量 | 依赖 | 验收口径 |
|---|---|---|---|---|---|
| B1-1 | 同时接单上限 ≤3、每日 ≤10 | `risk/rules` `risk/service` `orders/service#claimOrder` | S | — | 第 4 单 429 且 `field=activeClaims`；释放后恢复 |
| B1-2 | 超时自动释放记账 `PROVIDER_NO_START` | `orders/service#sweepExpiredOrders` `risk/service` | M | B1-1（共用在途统计） | 自动释放 2 次 → 限接单 2h；同一单只记一次 |
| B1-3 | 发单方取消计数 `BUYER_CANCEL` | `orders/service#cancelOrder` `risk/service` | S | — | CLAIMED/IN_PROGRESS 取消留痕；当日 3 次限发 2h |
| B1-4 | 申诉上限 + 频控 | `risk/service#appealPenalty` `risk/routes` | S | — | 同一处罚最多 2 次；第 3 次 409；1 分钟 3 次 429 |
| B1-5 | 通知中心（4 类事件） | 新 `src/notify/*`、4 处钩子、`/assets/notify.js` | L | B1-1/2/3/4（钩子位置） | 接单/回复/评价/处罚各产生 1 条；未读红点可清零 |
| B1-6 | 三处列表分页 | `orders/service#listMyOrders` `admin/routes` | M | — | `limit=2` 返回 2 条且 `hasMore=true`；`offset` 可翻页 |
| B1-7 | 删单卡片脱敏 | `messages/service#orderCardFor` `messages.html` | S | — | 删单后卡片标题为「订单已删除」且金额不展示 |

---

## 二、实施顺序与提交切分

共 6 个提交，前 4 个可独立上线，后 2 个依赖前者的钩子位置。

```
commit 1  B1-1 + B1-3    接单上限、发单方取消计数     （risk 规则层一次改完）
commit 2  B1-2           自动释放记账                 （依赖 commit 1 的统计函数）
commit 3  B1-4           申诉上限与频控
commit 4  B1-7           删单卡片脱敏（含前端）
commit 5  B1-6           三处列表分页（含前端）
commit 6  B1-5           通知中心（新模块 + 4 处钩子 + 前端）
```

每个 commit 独立可跑全量测试；commit 6 是唯一新增模块的，放最后避免中间态半成品。

---

## 三、逐项设计

### B1-1 接单上限

**规则**（`src/risk/rules.mjs`，紧跟 `RELEASE_LIMITS` 之后）

```js
export const CLAIM_LIMITS = {
  activeClaims: positiveInt(process.env.RISK_ACTIVE_CLAIM_LIMIT, 3),
  perDay: positiveInt(process.env.RISK_CLAIM_DAY_LIMIT, 10),
  highBonusActive: positiveInt(process.env.RISK_HIGH_BONUS_CLAIMS, 1),
  highBonusDay: positiveInt(process.env.RISK_HIGH_BONUS_CLAIM_DAY, 5),
};
```

**服务**（`src/risk/service.mjs`）

```js
// 在途 = providerId 是我且状态为 CLAIMED / IN_PROGRESS；当日 = claimedAt 落在今天的接单（含已释放）
export function claimQuota(userId, { orders = readOrderStore().orders, now = Date.now() } = {})
export function assertCanClaimQuota(userId, { orders, now } = {})   // 超限抛 429
```

- `assertCanClaim` 扩参为 `{ buyerId, providerId, orders, now }`，在「限制期 / 拉黑」之前先调
  `assertCanClaimQuota(providerId, { orders, now })`，顺序固定为：额度 → 限制 → 拉黑
  （额度是最常见拒绝，先判省一次 blocks 文件读取）。
- 调用点：`claimOrder` 的 `mutateStore` 内传 `{ orders: store.orders }`，与写锁同一份数据（并发绕不过）。
- 错误：`quotaError('同时在途订单最多 3 单，请先完成或放弃', until, { field: 'activeClaims', ...used })`；
  `until` 取最早一单的 `claimedAt + ORDER_CLAIM_TTL_HOURS`，算不出就 `now + 60s`。
- 每日超限：`until` 取次日 00:00，`field: 'perDay'`。

**边界**

- 「在途」不含 OPEN（还没接）；不含 COMPLETED/CANCELLED/BREACH。
- 每日计数用 `claimedAt`，不是 `createdAt`——同一单被 A 释放、B 接走，各算各的一次。
- 被拉黑/受限用户先命中额度还是先命中 403？按上面的顺序，额度优先。这一点在测试里固定下来。

**测试** `tests/site/claim-limit.test.mjs`（新）

1. 建 5 张 OPEN 单（用 `RISK_CREATE_30M_LIMIT=50` 放开建单），同一人接第 1–3 张 200，第 4 张 429 且 `detail.field=activeClaims`。
2. 释放一张后第 4 张 200（额度按当前在途实时算）。
3. `RISK_CLAIM_DAY_LIMIT=3`：接 3 张（含释放过的）后第 4 张 429，`field=perDay`。
4. `RISK_ACTIVE_CLAIM_LIMIT=99` + 造 10 条有效评价 → 高信用额度为 4（用 `/api/risk/quota` 断言 `limits.activeClaims=4`）。

---

### B1-2 自动释放记账

**问题**：`sweepExpiredOrders` 把 24h 未开始的 CLAIMED 单放回 OPEN，只改字段，不记任何处罚。

**改动**

1. `sweepExpiredOrders` 在 `mutateStore` 里收集 `noStart = [{ orderId, userId }]`，
   同时给订单打 `autoReleasedAt`、`noStartRecorded=true`（幂等标记）。
2. `mutateStore` 返回后（**不能在里面记账**，否则 orders 写队列与 risk 写队列互相等待），
   循环 `recordProviderNoStart({ userId, orderId })`，异常只 `console.error`，不影响释放结果。
3. 返回值加 `noStart: n`，`/api/health` 与后台总览不受影响。

**规则**（`rules.mjs`）

```js
export const NO_START_LIMITS = {
  shortAt: { NORMAL: 2, LOW: 2, HIGH: 3 },
  longAt:  { NORMAL: 4, LOW: 4, HIGH: 6 },
  shortMs: positiveInt(process.env.RISK_NO_START_SHORT_MINUTES, 120) * MINUTE,
  longMs:  positiveInt(process.env.RISK_NO_START_LONG_MINUTES, 1440) * MINUTE,
};
```

**服务**：`recordProviderNoStart` 就是 `recordProviderRelease` 的孪生体，差别只有

- `type: PENALTY_TYPE.PROVIDER_NO_START`，`scope: SCOPE.CLAIM`；
- 文案「接单后 X 小时未开始，系统自动释放」；
- 不参与 §3 的「主动放弃」计数（两个 type 分开数，避免「忘了点开始」和「恶意占坑」混计）。

**幂等**：即使 sweep 被并发触发两次，订单已转 OPEN 不会再命中 `expiredClaim`；
`noStartRecorded` 是第二道保险。

**测试** `tests/site/claim-no-start.test.mjs`（新）

1. 接单后直接把 `orders.json` 里的 `claimedAt` 改写为 25 小时前，`GET /api/orders`（触发 sweep）→ 订单回 OPEN、`autoReleased=true`。
2. 接单人 `/api/risk/me` 的 `notices` 里有 `PROVIDER_NO_START`。
3. 同一天再来一次 → 第 2 次后 `restrictions.claimUntil` 有值（2h）。
4. 重复触发 sweep（连打两次列表）→ 处罚条数仍为 2，不重复记。

---

### B1-3 发单方取消计数

**问题**：`cancelOrder` 只在 <10 分钟撤单时预警；`buyerCancelledInProgress` 无人读取。

**改动**（`orders/service.mjs#cancelOrder`，`recordCancelForRevokeWatch` 之后）

```js
if (['CLAIMED', 'IN_PROGRESS'].includes(previousStatus)) {
  try { await recordBuyerCancel({ userId, orderId: id, inProgress: wasInProgress }); }
  catch (e) { console.error('[orders] 取消记账失败:', e.message); }
}
```

需要把 `wasInProgress` 扩展为 `previousStatus`（mutateStore 里已经读了原状态，顺手返回即可）。

**规则**：`BUYER_CANCEL_LIMITS = { shortAt: 3, longAt: 5, high: 5/7, shortMs: 120min, longMs: 24h }`，
`scope: SCOPE.CREATE`，与 §4 的 `BUYER_BREACH`（3 次→24h）分开计数。

**不记的情形**：OPEN 状态取消（没接单人，无损失）；系统自动关闭；协商一致由后台撤销。

**测试** `tests/site/buyer-cancel.test.mjs`（新）

1. 发单 → 接单 → 取消：`/api/risk/me` 出现 `BUYER_CANCEL` 记录，文案含「已接单后取消」。
2. 当日第 3 次 → 新建订单 403，`retryAfter` 约 2h。
3. 只取消 OPEN 单 3 次 → 无任何处罚记录（不误伤）。
4. 管理员用 `/api/admin/risk/penalties/:id/revoke` 撤销后，第 3 次取消重新可发单。

---

### B1-4 申诉上限与频控

**问题**：`REJECTED` 后 `canAppeal` 又变 true，可无限重提（实测 4 轮全通）。

**改动**

1. `penalty.appealCount`（懒初始化，缺省 0），`appealPenalty` 每次 `+1`。
2. 门槛：`appealCount >= 2` 且当前 `status === REJECTED` → `409 '申诉次数已用完（2 次）'`。
3. `publicPenalty` 的 `canAppeal` 增加 `penalty.appealCount < 2`；返回里加 `appealCount`。
4. 频控：复用 `messages/ratelimit.mjs#createRateLimiter`，新建 `risk/ratelimit.mjs`：
   `burstWindowMs: 60_000, burstLimit: 3, sustainedWindowMs: 3_600_000, sustainedLimit: 10`，
   按 `userId` 计数，超限抛 429 + `retry-after`。

**测试**（并入 `tests/site/risk-control.test.mjs`，+2 项）

1. 提交 → 驳回 → 再提交 → 再驳回 → 第 3 次 409；`/api/risk/me` 里 `canAppeal=false`。
2. 同一分钟连提 4 次（不同处罚）→ 第 4 次 429。

---

### B1-5 通知中心（最小版）

**数据**：`data/notifications.json`，`NOTIFICATIONS_DATA_FILE` 可覆盖。

```json
{ "version": 1, "items": [
  { "id": "ntf_x", "userId": "usr_a", "type": "ORDER_CLAIMED",
    "title": "订单已被接单", "body": "「搬家帮手」被 李师傅 接单",
    "link": "/orders/ord_x", "createdAt": "...", "readAt": null,
    "mergeKey": "ord_x", "count": 1, "meta": { "orderId": "ord_x" } } ] }
```

**模块**：`src/notify/store.mjs`（照抄 `risk/store.mjs` 的 tmp+rename+队列+0600 模式）、
`service.mjs`、`routes.mjs`。

```js
export async function notify({ userId, type, title, body, link = null, mergeKey = null, meta = {} })
export async function listNotifications({ userId, limit = 20, before = null })
export async function markRead({ userId, ids = null, all = false })
export async function unreadCount(userId)
```

- 每用户上限 **200** 条，插入时裁掉最旧的；`mergeKey` 命中「同用户 + 同 key + 未读」时
  只更新 `count++`、`createdAt`、`body`，不新增行（防「10 分钟刷 50 条回复」把列表顶爆）。
- 写失败不影响主流程：4 个钩子全部 `try/catch` + `console.error`，与 `flagSuspectOrder` 一致。

**4 类事件与钩子**

| 类型 | 触发点 | 收件人 | mergeKey |
|---|---|---|---|
| `ORDER_CLAIMED` | `claimOrder` 成功后 | 发单方 | `orderId` |
| `FORUM_REPLY` | `createReply` 成功后（回复者 ≠ 楼主） | 楼主 | `threadId` |
| `REVIEW_RECEIVED` | `submitReview` 成功后（评价者 ≠ 被评人） | 被评人 | `orderId` |
| `RISK_NOTICE` | `recordPenalty`（仅 `until` 非空）+ `resolveAppeal` | 受罚人 | `penaltyId` |

> `RISK_NOTICE` 挂在 `recordPenalty` 里要小心递归：风控写 risk 库 → 再写 notifications 库，
> 两个队列独立，不会死锁；但 `recordPenalty` 已被 `mutateStore` 包裹，通知必须放在**外层**
> （`.then()` 之后），不能在 mutator 内 await。

**接口**

```
GET  /api/notifications?limit=20&before=<ISO>   → { ok, items, unread, hasMore }
POST /api/notifications/read  { ids?: string[], all?: boolean } → { ok, unread }
```

- 两个接口都要登录；POST 要 `assertSameOrigin`。
- `limit` 夹在 1–50，`before` 用 `createdAt` 倒序游标，不用 offset（避免新消息插入导致重复）。

**前端**

- 新增 `assets/notify.js`（约 90 行，无框架）：拉取未读 → 在 `[data-notify-bell]` 上打红点 →
  点击展开最近 10 条 → 点击条目 `location.href = link` 并 `POST read`；60 秒轮询 +
  `visibilitychange` 立即刷新；退出登录（401）时静默停轮询。
- `server.js` 增加一条**白名单**静态路由（不开放目录）：

```js
const ASSETS = { 'notify.js': 'assets/notify.js' };
if (pathname.startsWith('/assets/')) { /* 只查 ASSETS[name]，否则 404 */ }
```

- 5 个页面加 `<span data-notify-bell></span>` + `<script src="/assets/notify.js" defer>`：
  `forum.html`、`index.html`、`my-orders.html`、`messages.html`、`forum-thread.html`。
  其余页面（登录/注册/后台）不加。

**注册新数据文件（漏一个就会 503 或备份缺文件）**

| 位置 | 改动 |
|---|---|
| `src/health.mjs` | `READERS` 加 `['notifications', readNotificationsStore]` |
| `scripts/backup.mjs` | `SOURCES` 加 `['notifications.json', notificationsFilePath()]` |
| `scripts/seed.mjs` | `--data-dir` 映射表加 `NOTIFICATIONS_DATA_FILE`（种子可不写通知） |
| `tests/site/helpers.mjs` | `env` 加 `NOTIFICATIONS_DATA_FILE: join(dir, 'notifications.json')` |
| `.env.example` | 加 `NOTIFICATIONS_DATA_FILE` 与 `NOTIFY_POLL_SECONDS=60` |

**测试** `tests/site/notifications.test.mjs`（新，5 项）

1. A 发单、B 接单 → A 的 `unread=1`，`items[0].type=ORDER_CLAIMED`。
2. 读一条 → `unread=0`；再 `all=true` → 幂等。
3. B 回复 A 的帖子 3 次 → A 只有 1 条 `FORUM_REPLY` 且 `count=3`（合并生效）。
4. A 给 B 评价 → B 收到 `REVIEW_RECEIVED`。
5. 未登录 → 401；跨用户 `ids` 伪造 → 只影响自己的记录（`markRead` 按 userId 过滤）。

---

### B1-6 三处列表分页

**改动**

1. `orders/service.mjs#listMyOrders`：

```js
export async function listMyOrders({ userId, role = 'buyer', limit = 20, offset = 0 } = {})
// → { orders, total, hasMore }
```

   调用方 `orders/routes.mjs#handleList` 的 `scope` 分支读 `limit/offset`（夹 1–50），
   响应保持 `{ ok, scope, orders }` 并新增 `total/hasMore`（旧前端不受影响）。

2. `orders/service.mjs#listOrders` 加 `limit/offset`（`null` 表示不分页，后台总览仍可全量统计），
   `admin/routes.mjs#handleOrders` 透传 `limit=50&offset=0`，返回 `{ total, orders, hasMore }`。
3. `risk/service.mjs#listFlags` 加 `limit=100 / offset`；`admin/routes.mjs#handleRiskFlags` 透传，
   `total` 改为「过滤后的总数」而不是当前页长度（现在的 `total` 其实是页长）。

**前端**

- `my-orders.html`：`load()` 改为带 `offset`，底部加「加载更多」按钮；切换 tab 重置 offset。
- `admin.html`：订单表与标记表各加「加载更多」，沿用现有 `tbody` 追加渲染。
- 三处都判断 `hasMore === false` 时隐藏按钮，避免空点击。

**测试** `tests/site/orders-paging.test.mjs`（新）+ 后台断言

1. `RISK_CREATE_30M_LIMIT=50` 建 5 单 → `scope=mine&limit=2` 返回 2 条、`total=5`、`hasMore=true`；
   `offset=4` 返回 1 条、`hasMore=false`。
2. 后台 `/api/admin/orders?status=OPEN&limit=2` 返回 2 条且 `total=5`。
3. `/api/admin/risk/flags?limit=1` 时 `total` 仍为全部待处理数。

---

### B1-7 删单卡片脱敏

**改动**（`messages/service.mjs#orderCardFor`）

```js
if (!order || order.status === 'DELETED') {
  return {
    id: message.orderId,
    title: order ? '订单已删除' : (message.orderTitle || '订单已归档'),
    priceCents: null,
    status: order ? 'DELETED' : (message.orderStatus || null),
    archived: true,
  };
}
```

- 发单前校验仍拦 `DELETED`（现有 404 不变）。
- 前端 `messages.html` 第 309 行的卡片渲染：`money(order.priceCents)` 为 `null` 时只显示状态，
  不显示 `¥0.00`；顺手把 `strong` 文案从「订单 · 标题」改成「订单 · 订单已删除」。

**测试**（并入 `tests/site/messages-order.test.mjs`，+1 项）

1. 发卡片 → 发单方删单 → 对方 `GET /api/messages/thread` 拿到的 `order.title='订单已删除'`、`priceCents=null`、`archived=true`。
2. 卡片消息本身仍可读、正文不变（留档语义不破）。

---

## 四、配置与兼容清单

| 文件 | 改动 |
|---|---|
| `src/risk/rules.mjs` | `CLAIM_LIMITS` / `NO_START_LIMITS` / `BUYER_CANCEL_LIMITS` + 4 个 `PENALTY_TYPE` 成员 |
| `src/risk/service.mjs` | `claimQuota/assertCanClaimQuota/recordProviderNoStart/recordBuyerCancel`；`appealCount` |
| `src/orders/service.mjs` | `claimOrder`、`cancelOrder`、`sweepExpiredOrders`、`listMyOrders`、`listOrders` |
| `src/messages/service.mjs` | `orderCardFor` |
| `src/notify/*` | 新模块三件套 |
| `src/health.mjs` / `scripts/backup.mjs` / `scripts/seed.mjs` / `tests/site/helpers.mjs` | 注册 `notifications.json` |
| `server.js` | `/assets/notify.js` 白名单路由；`/api/notifications` 挂载 |
| `.env.example` | `RISK_ACTIVE_CLAIM_LIMIT=3`、`RISK_CLAIM_DAY_LIMIT=10`、`RISK_NO_START_SHORT_MINUTES=120`、`RISK_NO_START_LONG_MINUTES=1440`、`NOTIFICATIONS_DATA_FILE`、`NOTIFY_POLL_SECONDS=60` |
| 前端 | `messages.html`、`my-orders.html`、`admin.html`、5 页铃铛、`assets/notify.js` |

**兼容性**：所有接口只加字段不加必填；`risk.json` 无需迁移（新类型是字符串，`appealCount` 缺省 0）；
`notifications.json` 不存在时按空库处理（与现有 store 一致）。

---

## 五、测试与验收

**新增测试文件 5 个 / 预计 +19 项**：
`claim-limit`(4)、`claim-no-start`(4)、`buyer-cancel`(4)、`notifications`(5)、`orders-paging`(3)，
外加 `risk-control` +2、`messages-order` +1。

**每项完成后的验收命令**

```bash
cd "E:/网站/交易网站"
npx vitest run tests/site/claim-limit.test.mjs          # B1-1
npx vitest run tests/site/claim-no-start.test.mjs       # B1-2
npx vitest run tests/site/buyer-cancel.test.mjs         # B1-3
npx vitest run tests/site/risk-control.test.mjs         # B1-4
npx vitest run tests/site/messages-order.test.mjs       # B1-7
npx vitest run tests/site/orders-paging.test.mjs        # B1-6
npx vitest run tests/site/notifications.test.mjs        # B1-5
npx vitest run                                          # 全量回归（应 ≥160 项）
```

**全量 DoD**

- [ ] 35+5 个测试文件全绿，无 skip；
- [ ] `data/` 未被测试污染（`risk.json` 可选存在、`notifications.json` 不出现）；
- [ ] `node scripts/verify.mjs` 与 `npx vitest run` 均通过；
- [ ] 3000 实例手动走一遍：A 发单 → B 接单 → A 收到铃铛 → B 放弃 3 次被限 → 申诉 2 次用尽 → A 取消被接单的单并看到提示；
- [ ] 文档：`risk-control.md` 补 §3.6 / §4.7 / §7 落点表，`recheck-v18.md` 六项标记为已闭环。

---

## 六、风险与回滚

| 风险 | 触发条件 | 缓解 |
|---|---|---|
| sweep 记罚拖慢列表接口 | 大量过期单同时到期 | 只在 `changed>0` 时记账；记账异步化（不 await 到响应前） |
| 接单上限误伤正常接单人 | 上限设得太紧 | 首版 3/10 偏宽松；`RISK_ACTIVE_CLAIM_LIMIT` 可热配（重启生效） |
| 通知文件写放大 | 用户多、事件密 | 每用户 200 条上限 + mergeKey 合并；单实例前提下可接受，分片列入下一批 |
| 铃铛 60 秒轮询放大请求 | 多页同时开 | `visibilitychange` 暂停不可见标签；401 停止轮询 |
| 分页破坏旧前端 | 前端未一起改 | 响应保留 `orders` 全量字段名，新增 `total/hasMore`；旧代码读到多字段不报错 |

**回滚**：每项都是独立提交，`git revert <commit>` 即可；`notifications.json` 是新增文件，回滚后留在磁盘不影响启动。

---

## 七、明确不在本批

实名认证、支付托管、保证金、争议仲裁、距离匹配、邮箱验证、图片上传、个人主页、关注流、敏感词机审、代理 IP 修正（V18-6，与域名/隧道同批）。

---

## 八、执行进度（滚动更新）

| 提交 | 内容 | 状态 | 测试 |
|---|---|---|---|
| 1 | B1-1 接单上限 + B1-3 发单方取消计数（含 V18-1 口径修正） | ✅ 完成 | `claim-limit` 3 项、`buyer-cancel` 4 项 |
| 2 | B1-2 自动释放记账 | ✅ 完成 | `claim-no-start` 4 项 |
| 3 | B1-4 申诉上限与频控 | ✅ 完成 | `risk-control` +2（共 7 项） |
| 4 | B1-7 删单卡片脱敏 | ✅ 完成 | `messages-order` +1（共 3 项） |
| 5 | B1-6 三处列表分页 | ✅ 完成 | `orders-paging` 3 项 |
| 6 | B1-5 通知中心 | ✅ 完成 | `notifications` 5 项 |

**提交 1 的实现差异（相对计划）**

1. 「当日接单次数」需要历史流水，但订单放弃后 `claimedAt` 会被清空，因此把抢单记录落在订单上：`order.claims = [{ providerId, at }]`，保留最近 30 条；老订单没有数组时退回 `providerId + claimedAt` 估算。放弃/释放/系统释放都不删记录，「同一单被 A 放、B 接」才能各算一次。
2. 接单额度合并进 `GET /api/risk/quota` 的 `limits.activeClaims / claimsPerDay` 与 `used.activeClaims / claimsToday`，避免再开一个接口。
3. `buyer-cancel.test.mjs` 把 `RISK_REVOKE_THRESHOLD` 调到 99：连取消 3 单也会命中 §1.4 秒撤限发（15 分钟），会掩盖 §4.7 的 2 小时，测试里需要把两条规则隔离开。
4. V18-1 一并修掉：`recordProviderRelease` 的当日计数改为只数 `ACTIVE`，`PENDING`（待复核）不再把第 3 次主动放弃顶到 2 小时档。

**提交 2 的实现差异（相对计划）**

1. 幂等标记从布尔 `noStartRecorded` 改为 `noStartRecordedAt`（记住是哪一次抢单记过账）。布尔标记会把「同一张单被 A 挂超时、再被 B 挂超时」里的 B 漏掉；风控侧去重键同步改为「订单 + 用户 + 抢单时间（`detail.claimedAt`）」。
2. 记账串行 await（不并发 fire-and-forget）：单实例文件存储下，并发记多条会各自整文件重写，反而更慢；`changed=0` 时完全不进记账分支。
3. `CLAIM_TIMEOUT_MS` 改用允许小数的解析，测试里 `ORDER_CLAIM_TTL_HOURS=0.0001` 时 `retryAfter` 才与实际释放时间一致（否则提示 24 小时、实际 0.36 秒）。

**提交 3 的实现差异（相对计划）**

1. 字段名按计划保留 `appealCount`；额外在 `publicPenalty` 回 `appealLeft`，前端按钮显示「申诉（剩 N 次）」，用尽后按钮消失、文案改为「申诉次数已用完（2 次），如确有新证据请联系客服」。
2. 频控模块独立成 `src/risk/ratelimit.mjs`，复用私信那套 `createRateLimiter`，但用独立 Map，不与发帖/私信互挤。
3. 频控记账点放在**读盘之前**（服务层，不是路由层）：`提交 → 被驳回 → 再提交` 这类重复动作也计入窗口，否则脚本可以用无效提交绕过频控；理由不足 4 字的请求先被 400 拦下，不消耗配额。
4. 次数用尽返回 409（状态冲突，不是限流），这样前端能区分「等一分钟再试」与「已经不能再提」，也避免与窗口频控的 429 混淆。
5. 管理员 `revokePenalty` 不受 2 次限制，留一条人工兜底通道。

**提交 4 的实现差异（相对计划）**

1. 删单后卡片不仅脱敏，还取消跳转：`archived` 的卡片渲染成 `<div>` 而不是 `<a>`，避免点进去撞 404。
2. 查不到订单（测试目录清空 / 老数据）也走同一分支，标题「订单已归档」，金额一律 `null`——不再回退消息里保存的 `orderTitle/orderPriceCents`。
3. 测试加了一条「JSON.stringify(卡片) 不含手机号」的断言，防止以后有人把快照字段又塞回响应。

**提交 5 的实现差异（相对计划）**

1. 分页在路由层切片，`listMyOrders/listOrders/listFlags` 的服务签名不动：后台总览、选单器、统计仍拿全量数组，避免为了分页改一堆调用方（服务层返回值类型保持稳定）。
2. `total` 统一为「过滤后的全量」；后台订单默认 `limit=50`、标记默认 `limit=100`，上限分别 200 / 500。
3. 前端「加载更多」用 offset 追加，不用页码：我的订单 / 后台订单 / 后台标记三处都只在 `hasMore===true` 时显示按钮。

**提交 6 的实现差异（相对计划）**

1. 通知 store 去掉 `ensureStore()`（空库读取即空，首次写才落盘），避免只读页面把 `notifications.json` 提前创建出来。
2. 合并键按「用户 + type + mergeKey + 未读」四元组匹配，已读的旧通知不会吞掉新事件；合并时同时刷新 `title/body/createdAt`，列表里显示的是最新一条的内容与「×N」。
3. `notify()` 在 4 个钩子里都是 `await` + try/catch：通知写失败只 `console.error`，主流程（接单/回复/评价/处罚）已落盘，不能因为通知失败回滚。
4. `recordPenalty` 从 `return mutateStore(...)` 改成 `const task = ...` 再 `.then(...)`：通知必须在风控写锁**之外**写（notify 有自己的写队列），否则两个队列互相等待。
5. 铃铛只挂在 5 个页面（发单广场/论坛/帖子/我的发单/私信），登录页与后台不加；401 时静默停轮询，避免未登录页面每 60 秒打一次接口。
6. `/assets/` 是白名单映射（当前只有 `notify.js`），不开放目录；`link` 字段在前端再做一次「站内相对路径」校验。

**人工全流程验收（2026-12-06 22:00，临时数据目录 + 临时管理员）**

`scripts/tmp-e2e-batch1.mjs`（跑完即删）在 `sm-forum-*` 临时目录起真实实例，23 项断言全过：

| 环节 | 结果 |
|---|---|
| A/B 注册 + 管理员引导登录 | 201 / 201，role=ADMIN |
| A 连发 6 单 | 全部 OPEN |
| B 接单 → A 收到通知 | 200，`types=ORDER_CLAIMED`，unread=1 |
| A 取消已接单 ×3 | 3 条 `BUYER_CANCEL`，限发单 **2.00 小时** |
| A 受限期发单 | 403 |
| B 接单后放弃 ×3 | 3×(200/200)，限抢单 2 小时 |
| B 受限期抢单 | 403 |
| 处罚通知 | `appealLeft=2` |
| 申诉→驳回 ×2 后 | `appealLeft=1 → 0` |
| 第 3 次申诉 | 409「申诉次数已用完（2 次）」 |
| 后台总览 / 订单分页 / 处罚列表 | 200；`total=3 page=2 hasMore=true` |

一个观测：A 的三次「建单后马上取消」会**同时**命中 §1.4 秒建秒撤（15 分钟）与 §4.7 已接单后取消（2 小时），两者取更长的 2 小时。为单独验证 §4.7，脚本把 `RISK_REVOKE_THRESHOLD` 调到 99；线上默认两者都生效，符合 §0.5「多规则命中取最严」。
