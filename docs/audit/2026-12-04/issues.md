# 问题清单

## P0 · 数据可靠性与可复现性

### AUD-001 单实例 JSON 文件存储

- **证据**：`data/auth.json`、`data/forum.json`、`data/orders.json`、`data/messages.json`、`data/reviews.json`
- **实现**：每个 store 用 `tmp + rename` 和进程内 Promise 队列，单进程安全
- **问题**：多进程/多实例会互相覆盖；没有事务、备份、迁移、索引
- **影响**：用户量上来或部署多副本时可能丢数据；无法做可靠恢复
- **建议**：迁移到 SQLite（Node `node:sqlite`）或 Postgres；先做备份/导出脚本
- **状态**：未解决

### AUD-002 没有 seed / 演示数据脚本

- **证据**：`data/` 被 gitignore；新环境启动后用户/订单/帖子为空
- **问题**：换机器、清空 data、CI 演示都要手动注册和造数据；管理员依赖 `ADMIN_EMAIL`/`ADMIN_PASSWORD`
- **影响**：毕业答辩/演示不可复现；新同学拉仓库后看不到内容
- **建议**：新增 `scripts/seed.mjs`，生成演示用户（买家/服务商）、3 个板块、1 个订单、1 条讨论帖、1 条评价，可重复执行
- **状态**：已解决（`scripts/seed.mjs`，`npm run seed -- --yes`；实际生成 2 账号 + 5 订单 + 帖子/回复/私信/双向评价，按 email 与标题幂等）

## P1 · 测试、环境、自动化

### AUD-003 `.env.example` 缺少私信/评价数据文件变量

- **证据**：`README.md` 列了 `MESSAGES_DATA_FILE`、`REVIEWS_DATA_FILE`，但 `.env.example` 只有 AUTH/FORUM/ORDERS
- **影响**：自定义数据目录时容易漏配；默认值仍可用，所以不是阻断
- **建议**：补两行示例
- **状态**：已解决（`.env.example` 已补 `MESSAGES_DATA_FILE`、`REVIEWS_DATA_FILE`）

### AUD-004 新功能测试有缺口

已有 81 个测试，但以下路径没有覆盖：

- `PATCH /api/orders/:id`（编辑订单）
- `DELETE /api/orders/:id`（删除订单）
- `PATCH /api/admin/users/:id`（改角色、最后一个管理员保护、不能改自己）
- `DELETE /api/admin/threads/:id`（管理员软删除帖子）
- 私信：空正文、超长正文、给不存在用户发
- 评价：非参与方评价、未完成订单评价（部分覆盖）、评分越界

- **影响**：接口回归时容易悄悄坏掉
- **建议**：按 [test-coverage.md](test-coverage.md) 补齐
- **状态**：未解决

### AUD-005 没有浏览器 E2E

- **证据**：`tests/` 只有 Vitest + HTTP；没有 Playwright/Cypress
- **影响**：导航、按钮、登录态、页面渲染错误不会被 CI 捕获
- **建议**：加 3 条 Playwright：论坛发帖、发单→接单→完成、我的发单编辑/取消
- **状态**：未解决

### AUD-006 `chain/**` 控制层为空

- **证据**：`chain/loop.mjs`、`run.mjs`、`state.mjs`、`git.mjs`、`providers.mjs`、`report.mjs` 都是 0 字节；`chain/state.json` 0 字节
- **影响**：不能自动跑任务链，只能手工执行 Cline/verify；任务状态不可追踪
- **建议**：要么补齐控制层，要么在 README 明确「本仓库不提供自动链」
- **状态**：已解决（删除 6 个 0 字节模块；`chain/loop.mjs` 改为说明 + 退出码 1；README「已知限制」写明不提供自动任务链；`chain/{plan,build,i18n,review,state,approve,reject,resume,cost}` 脚本一并移除）

### AUD-007 T-001 legacy 仍保留

- **证据**：`src/bid/**`、`tests/bid/**`、`bids/T-001/**`、`/api/bids`、`/api/bid-result`、`/api/budget`
- **问题**：页面已不再主推，但仍占维护面积；README 还保留 legacy 说明
- **影响**：新人不知道哪套是主流程；测试仍跑旧评分
- **建议**：确认不再需要后，移到 `legacy/` 或删除；至少从 README 和导航中彻底隐藏
- **状态**：待决策

## P2 · 安全 / 运维 / 体验

### AUD-008 错误响应可能泄漏内部信息

- **证据**：`server.js` 的 legacy catch 仍返回 `error.message`；部分路由已有通用错误，但不统一
- **影响**：文件路径/内部异常可能暴露给客户端
- **建议**：统一 `{ ok:false, error:'服务暂时不可用' }`，内部 `console.error`
- **状态**：已解决（`server.js` 两处兜底 catch 改为通用文案并记录堆栈；legacy 竞标接口数据缺失时固定返回 503，不再透出路径）

### AUD-009 管理员操作没有 AuditLog

- **证据**：改角色、删帖、管理员删除没有审计记录
- **影响**：出问题无法追溯是谁操作的
- **建议**：增加 `data/audit.json` 或 `AuditLog` 表，记录 actor/action/target/time
- **状态**：未解决

### AUD-010 私信没有限流/防刷

- **证据**：`POST /api/messages/with/:peerId` 无频率限制
- **影响**：可被脚本刷屏；单实例内存限流即可先顶
- **建议**：按 userId + peerId 加每分钟上限；记录失败/空消息
- **状态**：已解决（`src/messages/ratelimit.mjs`：5 秒 5 条 / 60 秒 30 条，超限 429 + `Retry-After`；非法请求不占配额）

### AUD-011 没有备份/恢复/迁移流程

- **证据**：只依赖 `data/*.json`；没有备份脚本或导出
- **影响**：磁盘损坏/误删后无法恢复
- **建议**：`scripts/backup.mjs` 打包 data + 时间戳；README 写恢复步骤
- **状态**：已解决（`npm run backup`，tar.gz + manifest/sha256，默认保留 10 份；`backups/` 已 gitignore；README 有恢复步骤）

### AUD-012 没有部署/CI 说明

- **证据**：没有 `Dockerfile`、CI workflow 可执行说明；README 只写本地 `node server.js`
- **影响**：老师/评审无法复现线上演示
- **建议**：补 Dockerfile 或 systemd/PM2 说明；CI 至少跑 `npm test`
- **状态**：未解决

## 已修复/已优化（本次迭代）

- `/orders` 与 `/hall` 重复：`/orders` 302 到 `/hall`，删除 `orders.html`
- 导航重复「抢单大厅」入口：已清理
- 404 页重复「发单广场」链接：已去重
- README 页面/功能/测试数：已更新
- 默认 `HOST`：从 `0.0.0.0` 改为 `127.0.0.1`
- 私信/管理员/评价测试：已补，81 个测试通过

### v12（P1–P4 与 P2/P3 第 5–10 项）

- `admin.html` 调用未定义 `loadLegacyStats()` 导致后台假报「网络异常」：已移除
- 私信零限流：见 AUD-010
- `/api/budget`、`/api/bids`、`/api/bid-result` 匿名可读：改为仅管理员（401/403）
- 订单改标题后讨论帖不同步：`syncThreadForOrder()` 按标题/描述/分类/地点/预算变化同步
- 写接口同源校验：缺 `Origin` 时用 `Sec-Fetch-Site: cross-site` 兜底拒绝，并补 5 条测试
- `data/forum.json` 清理了一条软删除的乱码孤儿帖 `订单讨论：???????`（先备份 `backups/data-20261204-234439.tar.gz`）
- 测试：81 → 93 个用例（新增同源 5、旧接口鉴权/私信限流/标题同步/数据工具/chain 入口）
