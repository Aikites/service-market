# 全站检查报告（2026-12-05 22:35）

范围：全部后端模块（auth / orders / forum / messages / reviews / reports / admin / health / 静态服务 / legacy 接口）+ 10 个页面 + 部署相关配置。
方法：源码走查（5,713 行）+ 隔离实例实测（3200/3201，独立数据目录，用后删除，正式 `data/` 零改动）+ 全量测试（23 文件 / 109 项通过）+ 2 万条订单压力测试。

## 一、总体结论

- **安全层（越权、注入、XSS、CSRF、会话、路径穿越、请求体、限流）没有可用的漏洞**，实测全部按预期拒绝。
- **真正拖后腿的是性能**：数据文件每次请求全量解析，2 万条订单时单人访问已 246ms、20 并发直接 4.1 秒。这是当前最该修的一项。
- 功能层仍是上一轮报过的两项（退出原因不展示、举报可无限刷）加上治理残留。

## 二、实测通过（不用改）

| 项目 | 结果 |
|---|---|
| 页面路由 | `/` `/hall` `/login` `/register` `/forum` `/forum/new` `/forum/board/*` `/forum/thread/*` `/orders/new` `/favicon.ico` `/robots.txt` 全 200；`/my-orders` `/messages` `/admin.html` 匿名 302；`/orders` 302→`/hall` |
| 404 / 405 | 未知页面 404 HTML、未知接口 404 JSON、`PUT /api/orders` 405 |
| 路径穿越 | `../data/auth.json`、`%2e%2e/`、`..%2f..%2fserver.js`、`%00` 全部 404 |
| 安全头 | CSP、X-Frame-Options、nosniff、Referrer-Policy 齐全；gzip 生效（9.1KB） |
| 请求体 | 非 JSON 415、20KB 413、数组 400、坏 JSON 400、空 400 |
| CSRF | 异源 Origin 403、无 Origin + `Sec-Fetch-Site: cross-site` 403 |
| 注册/登录 | 弱口令 400、1 字昵称 400、大小写重复注册 409、大小写登录 200 |
| Cookie | `HttpOnly; SameSite=Lax; Max-Age=604800`（HTTP 下无 Secure） |
| 会话 | 二次登录旧 token 立即 401（轮换生效）、登出后 401、伪造/空 token 401 |
| 订单入参 | 标题/描述/地点长度、负价、小数价、字符串价、过去时间、非法分类全部 400 |
| 订单列表 | `limit=999`→50、`offset=-5`→0、`limit=0`→1、`sort/status` 非法 400、q 命中正确、facets 正确 |
| 并发抢单 | 两个用户同时抢同一单：200 / 409 |
| 状态机 | 发单方 start 403、接单人 complete 403、重复 complete 409 |
| 评价 | 未完成 409、非参与方 403、0 分 400、重复 409；批量信用 200 个上限生效 |
| 论坛 | 非法板块 400、匿名发帖 401、他人删帖 403、自赞 400、匿名点赞 401、pageSize 封顶 20 |
| 私信 | 自聊 400、不存在 404、空/1001 字 400、第 6 条 429、拉黑后对方 403、举报 201 |
| 管理接口 | 5 个接口 ADMIN 200、普通用户 403、匿名 401；改自己角色 400、封自己 400、非法角色 400 |
| legacy 接口 | 匿名 401、普通用户 403、管理员 200（本地有 chain 数据） |
| 数据损坏降级 | `/api/health` 503、`/api/orders` 500 通用文案（不泄露路径）、页面仍 200；修好文件后自愈 |
| XSS | 订单/论坛/私信/评价/后台全部 `textContent` 或 `escapeHtml`，走查无漏点 |

## 三、问题清单

### P1-1 性能：每请求全量解析 JSON（✅ 已修复 2026-12-05 22:45）

**实测（20,000 条订单，orders.json 8.09MB）：**

| 接口 | 平均耗时 |
|---|---|
| `GET /api/orders?limit=20` | **246 ms** |
| `GET /api/orders?limit=20&category=OTHER` | 170 ms |
| `GET /api/health` | **150 ms** |
| `GET /api/forum/threads` | 5 ms |
| 20 个并发 `/api/orders` 总耗时 | **4.15 s** |

原因：
1. `readStore()` 每次请求都 `JSON.parse` 整个文件（订单列表还因为 `sweepExpiredOrders()` + `scopeOrders()` 各读一次，**同一请求解析两遍**）；
2. 没有内存缓存 / mtime 失效机制（静态 HTML 有 `fileCache`，JSON 没有）；
3. 没有全局请求限流，单线程被 20 个并发查询直接堵死，登录、健康检查一起排队；
4. `/api/health` 每次读并解析 6 个文件，watchdog 每分钟一次，数据大时监控本身成了负载。

按当前数据量（个位数订单）无感，但校园站一年上万单就会明显卡；这是"活着还是瘫"的问题。

**修复（v15）：** 新增 `src/storage/read-cache.mjs`，6 个 store 统一改为「只读走缓存、写路径不走缓存、落盘后 `forget(file)`」。
缓存键是文件的 `ino + mtimeMs + size`，一个 `statSync` 替代整段 `JSON.parse`；外部替换/改写文件也会自动失效。
写路径特意不经过缓存：mutator 会就地修改对象，放进缓存会污染并发读。

**修复后同一数据集（20,000 单 / 8.09MB）实测：**

| 接口 | 修复前 | 修复后 |
|---|---|---|
| `GET /api/orders?limit=20` | 246 ms | **17 ms** |
| `GET /api/orders?limit=20&q=历史` | 170 ms | **2 ms** |
| `GET /api/health` | 150 ms | **3 ms** |
| `GET /api/forum/threads` | 5 ms | **4 ms** |
| 20 并发 `/api/orders` 总耗时 | 4.15 s | **1.37 s**（其中 ~1.15 s 是 Windows 起 20 个 curl 进程的固定开销） |

首次请求仍需解析一次（8MB 约 0.3–0.5 s，含扫单可能写盘一次），之后都是毫秒级。

### P1-2 退出原因与违约痕迹零展示（上轮已报，仍在）

`cancelReason`、`cancelledBy`、`releaseCount`、`providerAbandoned`、`autoClosed/autoReleased` 无任何页面读取；强制填的原因没人看，放弃接单的人在「我接的单」里直接消失。

### P1-3 举报无频控，驳回后可立刻重报（上轮已报，仍在）

实测 2 秒内 6 轮"举报→驳回→再举报"全 201，记录永久留存。

### P2-1 封禁不清存量（上轮已报，仍在）

帖子仍公开、OPEN 订单挂到 7 天自动关、被封账号仍在「找人」列表且可被发私信（实测 201）。

### P2-2 登录缺"按 IP 总量"限制（✅ 已修复 2026-12-05 22:45）

登录限流键是 `IP|邮箱`（5 次/分），注册有 `IP` 级 200/小时，**登录没有对应的 IP 级总量**。同一 IP 可对无限多个邮箱各试 5 次/分，撞库门槛很低。

**修复（v15）：** 新增第二道闸 `loginIpFailures`：同一 IP 的**失败**总数默认 50 次/10 分钟，超限 429 + `Retry-After`。
只记失败、成功不清零（否则拿到一个已知正确账号就能"洗白"整轮撞库）；判闸在解析请求体之前，被拦的请求不再消耗解析开销。
阈值可用 `LOGIN_IP_MAX_FAILURES` / `LOGIN_IP_WINDOW_MS` 调整，已写进 `.env.example`。
新增测试 `tests/auth/login-ip-limit.test.mjs`：4 次不同邮箱失败后正确密码被 429；成功登录不清零、换邮箱绕不过、未到阈值不误伤。

### P2-3 私信会话无分页

`GET /api/messages/with/:peerId` 一次返回全部消息，响应里没有任何分页字段。长远会话（几千条）会拖慢页面并放大上面的 P1-1。

### P2-4 后台处置举报不写备注（上轮已报）

后端支持 `note`，前端不传，处置理由永远为空。

### P2-5 限流器 Map 只增不删（上轮已报）

`hits` 无淘汰，封禁/注销用户也不清理。

### P2-6 数据损坏时接口 500 而非 503，且降级不一致

订单接口 500、`/api/forum/threads` 和 `/api/messages/unread` 仍 200。健康检查说"数据异常"、订单接口说"服务暂时不可用"，运维判断口径不统一。

### P2-7 `.env.example` 缺 4 个变量（上轮已报）

`REPORTS_DATA_FILE`、`ORDER_OPEN_TTL_HOURS`、`ORDER_CLAIM_TTL_HOURS`、`ORDER_SWEEP_INTERVAL_MS`。

### P3

1. **订单金额无上限**：实测 9007199254740991 分能建单，页面显示 "90071992547409.9 元"。建议加 100 万元上限。
2. **匿名订单详情暴露 buyerId/providerId**：骚扰跳板，配合"找人"可精确定位。
3. **`/api/messages/users` 空关键词返回全站用户**（含管理员 id 与昵称），用户目录可枚举。
4. **论坛 `q` 未实现**：传不存在的词仍返回全部帖子。
5. **部署陷阱**：`NODE_ENV=production` 会让 Cookie 加 `Secure`，若线上仍是 HTTP，登录会"成功但立刻失效"。
6. 口令只校验长度 + 弱口令黑名单，无复杂度；scrypt N=16384（16MB）偏低但可接受。
7. 无 HTTPS / HSTS；备份与数据同盘；无改密 / 找回；无邮箱验证；无用户协议页。
8. 封禁不记 `bannedBy`；管理操作无审计日志。
9. 注册 409 可直接判断"邮箱已注册"。
10. `refType=ORDER` 仍可被客户端用于给帖子打标签，但订单已不建帖（遗留字段）。

## 四、建议顺序

1. ~~**P1-1 存储缓存**~~ ✅ 已完成（246 ms → 17 ms）。
2. ~~**P2-2 登录 IP 总闸**~~ ✅ 已完成；**P2-3 私信分页** 仍未做。
3. **P1-2 / P1-3 / P2-1**（上一轮已确认的三项，改动已明确）。
4. P2-4~7 顺手清理；P3 按运营需要排。

## 五、v16 修复记录（2026-12-05 23:00）

本轮把上面列的 P1-2 / P1-3 / P2-1 / P2-3 / P2-4 / P2-5 / P2-6 与 P3-1~5 全部修完，未部署（线上仍是 v12，域名未定）。

| 编号 | 问题 | 修复方式 | 测试 |
|---|---|---|---|
| P1-2 | 退出原因/违约痕迹零展示 | `publicOrder` 补 `lastProviderId/lastProviderName/releaseReason/buyerCancelledInProgress/providerBanned/bannedBuyer`；`scope=taken` 纳入 `lastProviderId` 命中的已放弃单并标 `relation=RELEASED`；`my-orders` 与订单详情新增「状态记录」块（取消方、原因、放弃次数、自动关闭/释放） | 手工走查 + 既有 orders-release 用例 |
| P1-3 | 举报可无限刷、驳回后可立刻重报 | 举报独立限流 60s/5、1h/20；同人同目标被驳回后 24h 冷却（429 + Retry-After） | `report-abuse.test.mjs`（3） |
| P2-1 | 封禁不清存量 | 封禁时软删其全部帖子与回复、关闭其发起的订单、释放其接的 CLAIMED 单（IN_PROGRESS 转取消记违约）；`找人`过滤封禁账号、禁止向封禁账号发私信、会话标 `peerBanned`；记录 `bannedBy` | `ban-cleanup.test.mjs`（3） |
| P2-3 | 私信无分页 | `GET /with/:peerId` 支持 `limit`(默认 50/上限 200) + `before` 游标，返回 `hasMore/oldestAt`；翻历史不触发已读；前端「加载更早」+ 按 id 合并轮询结果 | `messages-paging.test.mjs`（3） |
| P2-4 | 处置不写备注 | 后台处置/驳回弹备注输入，落库并在列表回显 | `report-abuse.test.mjs`（备注用例） |
| P2-5 | 限流 Map 只增不删 | `createRateLimiter` 增加 `prune()`，超过 5000 键时淘汰过期记录 | 随私信/论坛频控用例 |
| P2-6 | 数据损坏 500 与 503 口径不一 | 新增 `DataError`，6 个 store 统一抛出；6 个路由 + server.js 顶层统一 503「数据文件异常，请联系管理员」 | `data-corruption.test.mjs`（1） |
| P3-1 | 金额无上限 | 单笔 0.01–100 万元（`PRICE_MAX_CENTS=100000000`），前端输入框同步 `max` | `orders-guard.test.mjs` |
| P3-2 | 匿名详情暴露用户 id | 匿名（无会话）时 `buyerId/providerId/lastProviderId` 一律 `null`，只给昵称；登录用户仍完整 | `orders-guard.test.mjs` |
| P3-3 | 找人空关键词返回全站用户 | 空词 400；结果过滤封禁账号 | `ban-cleanup.test.mjs` |
| P3-4 | 论坛 q 未实现 | `listThreads` 按标题+正文过滤，返回 `q`；论坛首页与板块页新增搜索框 | `forum-search.test.mjs` |
| P3-5 | NODE_ENV=production + HTTP 导致登录即失效 | Secure 改为「请求确为 HTTPS（socket 或 X-Forwarded-Proto）」才加，`COOKIE_SECURE=1/0` 可覆盖 | `cookie-secure.test.mjs`（2） |

**测试**：32 文件 / 133 项全部通过（新增 7 文件 / 16 项）。
**未做**：审计日志（V10）、邮箱验证、HTTPS/域名、支付与争议仲裁——属于下一批产品化工作。
