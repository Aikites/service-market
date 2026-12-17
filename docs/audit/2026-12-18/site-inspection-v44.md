# 全站检查报告（v44 · 功能 / 页面 / 前端 / 后端全量走查）

时间：2026-12-18 04:47–05:15（GMT+8）
检查对象：本地仓库 `E:/网站/交易网站`（HEAD `e1cc192`）+ 线上 `http://<线上地址已脱敏>`（v43 + v44 小补丁）
方式：全量自动化校验 + 真实 HTTP 全功能走查（157 项断言）+ Playwright 全页面逐页走查（匿名 / 登录用户 / 管理员 8 页签 / 窄屏）+ 线上只读复核。检查结束后线上已部署 `orders-new.html` 修复并复核健康、清单、巡检与基线。

## 一、通过的项

| 项 | 结果 |
|---|---|
| `npx vitest run` | 85 文件 / 334 用例全过（另：修复后 `static-cache` + `seo` 10 用例复跑通过） |
| `node scripts/verify.mjs` | 10 阶段全部 PASS，0 违规，1 条既有告警（`pricing.unverified`） |
| `npx eslint .` / `npx tsc --noEmit` | 0 错误 0 警告 |
| `node scope/test_integrity.mjs` | 8/8 通过 |
| `node scripts/e2e-smoke.mjs` | 17 步 PASS（demo 渠道：注册→实名→发单→保证金→抢单→开始→完成→退回） |
| `node scripts/site-check.mjs` | 27/27 PASS（页面路由、实名/邮箱、装扮、上传、发单带图、收藏、转发、凭证、论坛、置顶、权限、通知、CSRF、敏感词、删单回收） |
| `node scripts/ui-smoke.mjs`（本地自起服务） | 25 项 PASS（含管理台 8 页签中的实名审核与支付退款页签） |
| `node scripts/ui-smoke.mjs --base <线上>` | 9 项 PASS（匿名页 6 + 窄屏 3，只读） |
| 全功能 HTTP 走查（`deploy/walkthrough_v44.mjs`，真实服务 + 临时数据，实名与保证金门禁开启、`PAYMENT_PROVIDER=sandbox`） | **157/157 PASS**，覆盖下方全部业务链路 |
| 页面逐页走查（`deploy/page_crawl_v44.mjs`） | **47 次访问 0 FAIL**：匿名 21 页 + 4 个登录守卫跳转、登录买家 21 页、管理员 8 页签、窄屏 14 页无横向溢出；除故意访问的 404 页外控制台/网络 0 异常 |

### 全功能走查覆盖的业务链路（157 项断言）

- **健康与匿名闸门**：`/api/health`、匿名读大厅/板块、`/api/auth/me` 返回 `user:null`、`/api/risk/me` `/api/messages/unread` `/api/notifications` `/api/payments/summary` `/api/favorites` `/api/feed` `/api/admin/overview` `/api/budget` 全部 401。
- **账号与实名**：注册 3 个账号（含买家、服务方、用户丙）+ 管理员登录；未实名发单 403；提交实名 → 管理台 `APPROVE` → 放行。
- **发单到完成**：分类接口 → 发单进入 `PENDING_DEPOSIT` → sandbox 创建买家保证金流水 → 沙箱收银台支付 `WECHAT` → 订单 `OPEN` → 接单方保证金 `CARD` → 自动 `CLAIMED` → 开始服务 → 上传凭证图（`/uploads/` 可公开取回，nosniff）→ 上传服务凭证 → 买家确认完成 `COMPLETED`。
- **渠道退款与对账**：`refund-worker` 跑批 2 笔 → 两笔流水 `REFUNDED/refund SUCCESS` → 订单保证金快照 `status=REFUNDED, refundStatus=SUCCESS` 且不暴露 `paymentId`；管理台流水列表带 `stats`；`pay-reconcile.mjs --date <当天> --provider sandbox` 退出 0、`ok=true`、差异 0、匹配 `pay:2 / refund:2`、报告文件生成。
- **评价与信用**：买家与服务方互评 201、重复评价 409、订单评价 2 条、信用汇总与主页评价列表可读。
- **论坛**：板块 `tech/demand/chat`；发帖/回复/点赞/取消点赞/编辑窗口内改帖/搜索命中/收藏帖子与订单/转发帖子与订单/转发计数/举报帖与订单/管理员置顶与取消置顶/管理员软删除（删后公开 404）。
- **私信**：发送（附订单）、未读计数、会话列表、会话内容、拉黑（被拉黑方发送 403）、取消拉黑、黑名单列表、举报用户。
- **社交**：公开主页、关注/取消关注、粉丝列表、关注列表、动态流命中关注对象帖子、匿名动态流 401。
- **通知**：列表有 5 条通知、全部已读后 `unread=0`。
- **风控**：`/api/risk/me`、`/api/risk/quota`、用户风控徽标；管理台风控总览 / 处罚记录 / 标记 / 日志 / 白名单增查 / 匿名 401。
- **管理台**：概览（含 payments 统计）、用户搜索、角色升降（USER↔ADMIN）、封禁（被封禁登录 403）与解封、3 类举报（用户/帖子/订单）处置、帖子列表、订单列表与留档、帖子软删除。
- **账号安全**：重发验证邮件 → outbox 令牌 → 邮箱验证生效且二次使用 400；忘记密码 → 重置令牌一次性、旧会话 401、旧密码 401、新密码 200；改密后当前设备新 Cookie 立即可用、旧密码 401；注销申请 → `deletionScheduledAt` 记录 → 撤销清空 → 登出后会话 401。
- **静态与安全**：19 个页面/资源全部 200；CSP + nosniff + frame-options；robots 含 Sitemap 与 Disallow；sitemap 5 条；7 条敏感路径与穿越 404；未知 API JSON 404、未知页面 HTML 404；不支持方法 405；跨站 Origin 写请求 403；匿名写 401；普通用户访问旧竞标接口 403。

## 二、发现的问题与处理

### P3 · 发单页匿名访问会请求 `/api/risk/quota`，控制台出现 401 红字（已修复并上线）

- **现象**：页面走查（匿名 / 窄屏）在 `/orders/new` 捕获 1 次 `GET /api/risk/quota → 401` 与 `console.error: Failed to load resource...`。原因：`orders-new.html` 在 `checkRealname()` 尚未完成、跳转登录页前就无条件调用 `loadQuota()`。
- **修复**：`loadQuota()` 移入 `checkRealname()` 内、确认 `payload.user` 存在后再调用；匿名访问直接跳登录页，不再发这个请求（提交 `e1cc192`）。
- **复验**：页面走查复跑 47 次访问，除故意访问 404 页外控制台/网络 0 异常；`ui-smoke` 25 项、`site-check` 27/27、`e2e-smoke` 17 步、`verify` 10 阶段全过。线上已上传替换并重启（`~/backups/round11-20261218-051144/orders-new.html` 为旧文件），公网验证 `/orders/new` 200、发布清单 142 文件一致、单进程、启动日志正常。

### P3 · 文档卫生：v43 实施记录里再次写到了演示用户旧口令（已脱敏）

- 检查发现 `docs/audit/2026-12-18/optimizations-v43.md` 两处出现演示用户旧口令（该账号本轮未轮换）→ 已改为「见本地 gitignored 的 `docs/账号与访问地址.md`」。
- **更根本的问题仍在**：仓库 `Aikites/service-market` 仍是 public，历史审计文档与 `docs/demo-data-2026-12-11.md` 等仍含旧 IP 与演示用户旧口令（演示用户口令仍未轮换）；管理员口令已轮换失效。处理方式见工作区 `待你决定与外部条件清单.md` 的 A1 / A2（GitHub 转 private 即可对外不可见，或再做历史清理/演示用户改密）。

### P3 · 测试工具观察（非产品缺陷，未改代码）

- `verify.mjs` 的 unit 阶段失败摘要用 `lines.find(... /failed|passed/i)` 取第一行，可能命中「名字里带 `refund.failed` 的通过用例」而不是真正的失败用例，导致失败时展示的用例名有误导性（本轮排查时遇到）。`scripts/verify.mjs` 在任务卡 `forbidden_paths` 中，未改动。
- 在高负载并行（同时跑 verify 的 vitest + e2e + site-check + ui-smoke）时，verify 的 unit 阶段偶发失败（默认 5 秒超时的用例在 CPU 争用下超时）；单独运行 `verify` 与单独跑 `vitest` 均通过（334/334）。建议不要把全量校验并行堆在一起跑；如需彻底消除，可在测试配置里给长链路用例加 `timeout`。

### 既有已知项（本轮无新增功能缺陷）

- `pricing.unverified`（verify 唯一告警，需人工核对官方价格页；v42 记录提到官方页模型名已变 `deepseek-flash` / `deepseek-v4-pro` 且分高峰/闲时，核对时需一并更新价格表）。
- 真实支付宝/微信适配器、第三方实名供应商、域名 HTTPS、NAS/异地备份、群机器人 webhook、短信/推送、chain 自动任务链等外部条件项——与 `待你决定与外部条件清单.md` 一致，未变化。
- 历史 `docs/*` 中的旧口令/IP 仍可被公开仓库检索到（见上）。

## 三、线上状态（2026-12-18 05:07–05:12 GMT+8）

- 发布清单：`release_v44.sha` **142 个文件全部一致**（仅 `orders-new.html` 哈希变化）；旧文件备份 `~/backups/round11-20261218-051144/`。
- `/api/health` 200 `{ok:true,data:"ok"}`（公网与 127.0.0.1 均验证）；公网 `/` 200。
- 页面只读探测：`/` `/hall` `/forum` `/forum/new` `/forum/board/tech` `/terms` `/privacy` `/login` `/register` `/orders/new` `/feed` `/robots.txt` `/sitemap.xml` 全部 200；`/admin.html` `/my-orders` 302；匿名 `/api/admin/payments` 401。
- `ops-watch --dry-run`：OK（健康、磁盘、备份、镜像、异地目录、数据体积、账号 SLA、渠道退款与日终对账均正常）；`demo-reset --check`：与基线一致（11 份 JSON + 3 张图片）；对账报告 `reconcile-2026-12-17.json` 存在且 `ok=true`；cron 含每日 02:10 `pay-reconcile.mjs` 1 条；线上仅 1 个 `server.js` 进程，`~/app.log` 启动无异常。
- 管理台登录态页面本次未在线上点（避免登录改写 `auth.json` 需刷新基线）；管理台 8 页签在本地真实浏览器 + 自动测试中均已验证。

## 四、结论

- 前端 21 个页面、后端 20 余个路由模块的全部主链路与权限闸门均实际跑通：全功能走查 157/157、页面走查 47 次 0 失败、测试 334/334、verify 10 阶段通过；未发现新的功能或安全缺陷。
- 本轮唯一产品修复是发单页匿名额度请求的 401 控制台噪声（P3，已上线并复验）；另对 v43 台账中的旧口令做了脱敏。
- 仍需你操作的最高优先项仍是 **A1 仓库转 private**（公开仓库暴露历史 IP 与演示用户旧口令），其余按 `待你决定与外部条件清单.md` 推进即可。
