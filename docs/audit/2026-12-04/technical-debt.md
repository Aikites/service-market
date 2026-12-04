# 技术债与结构问题

## 1. 存储层

所有业务数据仍是 JSON 文件：

- `data/auth.json`
- `data/forum.json`
- `data/orders.json`
- `data/messages.json`
- `data/reviews.json`

每个 store 自己做 `tmp + rename` 和进程内写队列。单进程下可用，但不是数据库：

- 没有跨进程锁
- 没有事务
- 没有索引
- 没有迁移/备份
- 数据量大时全量读写

**建议**：先加 `scripts/backup.mjs`，再迁移 SQLite；迁移时保持 service 接口不变。

## 2. 前端结构

页面是 13 个独立 HTML + 内联 JS/CSS：

- `index.html`（发单广场）
- `forum*.html`
- `orders-new.html`、`order.html`
- `my-orders.html`
- `messages.html`
- `admin.html`
- 登录注册

问题：

- 导航/样式/认证状态在每个页面重复
- 改一个导航要改 10+ 个文件
- 没有组件化，XSS 防护靠每个页面自己 `escapeHtml`
- 没有浏览器 E2E

**建议**：至少抽一个公共 `nav.js`/`ui.css`；或迁移 Next.js/React。

## 3. 旧的竞标系统

`src/bid/**`、`tests/bid/**`、`bids/T-001/**`、`/api/bids`、`/api/bid-result`、`/api/budget` 仍保留。

现状：

- 页面已经不再主推
- 但测试仍在跑
- README 仍保留 legacy 说明
- `scripts/verify` 的 T-001 报告仍引用它

**建议**：确认不再需要后，移到 `legacy/` 或删除；如果保留，明确「只用于历史评分展示」。

## 4. 任务链控制层

`chain/` 下 `loop.mjs`、`run.mjs`、`state.mjs`、`git.mjs`、`providers.mjs`、`report.mjs` 都是 0 字节；`chain/state.json` 也是 0 字节。

现状：

- 任务卡/verify 脚本可用
- 但自动编排、状态机、模型调用、评审报告生成不可用
- README 已说明手动运行

**建议**：要么补齐控制层，要么删掉空文件，避免误以为能 `node chain/loop.mjs`。

## 5. 新功能没有正式任务卡

T-002/T-003/T-004 有 13 字段任务卡；私信、评价、管理员、分类搜索是直接迭代出来的，没有对应任务卡。

**建议**：补 T-005（评价/信用）、T-006（私信）、T-007（管理员/审计）卡，保持链上可追溯。

## 6. 依赖与运行

- `package.json` 有 `start`、`test`、`verify`，但没有 `build`
- 没有 lockfile（.gitignore 忽略 package-lock）
- `node_modules` 本地可能是临时链接
- README 用 `npm install`，但 `packageManager` 写的是 pnpm 9

**建议**：统一包管理器；提交 lockfile；CI 用 `npm ci`/`pnpm install --frozen-lockfile`。
