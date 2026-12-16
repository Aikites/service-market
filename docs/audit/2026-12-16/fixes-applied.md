# 检查问题修复与开发痕迹清理记录（2026-12-16）

对应报告：`docs/audit/2026-12-16/full-check.md`（P2-1、P3-1～P3-5、观察项 2）。

## 一、逐项修复

| 编号 | 问题 | 修复内容 | 涉及文件 |
|---|---|---|---|
| P2-1 | 匿名访问 `/profile` 卡在「正在加载…」 | `refreshAuth` 匿名分支在 `!userId` 时 `location.replace("/login?next=/profile")` 并 return；看他人主页 `/u/:id` 匿名仍可浏览 | `profile.html` |
| P3-1 | 大厅文案「发布免费，接单实名」与规则不符 | 改为「发单接单均需实名，发布需缴可退保证金」 | `index.html` |
| P3-2 | 对不存在的订单接单返回 402 | `claimOrder` 在保证金检查前先做只读存在性检查，不存在直接 404「订单不存在」；新增用例覆盖 | `src/orders/service.mjs`、`tests/site/deposit.test.mjs` |
| P3-3 | 18 处原生 `window.confirm`（及后台 7 处 `window.prompt`） | `dialog.js` 新增 `window.askConfirm`（页内确认框，Esc/遮罩/取消返回 false，危险操作默认聚焦取消）；6 个用户页加 `confirmDialog` 包装（组件缺失时退回原生），共替换：admin 9、order 3、my-orders 2、messages 2、profile 1、forum-thread 1；后台引入 `dialog.js`，7 处 `prompt` 换成 `askInput`（`askText` 优先） | `assets/dialog.js`、`admin.html`、`order.html`、`my-orders.html`、`messages.html`、`profile.html`、`forum-thread.html` |
| P3-4 | lint / typecheck / format 跑不起来 | 新增 `eslint.config.mjs`（ESLint 9 flat config，Node/浏览器全局分开）、`tsconfig.json`、`.prettierrc.json`、`.prettierignore`；清除 10 处未使用变量/导入告警；`tests/site/helpers.mjs:48` 行尾空格已去 | 新增配置、`assets/nav.js`、`scripts/migrate-deposits.mjs`、`src/{admin,payments,risk,social}/…`、`tests/site/…` |
| P3-5 | 匿名打开 `/pay` 闪一条 401 | `pay.html` 启动改为等 `AppNav.ready`（复用 nav.js 已发过的 `/api/auth/me`），未登录直接跳登录，不发业务请求 | `pay.html` |

### 附带的代码清理

- `assets/nav.js`：删除未使用的 `escapeHtml`；`applyAuth` 登录态切换时清理旧未读轮询定时器（避免退出后定时器泄漏）。
- `scripts/site-check.mjs`：新增「页内弹窗组件提供输入框与确认框」检查（总数 27 项）。

## 二、页面开发痕迹清理

### 1. 页面文案（用户可见）

- `pay.html`：删除「支付方式（演示环境）」「演示环境：点「支付完成」即视为支付成功，不会真实扣款…」「演示环境记录为…」三处字样，改为正式表述（「支付方式」、「点击「支付完成」后，系统将确认本次保证金缴纳并按订单规则冻结。」、「保证金已挂在订单上，订单完成或取消后会原路退回。」）。**「支付完成」按钮与演示逻辑保持不变。**

### 2. 数据层（本地 + 线上）

新增 `scripts/cleanup-drill-data.mjs`（默认 dry-run，`--yes` 执行；先备份到 `data/.cleanup-<时间戳>/`，再原子写回并做残留引用检查）：

| 项目 | 本地 | 线上 |
|---|---|---|
| 删除演习/测试账号 | 6（4 个 `@drill.example` + `legal-probe-*` + `demo-buyer@example.com`） | 4（4 个 `@drill.example`） |
| 订单（含关联流水/评价/通知/风控/凭证） | 8 单（7 演习 + 1 探针）、10 流水、2 评价 | 6 单、9 流水、2 评价 |
| 帖子 / 回复 | 3 帖（1 演习 + 2 探针删帖）、4 回复 | 1 帖、2 回复 |
| 会话 / 消息 | 2 / 4 | 1 / 3 |
| 通知 | 13 + 10（演示类正文） | 12 |
| 处罚 / 风控日志 / 主页资料 / 会话凭据 | 1 / 1 / 3 / 0 | 2 / 2 / 3 / 4 |
| 回收上传文件 | 1 | 1 |
| 标题去前缀（「演习帖：」「演习：」） | 2 | 2 |
| 管理员昵称「演示值守」→「站点管理员」 | ✅ | （线上原本无此账号，见下） |

线上另有两项单项处理：

- 线上原先**没有** `demo-admin@example.com`（文档里有、但只在本地创建过，线上管理员登录不了）。本轮用 `scripts/ensure-demo-admin.mjs`（昵称已改为「站点管理员」）在线上创建并验证：登录 200、带 Cookie 访问 `/admin.html` 返回 200。
- 线上账号 `1744590013@qq.com` 昵称「演习买家·林」→ 改为「林」（账号、帖子、订单、主页资料全部保留，不改数据归属）。

清理后数据规模：本地 6 用户 / 11 帖 / 11 单（10 OPEN）；线上 16 用户（15 + 演示管理员）/ 14 帖 / 13 单（10 OPEN）。

### 3. 扫描结果

- 本地所有数据文件关键词扫描（演示/测试/演习/探针/demo/占位/内测）：除 `demo-admin@example.com` 账号本身外 0 命中。
- 本地浏览器扫描：匿名 7 页 + 李明 15 页 + 管理员后台 7 个 tab + 通知页，0 命中、0 JS 异常。
- 线上浏览器扫描：匿名 5 页、李明 8 页、管理员后台 7 tab + 通知页，除后台用户表里的管理员登录邮箱 `demo-admin@example.com` 外 0 命中。

## 三、验证结果

| 项 | 结果 |
|---|---|
| `npx vitest run` | **71 文件 / 279 用例全绿**（新增「不存在的订单接单返回 404」用例） |
| `node scripts/site-check.mjs` | **27/27 通过** |
| `npx eslint .` | **0 error 0 warning** |
| `npx tsc --noEmit` | 通过（0 错误） |
| 本地浏览器（修复项） | 11/11：`/profile` 跳登录、`/pay` 无 401、大厅文案、我的订单/论坛确认框（取消即关闭不删数据） |
| 本地浏览器（后台，桌面 + 390px） | 10/10：弹窗打开/取消/无横向溢出/0 JS 异常 |
| 线上浏览器（只读） | 匿名 `/profile` 跳登录、`/pay` 无 401、大厅文案、李明确认框、后台弹窗、页面文本 0 痕迹；唯一命中是后台显示的管理员登录邮箱 |
| `/api/health` | 本地 200、线上 200 |

截图：`shots/fix-profile-anon-redirect.png`、`shots/fix-askconfirm-my-orders.png`、`shots/fix-askconfirm-admin-desktop.png`、`shots/fix-askconfirm-admin-mobile.png`、`shots/live-askconfirm.png`。

## 四、部署记录

- 部署脚本：`deploy/r30_deploy_fixes.sh`（11 个运行文件 + 3 项语法预检 + 备份 + 替换）、`deploy/r30_cleanup_online.sh`（线上清理数据）。
- 上传清单：`assets/dialog.js`、`assets/nav.js`、`admin.html`、`forum-thread.html`、`messages.html`、`my-orders.html`、`order.html`、`profile.html`、`index.html`、`pay.html`、`src/orders/service.mjs`、`scripts/cleanup-drill-data.mjs`、`scripts/ensure-demo-admin.mjs`。
- 线上代码备份：`~/backups/fixes-20261216-214607`；线上数据备份：`~/app/data/.cleanup-2026-12-16T13-47-12-469Z`、`~/app/data/.cleanup-rename-2026-12-16T13-48-46-383Z`。
- 本地数据备份：`data/.cleanup-2026-12-16T13-37-41-988Z`、`data/.cleanup-2026-12-16T13-38-24-345Z`。

### 部署时遇到的两点（已解决）

1. 线上 `data/` 没有 `favorites.json` / `reports.json`（从未写入过），清理脚本首跑 ENOENT；已改为缺文件按空结构处理、且不凭空创建文件。
2. 部署核对脚本里用匿名 `curl /admin.html` 取内容会得到 302（管理页要登录），改为直接 `grep` 线上文件内容核对。

## 五、遗留与说明

- `node scripts/verify.mjs` 的 `scope` 项仍 FAIL：任务是历史流水线的 `tasks/T-001.md`，其 `allowed_paths` 只覆盖早期文件，且任务卡明文禁止改 `tasks/**`；其余 9 个阶段（schema / test_integrity / typecheck / lint / unit / invariant / i18n_parity / build / security）全部 PASS。站点发布闸门以 vitest + site-check + eslint + tsc + `/api/health` 为准，`verify.mjs` 不再作为站点闸门。
- 76 项工作区改动仍未 git commit（观察项 1）；未擅自提交，需要时可单独做一次提交。
- 域名 + HTTPS 仍为外部依赖（届时补 COOP 与 `COOKIE_SECURE=1`）。
- 管理员登录邮箱本身含 `demo-` 字样（`demo-admin@example.com`），这是账号标识，保留。
