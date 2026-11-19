# 竞标大厅 + 论坛 + 打车式抢单

一个基于 Node.js 的竞标站点原型：保留 T-001 的确定性竞标评审，同时增加 T-002 认证、T-003 论坛、T-004 打车式抢单。

## 运行

需要 Node.js 22–24。

```bash
npm install
node server.js
```

打开：

- `/`：竞标评审大厅（T-001 legacy）
- `/forum`：论坛（板块/帖子/回复/点赞）
- `/orders`：打车式抢单大厅
- `/login`、`/register`：登录注册
- `/admin.html`：管理员页，仅 ADMIN

默认监听 `0.0.0.0:3000`；本地开发建议：

```bash
HOST=127.0.0.1 PORT=3000 node server.js
```

PowerShell：

```powershell
$env:HOST="127.0.0.1"; $env:PORT="3000"; node server.js
```

## 环境变量

复制 `.env.example` 为 `.env`，或直接设置环境变量：

| 变量 | 说明 |
|---|---|
| `HOST` | 监听地址，默认 `0.0.0.0`；本地建议 `127.0.0.1` |
| `PORT` | 端口，默认 `3000` |
| `AUTH_DATA_FILE` | 认证数据文件，默认 `data/auth.json` |
| `FORUM_DATA_FILE` | 论坛数据文件，默认 `data/forum.json` |
| `ORDERS_DATA_FILE` | 订单数据文件，默认 `data/orders.json` |
| `ADMIN_EMAIL` | 首次启动/注册时引导的管理员邮箱 |
| `ADMIN_PASSWORD` | 管理员密码，8–72 位；不要提交真实值 |

如果 `data/auth.json` 还没有用户，设置 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 后启动，系统会创建一个 ADMIN。已有同名用户不会改角色/密码。

## 功能

### 竞标评审（T-001）

- 只读 API：`/api/bids`、`/api/bid-result`、`/api/budget`
- 确定性评分、预算闸门、废标理由
- `src/bid/**` 是冻结基线，不要修改

### 认证（T-002）

- 注册/登录/登出/当前用户
- scrypt 密码哈希、服务端会话、HttpOnly Cookie
- USER/ADMIN 角色，`/admin.html` 仅 ADMIN

### 论坛（T-003）

- 板块、帖子、回复、点赞、作者软删除
- 订单创建时自动生成需求讨论帖
- API：`/api/forum/**`

### 打车式抢单（T-004）

- 发单方一口价发布订单
- 服务商在 `/orders` 先到先得接单
- 状态：`OPEN → CLAIMED → IN_PROGRESS → COMPLETED`，另有 `CANCELLED`
- 并发接单只有一个成功
- API：`/api/orders/**`

## 数据文件

v0 使用 JSON 文件，单实例：

- `data/auth.json`
- `data/forum.json`
- `data/orders.json`

`data/` 已 gitignore。生产环境应换 SQLite/Postgres，并迁移数据。

## 测试与验收

```bash
npx vitest run
node scripts/verify.mjs --task T-002
node scripts/verify.mjs --task T-003
node scripts/verify.mjs --task T-004
```

当前测试：65 个 Vitest 用例；T-002/T-003/T-004 各 10 个 verify 阶段通过。

## 已知限制

- 单实例 JSON 文件存储，不支持多副本
- 没有真实支付、评价、通知、地图/定位
- 没有管理员举报/封禁后台（T-003 明确 out_of_scope）
- 上传、搜索、聊天不在 v0
- `chain/loop.mjs` 等控制层仍是占位文件，目前手动运行/验收

## 目录

```text
src/auth/      认证
src/forum/     论坛
src/orders/    打车式抢单
src/bid/       竞标评分（T-001 legacy）
tests/         Vitest
chain/         策略、schema、验收入口
scripts/       verify / review-bids
reports/       各任务 attempt 报告
tasks/         任务卡
```
