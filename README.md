# 发单广场 · 论坛 · 打车式抢单

一个基于 Node.js 的校园/社区服务平台：论坛交流、一口价发单、服务商先到先得接单、订单状态流转、保证金支付（默认站内演示流程，v41 起支持沙箱网关回调闭环）、评价信用、私信、收藏与粉丝动态、图片上传和管理员后台。

> 本文是现行版本的快速上手说明。**最权威的功能与接口口径见 [`docs/功能开发说明书.md`](./功能开发说明书.md)**，运维见 [`docs/runbook.md`](./docs/runbook.md)，历次检查与修复记录见 `docs/audit/`。

## 运行

需要 Node.js 22–24（`package.json` 的 `engines` 为 `>=22 <25`）。

```bash
npm install
node server.js
```

默认 `127.0.0.1:3000`；需要局域网/隧道时显式设置 `HOST=0.0.0.0`。

PowerShell：

```powershell
$env:HOST="127.0.0.1"; $env:PORT="3000"; node server.js
```

空库想直接看到内容，先灌演示数据（幂等，可重复执行）：

```bash
npm run seed -- --yes          # 2 个账号 + 5 笔订单 + 帖子/私信/评价
npm run seed -- --yes --data-dir ./demo-data   # 写到指定目录，不动 data/
node scripts/seed-drill.mjs --yes --data-dir ./drill-data   # 演习数据：6 账号 / 7 订单 / 全状态 + 凭证
```

最小演示账号：`demo@example.com` / `Demo#2026a`（买家）、`runner@example.com` / `Demo#2026b`（服务商）。

## 页面

| 路径 | 说明 |
|---|---|
| `/` | 论坛首页（与 `/forum` 相同） |
| `/hall` | 发单广场（主订单大厅：分类、关键词、排序、状态筛选） |
| `/orders/new` | 发布订单（需实名，缴纳发布保证金后进大厅） |
| `/orders/:id` | 订单详情、接单/开始/完成/取消、凭证、评价、转发 |
| `/pay?order=<id>&role=BUYER\|PROVIDER` | 保证金支付页（选金额与支付方式；demo 为站内演示，sandbox 为沙箱网关模拟） |
| `/my-orders` | 我的发单 / 我接的单 |
| `/favorites` | 我的收藏（帖子 / 订单） |
| `/forum` | 论坛板块、帖子列表、搜索（`?q=`） |
| `/forum/board/:slug` | 板块页 |
| `/forum/thread/:id` | 帖子详情、回复、点赞、收藏、转发 |
| `/forum/new` | 发帖 |
| `/feed` | 关注动态流 |
| `/messages` | 私信、会话、未读数、用户搜索 |
| `/u/:id` | 公开个人主页（封面、签名、帖子/评价/粉丝/关注、收藏） |
| `/profile` | 登录后跳到自己的 `/u/<id>`，含装扮与账号安全入口 |
| `/admin.html` | 管理员后台，仅 ADMIN（总览、用户、实名审核、帖子、订单、举报、注销清理；v43 增加「支付退款」页签：筛选流水/退款子状态、人工重推退款） |
| `/login`、`/register` | 登录注册（注册需勾选同意协议并确认年满 18 周岁） |
| `/verify-email`、`/forgot-password`、`/reset-password` | 邮箱验证与找回密码 |
| `/terms`、`/privacy` | 用户协议、隐私政策（当前 v1.1） |

## 环境变量

完整清单见 [`.env.example`](./.env.example)。主要变量：

| 变量 | 说明 |
|---|---|
| `HOST` / `PORT` | 监听地址与端口，默认 `127.0.0.1:3000` |
| `SITE_ORIGIN` | 邮件里的链接前缀；线上必须显式设置，否则 Host 头可伪造重置链接 |
| `TRUST_PROXY` | 只有前面挂了反向代理才开（`1` 或精确 IP 列表），直连拓扑保持留空 |
| `COOKIE_SECURE` | 默认跟随请求协议；仅反代终结 TLS 且不转发 `X-Forwarded-Proto` 时设 `1` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | 首次启动引导管理员；不要提交真实值 |
| `REALNAME_REQUIRED` | 是否强制实名后才能发单/接单，默认 `1`；测试与临时环境可设 `0` |
| `REALNAME_SALT` | 身份证号指纹的 HMAC 盐；换盐会让已存指纹全部失效 |
| `REALNAME_PROVIDER` | `manual`（默认，本地校验+人工审核）或 `http`（第三方核验网关，配 `REALNAME_PROVIDER_URL/TOKEN/TIMEOUT_MS`；失败关闭，见 `docs/runbook.md` §2.7） |
| `EMAIL_VERIFY_REQUIRED` | `1` 时发单/接单要求邮箱已验证（线上 2026-12-18 起开启，演示账号已标记验证；本地默认关闭，见 `docs/runbook.md` §2.6） |
| `DEPOSIT_REQUIRED` | 是否启用保证金，默认 `1`；`0` 时发单直接进大厅（仅老测试使用） |
| `DEPOSIT_MIN_CENTS` | 保证金下限，默认 `1000`（¥10） |
| `PAYMENT_PROVIDER` / `PAYMENT_WEBHOOK_SECRET` | `demo`（默认，站内确认）或 `sandbox`（沙箱网关：下单→HMAC 回调验签→幂等入账；密钥必须显式配置） |
| `PAYMENT_REFUND_WORKER` / `PAYMENT_REFUND_INTERVAL_MS` / `PAYMENT_REFUND_QUERY_AFTER_MS` | 渠道退款 worker（v42）：默认开启、每 15s 扫描 gateway 渠道待退流水；受理后默认 5 分钟开始主动查询；`PAYMENT_REFUND_WORKER=0` 关闭定时器改人工/ cron 跑 `scripts/pay-refunds.mjs --once`；`demo` 渠道无退款任务不动作 |
| `PAYMENT_RECONCILE_DIR` / `OPS_RECONCILE_DIR` / `OPS_RECONCILE_REQUIRED` / `OPS_REFUND_STUCK_MINUTES` | 日终对账与巡检（v43）：`pay-reconcile.mjs` 默认输出目录（默认 `reports/reconcile`）与 `ops-watch` 读取目录（默认同上）；巡检要求应有日期（北京时间昨天，00:00–03:00 宽限为前天）存在平账报告，设 `OPS_RECONCILE_REQUIRED=0` 可关闭对账检查；`PENDING` 退款超过该分钟数（默认 30）报 `refund:stuck` |
| `DEMO_ADMIN_PASSWORD` | 仅 `scripts/ensure-demo-admin.mjs` 读取（≥12 位）；脚本不再内置口令，加 `--reset` 重置演示管理员口令并清理其会话 |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | 验证邮件与找回密码的唯一通道；不配则只落 `data/outbox`，用户收不到信 |
| `AUTH_DATA_FILE`、`FORUM_DATA_FILE`、`ORDERS_DATA_FILE`、`MESSAGES_DATA_FILE`、`REVIEWS_DATA_FILE`、`REPORTS_DATA_FILE`、`RISK_DATA_FILE`、`NOTIFICATIONS_DATA_FILE`、`SOCIAL_DATA_FILE`、`PROFILES_DATA_FILE`、`SHARES_DATA_FILE`、`PAYMENTS_DATA_FILE`、`FAVORITES_DATA_FILE` | 13 份业务数据文件的路径覆盖，默认 `data/<name>.json` |
| `UPLOAD_DIR` / `UPLOAD_INDEX_FILE` | 图片目录（默认 `data/uploads`）与上传配额账本（默认 `data/uploads.json`） |
| `UPLOAD_MAX_BYTES` / `UPLOAD_USER_QUOTA_BYTES` / `UPLOAD_USER_MAX_FILES` | 单张上限、每用户字节/张数配额 |
| `ORDER_OPEN_TTL_HOURS` / `ORDER_CLAIM_TTL_HOURS` / `ORDER_DEPOSIT_TTL_HOURS` / `ORDER_SWEEP_INTERVAL_MS` | 订单超时与惰性扫单 |
| `RISK_*` | 风控阈值（在途上限、发单/接单/取消次数、处罚时长、申诉次数等），语义见 `docs/risk-control.md` |
| `OPS_BASE_URL`、`OPS_BACKUP_DIR`、`OPS_MIRROR_DIR`、`OPS_OFFSITE_DIR`、`OPS_DISK_PATH`、`OPS_DISK_WARN_PCT`、`OPS_BACKUP_MAX_AGE_HOURS`、`OPS_DATA_MAX_MB`、`OPS_REVIEW_SLA_HOURS`、`OPS_ALERT_EMAIL`、`OPS_ALERT_WEBHOOK_URL`、`OPS_ALERT_WEBHOOK_TYPE`、`OPS_ALERT_COOLDOWN_MINUTES`、`OPS_STATE_FILE`、`OPS_RECONCILE_DIR`、`OPS_RECONCILE_REQUIRED`、`OPS_REFUND_STUCK_MINUTES` | 运维巡检与告警（`scripts/ops-watch.mjs`，见 `docs/runbook.md` §4.3；v41 增加异地目录与群机器人 webhook；v43 增加退款失败/卡住与日终对账报告检查） |

如果 `data/auth.json` 还没有用户，设置 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 后启动，系统会创建一个 ADMIN。

## 功能

- 认证：注册/登录/登出、scrypt 密码哈希、服务端会话（只存哈希）、USER/ADMIN、邮箱验证、找回密码、注销申请（30 天冷静期 + 后台/脚本匿名化清理）；注册须确认年满 18 周岁并留痕（v41）
- 实名：提交姓名 + 身份证号（格式/校验位/出生日期与年满 18 周岁校验、HMAC 指纹、不落证件号），管理员审核；支持撤回（有未结束订单/违约冻结单时拒绝）；v41 可按 `REALNAME_PROVIDER=http` 接第三方核验网关（失败关闭，核验通过仍进入人工审核）
- 协议与隐私：v1.1（2026-12-16 生效），注册须勾选同意，记录版本、时间与 IP
- 论坛：板块、帖子、回复、点赞、编辑窗口、作者软删除、关键词搜索、收藏、转发计数
- 发单广场：分类、关键词搜索、排序、预算、地点、期望时间；发单方编辑、取消、删除
- 抢单：一口价、先到先得、并发只有一个成功；`PENDING_DEPOSIT → OPEN → CLAIMED → IN_PROGRESS → COMPLETED`，另有 `CANCELLED`
- 保证金（v32 起；v41 增加沙箱网关）：发布保证金与接单保证金，支持支付/退回/没收，流水独立记账（`payments.json`）；抢单失败只退本人那笔、重复确认幂等、封禁与注销按角色结算；`PAYMENT_PROVIDER=sandbox` 走「下单→HMAC 回调验签→金额/币种/交易号核对→幂等入账→通知单号」，`demo` 仍为站内演示确认；v42 起渠道退款拆成 `refund` 子状态（PENDING/SUCCESS/FAILED），由退款 worker 调渠道接口推进、支持回调/主动查询/退避重试/转人工（`scripts/pay-refunds.mjs --retry` 人工重推），`demo` 仍同步退回；v43 起日终对账脚本（`scripts/pay-reconcile.mjs`：渠道账单 ↔ `payments.json` ↔ `orders.deposits` 快照）、前端退款子状态文案与管理台「支付退款」页签/重推就绪，线上 `reports/reconcile/` 由 cron 每日生成
- 评价与信用：完成订单后双方各评一次，评分 1–5，信用分/等级
- 私信与治理：会话、未读数、用户搜索、发消息、拉黑、举报；后台可处理举报与封禁（封禁时自动结算其保证金）
- 个人主页与社交：封面/头像/主题/签名装扮、关注与粉丝、动态流、通知中心
- 图片上传：发单附图、服务凭证、头像/封面；压缩、类型与大小校验、每用户配额、过期孤图回收
- 管理员：总览、用户角色、实名审核、帖子软删除、全部订单、举报、注销清理、支付流水与退款（v43：按状态/退款子状态筛选、失败或转人工退款重推）
- 金额：整数分；保证金按订单快照记账

## 数据文件

单实例 JSON 文件存储，写入采用 tmp + rename 原子替换与进程内写锁：

- 13 份业务 JSON（全部纳入 `/api/health` 自检）：`auth.json`、`forum.json`、`orders.json`、`messages.json`、`reviews.json`、`reports.json`、`risk.json`、`notifications.json`、`social.json`、`profiles.json`、`shares.json`、`payments.json`、`favorites.json`
- `uploads.json`：图片归属与配额账本（单独由上传模块维护）
- `uploads/`：图片本体目录（JSON 里只存 `/uploads/<name>` URL）
- `outbox/`：未配 SMTP 时的邮件落盘目录

`data/`、`backups/` 均已 gitignore。生产环境若要多副本应换 SQLite/Postgres。

## 备份与恢复

```bash
npm run backup                      # → backups/data-YYYYMMDD-HHMMSS.tar.gz，默认保留最近 10 份
npm run backup -- --out D:\bk --keep 30
npm run backup -- --dry-run         # 只列出将打包的文件
```

归档内含 **14 份 JSON（13 份业务数据 + `uploads.json`）、`uploads/` 图片目录与 `manifest.json`**（生成时间、各文件大小与 sha256）。

```bash
npm run backup -- --mirror /mnt/bk2          # 成功后复制一份到镜像目录（另一块盘/NAS）
node scripts/backup-check.mjs --dir backups  # 回读归档：manifest/sha256 校验 + 现存数据文件无遗漏
node scripts/restore-drill.mjs --dir backups # 恢复演练：解到临时目录 + 健康检查 + 保证金对账，不碰 data/
node scripts/offsite-sync.mjs --from backups --to /mnt/nas/backup --keep 14  # 异地/NAS 同步（也支持 rclone: / rsync:）
```

恢复步骤：

1. 停掉 `node server.js`（单实例写文件，运行中恢复会被覆盖）；
2. `tar -xzf backups/data-20261216-235000.tar.gz -C data`（JSON 与 `uploads/` 一起回去）；
3. 重新启动，`/api/health` 返回 200 后抽查首页与后台。

不要把 `backups/` 提交到仓库。线上另有 `backup-check`（每日）与 `restore-drill`（每周日）cron；演示前可把线上最新归档拉到独立目录保存一份：
```bash
# 开发机工作区工具（不在本仓库内），拉取最新归档到 offsite-backups/ 并校验
bash deploy/pull_offsite.sh
```

## 测试

```bash
npx vitest run                 # 85 个文件 / 334 个用例
node scripts/site-check.mjs    # 27 项站点自检
node scripts/e2e-smoke.mjs     # 17 步 API 端到端（注册→实名→发单→保证金→接单→开始→完成）
node scripts/ui-smoke.mjs      # Playwright 浏览器冒烟（25 项：匿名/窄屏/注册/发单/保证金/管理台审核与支付退款页签/接单；需 npm install 与 npx playwright install chromium）
node scripts/verify.mjs        # 10 个阶段，0 违规才算过
npx eslint . && npx tsc --noEmit
```

测试覆盖认证、实名与第三方核验适配器、年龄确认、协议同意、论坛、订单与抢单、保证金支付/退款/没收、沙箱网关回调验签与幂等、渠道退款任务（退款回调/主动查询/退避重试/转人工、命令行与后台重推）、日终对账与快照漂移（沙箱投影/账单注入/六类差异/`--fix-snapshots`）、退款与对账巡检告警、风控、私信、通知、评价、管理员、同源校验、健康检查、上传配额与回收、种子/备份/注销清理/备份巡检脚本、异地同步、群机器人告警、演示邮箱标记与演示基线还原/续期（`--retime`）。浏览器冒烟可用 `--base <url> [--email ... --password ...]` 指向已有站点做只读走查。

## 演示前准备

```bash
# 给文档里的演示账号补齐邮箱验证（白名单，先备份 auth.json；本地/线上各执行一次）
node scripts/verify-demo-emails.mjs --yes --backup-dir backups
# 恢复到演示基线（线上示例：--baseline ~/demo-baseline --backup-dir ~/backups --mirror-dir ~/backups-mirror）
node scripts/demo-reset.mjs --restore --yes --baseline ~/demo-baseline --backup-dir ~/backups
# v43：演示基线续期——把基线中不晚于当前时间的 ISO 时间戳整体平移（订单/支付对齐到 20 分钟前，其余 5 分钟前），
# 避免还原后 OPEN 单与 PENDING 流水超 TTL 被惰性扫单立即关闭；deploy/demo_prepare.sh 默认带 --retime
node scripts/demo-reset.mjs --restore --yes --retime --baseline ~/demo-baseline --backup-dir ~/backups
# 工作区一键演示准备（拉异地归档 → 线上还原基线并镜像 → 健康检查 + 巡检预演）：bash deploy/demo_prepare.sh
```

线上 2026-12-18 起已开启 `EMAIL_VERIFY_REQUIRED=1`，演示账号全部已验证；演练中新建的未验证账号发单/接单会被 403 拦下，按侧栏「邮箱未验证 · 去验证 →」完成验证即可。

## 已知限制

- 单实例 JSON 文件存储，不支持多副本；跨进程写锁只有进程内队列
- 支付默认仍是**站内演示流程**（`PAYMENT_PROVIDER=demo`）；沙箱网关闭环（`sandbox`）与渠道退款任务（v42：worker/回调/查询/退避/人工重推）代码/测试已就绪，**生产真实资金划转与渠道侧退款/对账仍需商户号、证书、域名 HTTPS 与微信/支付宝适配器**（`docs/payment-gateway-plan.md` §5、§6）；渠道退款只有沙箱模拟（`PAYMENT_SANDBOX_REFUND_MODE`）；v43 已补日终对账脚本（`npm run pay:reconcile`）与巡检告警，但真实渠道账单/退款接口仍待适配器——沙箱 `fetchBill` 是由本地流水投影的（用于跑通链路与发现快照漂移），不能替代真实渠道账单
- 实名默认 `manual`：本地校验 + 人工审核；`http` 第三方核验适配器已实现（HMAC 签名、失败关闭、不落证件号），但未配置真实供应商；注册年龄确认 + 实名 18 周岁校验已落地（仅靠身份证出生日期兜底，注册阶段是自报确认）
- 域名与 HTTPS 暂缓（毕业作品阶段）：代码侧已就绪，HTTPS 请求会自动附加 `COOP` 与 `HSTS`，上线时按 `docs/runbook.md` §2.5 操作
- 异地工具（`offsite-sync.mjs` 本地/NAS、rclone、rsync 与巡检 `OPS_OFFSITE_DIR`）已就绪，但线上尚未挂载外部 NAS/对象存储；群机器人告警已就绪，线上尚未填真实 webhook 地址
- 邮箱验证门禁线上已开启（演示账号已验证）；本地开发默认关闭（`.env.example` 为 `0`）；`demo-reset.mjs` 还原后以基线为准
- 搜索为关键词子串匹配，不是全文索引；无地图/定位与推送
- `chain/` 只保留策略、schema 与验收入口，**不提供自动任务链**：`npm run chain` 会打印说明并以退出码 1 结束
- 短信/推送通知未接入；域名与 HTTPS、真实支付商户参数、第三方实名供应商账号、NAS/webhook 地址仍需外部条件（见 `docs/runbook.md` §7）

## 目录

```text
server.js        HTTP 入口（node:http，无框架）
*.html           页面静态壳（21 个）
assets/          前端脚本与样式（nav.js 统一左侧导航）
src/auth/        认证、会话、实名、注销清理
src/forum/       论坛
src/orders/      订单/抢单/风控联动
src/payments/    保证金、支付流水、渠道适配（channels/）、沙箱网关/回调验签（v32/v41）、退款 worker（v42）、对账（reconcile.mjs）与管理台流水视图（admin.mjs）（v43）
src/favorites/   收藏
src/messages/    私信、拉黑、举报
src/notify/      通知中心
src/social/      关注/粉丝/动态流
src/profile/     主页装扮
src/share/       转发
src/reviews/     评价与信用
src/uploads/     图片上传、配额、回收
src/reports/     举报
src/risk/        风控与处罚/申诉
src/admin/       管理员接口
src/bid/         旧竞标评分（legacy，仅管理员可读）
scripts/         verify / seed / seed-drill / backup / backup-check / restore-drill / ops-watch / log-rotate / release-manifest / e2e-smoke / ui-smoke / site-check / purge-accounts / uploads-gc / mail-check / email-verify-report / verify-demo-emails / demo-reset / pay-refunds / pay-reconcile / ensure-demo-admin 等
tests/           Vitest
docs/            功能开发说明书、runbook、协议口径、风险控制、audit 记录
deploy/          各轮上线脚本与浏览器走查
chain/           策略、schema、验收入口（无自动任务链）
```
