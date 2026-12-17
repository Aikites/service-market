# 全站检查报告（v42 第一步之后）

时间：2026-12-18 03:35–03:50（GMT+8）  
检查对象：本地仓库 `E:/网站/交易网站`（HEAD `7443e7e`）+ 线上 `http://175.24.207.162:9022`（部署版本 v42 第一步，139 个发布文件）  
方式：全量自动化校验 + 线上只读巡检 + 真实浏览器逐页走查 + 代码/文档交叉核对。检查期间只在线上做了登录与页面浏览，结束后已用 `deploy/demo_prepare.sh` 还原演示基线（`--check` 与基线一致、巡检 OK、发布清单 139 文件一致、`/api/health` 200）。

## 一、通过的项

| 项 | 结果 |
|---|---|
| `npx vitest run` | 83 文件 / 325 用例全过 |
| `node scripts/verify.mjs` | 10 阶段全部 PASS，0 违规，1 条告警（`pricing.unverified`） |
| `eslint .` / `tsc --noEmit` | 0 错误 |
| `e2e-smoke.mjs` | 17 步 PASS |
| `site-check.mjs` | 27/27 PASS |
| `ui-smoke.mjs`（本地自起服务全链路） | 24 项 PASS |
| `ui-smoke.mjs --base <线上>` 匿名 / 普通用户（liming）/ 管理员（demo-admin） | 9 / 13 / 14 项 PASS，无 JS 异常 |
| 线上逐页走查（Playwright，登录 liming 与 admin） | `/`、`/hall`、`/forum`、`/forum/board/tech`、`/forum/thread/:id`、`/forum/new`、`/feed`、`/messages`、`/profile`、`/my-orders`、`/favorites`、`/orders/new`、`/orders/:id`、`/pay`、`/u/:id`、`/verify-email`、`/forgot-password`、`/reset-password`、`/terms`、`/privacy`、`/robots.txt`、`/sitemap.xml`、管理台 7 个页签全部 200 且无 JS 异常；窄屏 10 余页无横向溢出 |
| 线上健康 / 巡检 / 基线 / 发布清单 | 全部一致；磁盘 43%；备份/镜像最新且校验通过；`~/site.env` 未改（支付 demo、实名 manual） |
| 敏感文件暴露探测 | `/data/*.json`、`/backups/`、`/.env.example`、`/package.json`、`/server.js`、`/.git/config`、`/docs/*`、`/scripts/*`、`/src/*`、`/chain/*`、路径穿越均 404 |
| 未登录接口探测 | `/api/admin/*`、`/api/payments/summary`、`/api/notifications`、`/api/messages/unread`、`/api/risk/me`、`/api/budget` 等全部 401/403；`/api/auth/me` 匿名返回 `{"ok":true,"user":null,"session":null}`（预期） |

## 二、发现的问题

### P1 · 演示基线里的 9 笔 OPEN 订单已超过 7 天 TTL，一访问大厅就会被自动关闭（真实缺陷）

- 事实：`~/demo-baseline/orders.json` 中 9 笔 `OPEN` 订单创建于 `2026-12-10T16:11:21Z`，快照生成于 `2026-12-17T17:45:52Z`（当时已超 168h 的 `ORDER_OPEN_TTL_HOURS` 默认值约 1.5 小时）。当前年龄 171.6h。
- 后果：惰性扫单 `sweepExpiredOrders()` 挂在每次订单读写前。只要有人访问 `/hall`（`GET /api/orders`）或任何订单接口，这 9 笔单会被置为 `CANCELLED`（原因「超时未接单，系统自动关闭」），对应保证金自动退回（`payments.json` 由 2 笔 PAID 变 9 笔 REFUNDED）、写入通知；大厅随即变空。本次检查已两次复现（第一次探针触发后线上变为 11 CANCELLED / 1 IN_PROGRESS / 1 COMPLETED，已还原）。
- 影响面：`deploy/demo_prepare.sh` 固定流程「拉归档 → 还原基线 → 刷新」之后同样存在——还原完的基线本身就是过期的，**演示开场打开大厅即触发清空**。这不是检查操作引入的，基线生成时就已过期。
- 建议修复（二选一）：
  1. **推荐**：`demo-reset --restore` 增加 `--retime`（或在 `demo_prepare.sh` 中默认启用）：按「基线中最新订单/支付时间 → 现在」的整体位移，顺延 `orders.json`、`payments.json` 内的时间字段（`createdAt/claimedAt/startedAt/completedAt/cancelledAt/updatedAt`、`payments` 的 `createdAt/paidAt/refundedAt/expiresAt` 等），并同步更新 `baseline.json` 的 size/sha256，使 `--check` 继续通过；每次演示前自动把时间轴刷新到当下，不依赖人工重建基线。补 `tests/scripts/demo-ops.test.mjs` 用例。
  2. 临时：重新造一批当下时间为 `createdAt` 的订单并 `--snapshot --force` 刷新基线；只能撑 7 天，之后再次过期。

### P1 · 线上管理后台默认口令与公网地址都在公开仓库里，且线上是纯 HTTP

- `Aikites/service-market` 仓库为 **public**。仓库内可检索到：线上地址 `175.24.207.162:9022`（多份 `docs/audit/*`）、演示管理员口令 `demo-admin@example.com / Demo-admin-2026`（`scripts/ensure-demo-admin.mjs`，已实测可登录线上管理台）、演示用户口令 `abc123456`（`docs/audit/*`、`docs/demo-data-2026-12-11.md` 等）。
- 后果：任何看到仓库的人都能以管理员登录线上站点（管理台可看实名信息、封禁用户、审帖、处理举报、判订单违约），且 HTTP 明文传输口令。虽然目前是演示数据，仍建议在答辩前处理。
- 建议：演示账号口令改为只在服务器 `~/site.env` / 文档外保存（或演示前在线上修改并只在本地记录），仓库改为 private，或至少避免把新口令写入受版本控制的文件；域名/HTTPS 按原计划执行。

### P3 · 文档/数据小偏差

- `README.md` 目录说明写 `tests/ Vitest（77 个文件）`，实际 83 个（正文其他处已是 83 文件 / 325 用例）。
- `docs/账号与访问地址.md`（已被 `.gitignore` 忽略，仅本地）写「李明、王芳各 5 单在途」；基线中实际为李明 5 笔 OPEN、王芳 4 笔 OPEN + 1 笔 COMPLETED，另有其他账号订单；且如上所述这些 OPEN 单已过期。演示前需要连同 P1 一并刷新。
- 线上 `~/app.log` 残留 4 行历史 `EADDRINUSE` 崩溃栈（此前部署重启时新旧进程交叠所致，不是当前故障；当前 9022 端口只有 pid 1106476 一个 `node server.js`，运行正常）。

### P3 · 支付页对「自己的单点接单方支付」直接报 403（非缺陷，体验可优化）

- `/pay?order=<自己的单>&role=PROVIDER` 时 `/api/payments/summary` 返回 403「不能接自己的单」，页面正常显示错误，但浏览器控制台会出现一条 `Failed to load resource: 403`。可接受，暂不必改。

## 三、尚未完成/缺失的部分（与文档口径一致，按优先级）

1. **v42 第二步（代码层）**
   - 真实渠道适配器：`channels/alipay.mjs`、`channels/wechat.mjs`，并把 `routes.mjs` 的回调验签从「只认 sandbox 的 HMAC + JSON」泛化为渠道 `verifyNotify` 契约（支付宝表单/原始串、微信 AES-GCM 解密、应答格式差异、原始体类型放开）。
   - 日终对账：`channels.fetchBill` + `scripts/pay-reconcile.mjs`（渠道账单 ↔ `payments.json` ↔ `orders.deposits` 三方比对、差异分类、报告文件、`--fix-snapshots`）。
   - 巡检告警：`ops-watch` 增加 `refund:failed`、`refund:stuck`、`reconcile:missing`、`reconcile:diff`。
   - 前端展示：`pay.html` / `order.html` / `my-orders.html` 目前只按 `deposit.status` 显示「已退回」，未区分 `refund.status` 的 `PENDING / SUCCESS / FAILED`（真实渠道受理中或失败时会误显示「已退回」）。
   - 管理台缺少保证金/流水/退款视图与「转人工退款重推」入口（目前只能 `scripts/pay-refunds.mjs --retry <payId>` + grep `data/payments.json`）。
2. **外部条件才能生效**
   - 真实支付商户号/证书 + 域名 HTTPS（`docs/payment-gateway-plan.md` §5）。
   - 第三方实名供应商账号（`REALNAME_PROVIDER=http` 已实现，线上保持 `manual`）。
   - 外部 NAS/对象存储：线上未配置 `OPS_OFFSITE_DIR`，备份 cron 未接入 `offsite-sync.mjs`（目前仅开发机 `pull_offsite.sh` 拉归档到 `offsite-backups/`）。
   - 群机器人 webhook 地址未配置（`OPS_ALERT_WEBHOOK_URL` 为空，仅邮件告警）。
   - `chain/pricing.json` 的 `pricing_version 2026-11-cny-01` 仍 `verified=false`（`verify` 唯一告警）；官方价格页模型名已变为 `deepseek-flash`/`deepseek-v4-pro` 且分高峰/闲时，需负责人核对后更新价格表并 `--mark-pricing-verified --by <人>`。
   - 域名 + HTTPS（runbook §2.5，暂缓）、短信/站内实时推送、`chain/` 自动任务链（`npm run chain` 仅打印说明）均未做，属已知限制。

## 四、结论

- 功能、测试、安全性（越权/敏感文件/同源）、线上部署与页面渲染均未发现功能性缺陷；线上状态已还原为基线。
- 需要尽快处理的两件事：**演示基线时间轴过期（P1，演示开场即触发）** 与 **公开仓库暴露线上管理员默认口令 + 纯 HTTP（P1）**。
- 其余缺失均为已记录的 v42 第二步或需要外部条件的项。
