# 发单广场 · 论坛 · 打车式抢单

一个基于 Node.js 的校园/社区服务平台原型：论坛交流、一口价发单、服务商先到先得接单、订单状态流转、评价信用、私信和管理员后台。

## 运行

需要 Node.js 22–24。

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
```

演示账号：`demo@example.com` / `Demo#2026a`（买家）、`runner@example.com` / `Demo#2026b`（服务商）。

## 页面

| 路径 | 说明 |
|---|---|
| `/` | 论坛首页 |
| `/forum` | 论坛板块/帖子/回复/点赞 |
| `/hall` | 发单广场（主订单大厅） |
| `/orders` | 旧入口，302 到 `/hall` |
| `/orders/new` | 发布订单 |
| `/orders/:id` | 订单详情、接单/开始/完成/取消、评价、转发 |
| `/my-orders` | 我的发单/我接的单 |
| `/messages` | 私信 |
| `/u/:id` | 公开个人主页（封面、签名、帖子/评价/粉丝/关注） |
| `/profile` | 登录后跳到自己的 `/u/<id>`，含装扮入口 |
| `/admin.html` | 管理员后台，仅 ADMIN（含实名审核） |
| `/login`、`/register` | 登录注册（注册需勾选同意协议） |
| `/terms`、`/privacy` | 用户协议、隐私政策 |

v26 起：发单与接单要求实名通过（`/api/auth/realname` 提交、管理员审核），单子与帖子都支持转发计数（`docs/share.md`）。
v27 起：每个账号有平台式公开主页，可自选主题、上传背景图与头像、调模糊/遮罩/对齐、写签名（`docs/profile.md`）。
v28 起：全站统一左侧导航，功能入口一份维护（`assets/nav.js`，说明见 `docs/nav.md`），桌面可折成图标条，手机为抽屉。
v29 起：用户协议与隐私政策上线（`/terms`、`/privacy`），注册须勾选同意，服务端记录同意的版本、时间与 IP（`docs/legal.md`）。

旧竞标评审接口仍保留：`/api/bids`、`/api/bid-result`、`/api/budget`，页面不再作为主入口；因含预算策略与评标结果，现已仅管理员可读（匿名 401、普通用户 403）。

## 环境变量

| 变量 | 说明 |
|---|---|
| `HOST` | 监听地址，默认 `127.0.0.1` |
| `PORT` | 端口，默认 `3000` |
| `AUTH_DATA_FILE` | 认证数据文件，默认 `data/auth.json` |
| `FORUM_DATA_FILE` | 论坛数据文件，默认 `data/forum.json` |
| `ORDERS_DATA_FILE` | 订单数据文件，默认 `data/orders.json` |
| `MESSAGES_DATA_FILE` | 私信数据文件，默认 `data/messages.json` |
| `REVIEWS_DATA_FILE` | 评价数据文件，默认 `data/reviews.json` |
| `ADMIN_EMAIL` | 首次启动/注册时引导的管理员邮箱 |
| `ADMIN_PASSWORD` | 管理员密码，8–72 位；不要提交真实值 |
| `REALNAME_REQUIRED` | 是否强制实名后才能发单/接单，默认 `1`；测试与临时环境可设 `0` |
| `REALNAME_SALT` | 身份证号指纹的 HMAC 盐；换盐会让已存指纹全部失效 |
| `SHARES_DATA_FILE` | 转发记录，默认 `data/shares.json` |
| `PROFILES_DATA_FILE` | 主页装扮（主题/背景/头像/签名），默认 `data/profiles.json` |

如果 `data/auth.json` 还没有用户，设置 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 后启动，系统会创建一个 ADMIN。

## 功能

- 认证：注册/登录/登出、scrypt 密码哈希、服务端会话、USER/ADMIN
- 论坛：板块、帖子、回复、点赞、作者软删除（与发单/抢单完全独立，互不写入）
- 发单广场：分类、关键词搜索、排序、预算、地点、期望时间
- 抢单：一口价、先到先得、并发只有一个成功；`OPEN → CLAIMED → IN_PROGRESS → COMPLETED`，另有 `CANCELLED`
- 我的发单：编辑、取消、删除
- 评价与信用：完成订单后双方各评一次，评分 1–5，信用分/等级
- 私信：会话、未读数、用户搜索、发消息
- 管理员：总览、用户角色、帖子软删除、全部订单
- 金额：整数分，单笔不设上限（旧的单笔 8 元策略只保留在 legacy 竞标接口里）

## 数据文件

v0 使用 JSON 文件，单实例：

- `data/auth.json`
- `data/forum.json`
- `data/orders.json`
- `data/messages.json`
- `data/reviews.json`

`data/` 已 gitignore。生产环境应换 SQLite/Postgres。

## 备份与恢复

```bash
npm run backup                      # → backups/data-YYYYMMDD-HHMMSS.tar.gz，默认保留最近 10 份
npm run backup -- --out D:\bk --keep 30
npm run backup -- --dry-run         # 只列出将打包的文件
```

归档内含五份 JSON 与 `manifest.json`（生成时间、大小、sha256）。恢复步骤：

1. 停掉 `node server.js`（单实例写文件，运行中恢复会被覆盖）；
2. `tar -xzf backups/data-20261204-234439.tar.gz -C data`；
3. 重新启动，`/api/health` 返回 200 后抽查首页与后台。

备份目录同样 gitignore；不要把 `backups/` 提交到仓库。

## 测试

```bash
npx vitest run
node scripts/verify.mjs --task T-002
node scripts/verify.mjs --task T-003
node scripts/verify.mjs --task T-004
```

当前：96 个 Vitest 用例（21 个文件）；认证、论坛、订单、搜索、评价、私信、管理员、同源校验、健康检查、种子/备份脚本均有测试。

## 已知限制

- 单实例 JSON 文件存储，不支持多副本
- 没有真实支付、退款、地图/定位、推送通知
- 没有文件上传、全文搜索、举报/封禁后台
- 没有浏览器 E2E；当前以 Vitest + 真实 HTTP 服务测试为主
- `chain/` 只保留策略、schema 与验收入口，**不提供自动任务链**：`npm run chain` 会打印说明并以退出码 1 结束，不做任何事
- 私信限流是单进程内存计数，重启后清零（与文件存储的单实例边界一致）

## 目录

```text
src/auth/      认证
src/forum/     论坛
src/orders/    订单/抢单
src/messages/  私信
src/reviews/   评价与信用
src/admin/     管理员接口
src/bid/       旧竞标评分（legacy）
tests/         Vitest
chain/         策略、schema、验收入口（无自动任务链）
scripts/       verify / review-bids / seed / backup
reports/       各任务 attempt 报告
tasks/         任务卡
```
