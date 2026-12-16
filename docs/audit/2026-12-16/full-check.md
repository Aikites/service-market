# 全站功能 · 代码 · 前后端检查报告

| 项 | 内容 |
|---|---|
| 检查日期 | 2026-12-16 |
| 检查对象 | 本地实例 `http://127.0.0.1:3000`（当前代码）+ 线上 `http://175.24.207.162:9022`（只读比对） |
| 结论 | **无阻断性问题；发现 1 个 P2 真实缺陷、5 个 P3 小问题、4 条观察项** |
| 证据 | 页面实拍 51 张在 `docs/audit/2026-12-16/shots/` |
| 修复状态 | **已将 P2-1、P3-1～P3-5 全部修复并上线**，另清理了页面与数据中的开发痕迹，详见 `fixes-applied.md` |

---

## 一、总览

| 检查层 | 方法 / 工具 | 规模 | 结果 |
|---|---|---|---|
| 单元与站点测试 | `npx vitest run` | 71 文件 / 278 用例 | ✅ 全绿（99s） |
| 端到端巡检 | `node scripts/site-check.mjs` | 26 项 | ✅ 26/26 |
| 浏览器走查 | Playwright，三身份（匿名 / 李明 / 管理员） | 51 次页面加载 | ✅ 无 JS 异常、无横向溢出；仅 404 页本身按预期 404 |
| 异常 / 越权页面 | Playwright | 6 条路径 | ✅ 不存在订单/用户/帖子均有空状态；普通用户进后台显示 403 |
| 匿名访问受限页 | Playwright | 9 个页面 | ⚠️ 8 个跳登录正常；**`/profile` 卡在「正在加载…」** |
| API 权限矩阵 | 匿名 / 普通用户 / 管理员 三身份直打 | 24 条 | ✅ 无越权；3 条探测偏差已逐条判定（见 §四） |
| 站内死链 | 三身份渲染后的 DOM 链接去重后逐条请求 | 50 条唯一内链 | ✅ 0 死链 |
| 移动端 390px | Playwright | 18 个页面 | ✅ 0 横向溢出 |
| 静态与结构扫描 | 自写脚本读全部 HTML / JS | 21 页 + 4 个 assets | ✅ lang / viewport / title 齐全，23 个脚本块语法 0 错，无空链接、无内联事件 |
| 数据一致性 | 自写脚本对 13 份数据做引用与对账 | 19 订单 / 21 流水 / 14 帖 / 14 回复 / 34 通知 / 12 用户 | ✅ 0 问题 |
| 安全头与敏感路径 | curl 响应头 + 直接探测 | 6 个头 / 9 个路径 | ✅ 5 个头在（COOP 已知缺失）；9 个敏感路径全部 404 |
| 本地 ↔ 线上一致性 | 页面 HTML sha256 比对 | 7 个路径 | ✅ 完全一致（含 `/profile`） |

说明：本轮开始时本地 3000 实例是停的（`000`），已用 `node server.js` 重新拉起后检查；线上 200 正常。

---

## 二、明细结果

### 1. 自动化基线

- `vitest`：71 文件 / 278 用例全部通过，覆盖认证、实名、订单状态机、保证金（缴 / 退 / 没收 / 抢单冲突退款 / 超时关闭）、论坛、评价、私信、收藏、举报、通知、分享、上传、风控、备份与数据工具。
- `site-check` 26 项全部通过：页面路由、注册登录、实名门禁、邮箱验证、匿名字段脱敏、主页装扮、上传与 EXIF 剥离、发单带图、收藏、转发去重、服务凭证、论坛、置顶、后台三态权限、通知、CSRF、敏感词、删单回收。

### 2. 浏览器走查（21 页面 × 三身份）

- 页面：`/login`、`/register`、`/terms`、`/privacy`、`/forgot-password`、`/`（论坛）、`/hall`、`/forum`、`/forum/new`、板块页、帖子页、用户主页、`/feed`、`/orders/new`、进行中订单、已完成订单、`/my-orders`、`/favorites`、`/messages`、`/pay`、`/profile`、`/admin.html`、404 页。
- 结果：除 404 页自身按预期返回 404 外，**没有控制台错误、没有页面 JS 异常、没有 4xx/5xx 资源请求、没有「undefined / NaN / 加载失败」文案、没有横向溢出**。
- 关键页面内容正常：大厅 1946 字、订单详情 413 字、已完成订单带评价区、后台 7 个 tab 正常渲染、支付页对已缴订单正确显示「发布保证金已缴纳」。

### 3. 数据一致性（只读核对）

| 检查项 | 结果 |
|---|---|
| 订单状态合法、买卖双方存在于用户表、状态与 `providerId`/`completedAt` 自洽 | ✅ 无异常 |
| `priceCents` 正整数、`depositCents` ≥ 1000 分（10 元） | ✅ 全部满足 |
| 保证金状态与 `payments.json` 流水对应（无「已缴却无流水」、无同单同角色多条已支付） | ✅ 无异常 |
| 收藏引用与重复、通知 userId、帖子/回复作者与板块、举报 kind、会话 peerId | ✅ 无异常 |
| 历史订单的保证金展示 | ✅ 迁移的老单在 API 层合成 `buyerDeposit = PAID`（`paidAt` 为迁移时间），展示正常 |

当前数据量：用户 12、订单 19（OPEN 10 / CANCELLED 7 / IN_PROGRESS 1 / COMPLETED 1）、支付流水 21、帖子 14、回复 14、通知 34、收藏 0、举报 0。

### 4. 安全头与敏感路径

- 已有：`Content-Security-Policy`、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`。
- 缺失：`Cross-Origin-Opener-Policy`（纯 HTTP 下浏览器忽略且刷警告，按之前决定等 HTTPS 再补，**已知项**）。
- 敏感路径 `/data/auth.json`、`/server.js`、`/src/auth/store.mjs`、`/.git/config`、`/package.json`、`/backups/`、`/data/orders.json`、`/docs/runbook.md`、`/tests/site/helpers.mjs` 全部 404，无源码/数据泄露。
- 静态资源 `nav.js` 返回 `text/javascript`、`nosniff`、`no-cache`；HTML 同样 `no-cache`、带 `Content-Length`。
- 开放重定向：`login.html` 的 `safeNext` 只允许站内路径，`//`、反斜杠、控制字符均被拒。

### 5. 前端渲染转义抽查

`messages.html`（会话列表、消息体）、`index.html`（大厅卡片）、`order.html`、`my-orders.html` 等 `innerHTML` 模板中用户可控字段（标题、描述、地点、昵称、消息体、时间）均经过 `escapeHtml`；未发现裸拼用户数据。

---

## 三、问题清单

### P2-1　匿名访问 `/profile` 卡在「正在加载…」（真实缺陷）

- **现象**：未登录点导航「我的主页」→ `/profile` 页面停在「正在加载…」+ 0 统计，永不跳转，也不显示空状态；仅页面底部有一行 `#message`「请先登录后查看自己的主页。」，首屏看不到。
- **根因**：`profile.html` 的 `refreshAuth()` 匿名分支只 `me = null; setMessage(...)`，没有跳转；同时 `userId` 为空导致后续 `loadProfile()` 被跳过，`<h1 id="name">正在加载…</h1>` 永远不会被替换。
- **对照**：`/my-orders`、`/favorites`、`/messages`、`/feed`、`/orders/new`、`/forum/new`、`/admin.html` 匿名访问都会跳到 `/login?next=...`，只有 `/profile` 是例外。
- **影响**：所有匿名访客（导航栏对匿名也显示「我的主页」）都能复现。线上 `profile.html` 与本地哈希一致（`952001c96f0b`），**线上同样存在**。
- **建议修复**（`profile.html` `refreshAuth` catch 分支）：

```js
} catch {
  me = null;
  if (!userId) {
    window.location.replace("/login?next=" + encodeURIComponent("/profile"));
    return;
  }
}
```

  注意：`/u/:id`（看他人主页）匿名仍应可看，所以只能在 `!userId` 时跳。

### P3-1　大厅文案与现行规则不一致

- `/hall` hero 写着「…一口价、先到先得，**发布免费，接单实名**」。
- 现行规则：`REALNAME_REQUIRED` 默认开，**发单与接单都要实名**；发单还要先缴 **发布保证金（≥ ¥10）**。
- 线上同一份 `index.html`，文案同样存在。建议改为「发单接单均需实名，发布需缴可退保证金」。

### P3-2　对不存在的订单点接单返回 402 而不是 404

- `POST /api/orders/ord_not_exist/claim`（已登录、已实名）返回 `402`「接单前需先缴纳接单保证金…」，而不是「订单不存在」。
- 原因：`claimOrder` 先查接单保证金（写锁之前，为了抢单窗口不加锁），再 `findOrder`。
- 影响很小：正常入口只对 `OPEN` 订单显示接单按钮，只有手改 URL / 订单刚被删的极短窗口会看到。前端拿到 402 会把人导去支付页，支付页再报订单不存在，多绕一步。
- 建议：402 之前先做一次只读存在性检查（或前端遇 402 跳转前先确认订单仍在）。

### P3-3　18 处原生 `window.confirm` 仍在用（上轮遗留未修）

- 分布：`admin.html` 9、`order.html` 3、`my-orders.html` 2、`messages.html` 2、`profile.html` 1、`forum-thread.html` 1。
- 站内其它弹窗已换成自定义 `assets/dialog.js`；原生确认框在部分内嵌浏览器/WebView 会被静默拦截，表现为「点了没反应」。
- 建议：`dialog.js` 增加 `askConfirm`，逐页替换；桌面浏览器不受影响。

### P3-4　`package.json` 里的 lint / typecheck / format 脚本跑不起来

- `npx eslint .` 失败：缺 `eslint.config.*`（ESLint 9 不再读 `.eslintrc`）。
- `npx tsc --noEmit` 只打印帮助：缺 `tsconfig.json`。
- 缺 prettier 配置（`format` / `format:check` 同样无配置可依）。
- `node scripts/verify.mjs` 结果 **FAILED**：`scope.allowed_paths` 把 v32 新增/修改的 25 个文件判为越界（任务卡 `tasks/T-00x.md` 的允许路径是早期范围，没随站点更新）；`lint.whitespace` 报 `tests/site/helpers.mjs:48` 行尾多一个空格。这两项属于**遗留流水线的范围配置**，不是站点功能问题，但说明 `verify` 已不再能当发布闸门用。

### P3-5　匿名打开 `/pay` 跳登录前会闪一条 401

- 匿名访问 `/pay?order=...` 最终正确跳转到 `/login?next=...`，但页面脚本在跳转前先请求了一次 `/api/auth/me` 或 summary，控制台留下 1 条 `401 Unauthorized` 资源错误（走查 9 个受限页里只有 `/pay` 有这条噪音）。
- 建议：`pay.html` 启动时先读 `AppNav.currentUser()` / `AppNav.ready`，未登录直接跳，不发业务请求。

---

## 四、API 权限矩阵偏差判定（3 条均非越权）

| 探测 | 结果 | 判定 |
|---|---|---|
| `DELETE /api/favorites/ORDER/ord_not_exist`（用户 / 管理员） | `200` | 幂等删除：目标不在收藏里也返回成功。**不算缺陷**，可选改成 404 |
| `GET /api/payments/summary?orderId=<他人订单>&role=BUYER`（管理员） | `403` | 正确：管理员不是订单相关方，无权看他人保证金汇总 |
| `POST /api/orders/ord_not_exist/claim`（用户） | `402` | 见 P3-2 |

其余 21 条全部符合预期：匿名对 `/api/favorites`、`/api/payments/*`、`/api/messages/*`、`/api/notifications`、`/api/profile/*`、`/api/admin/*` 均 401；普通用户对全部 `/api/admin/*` 均 403；匿名对 `/api/budget`、`/api/bids`、`/api/bid-result` 均 401（普通用户 403）；匿名 `POST /api/orders`、`claim`、`change-password` 均 401。

---

## 五、观察项（不急，供决策）

1. **71 个文件改动未提交**（`git status`：admin.html、server.js、src/orders/*、src/payments 相关、多个测试等）。代码已在本地与线上运行，但版本库还停在 v29 的提交。建议做一次提交，否则后续回溯困难。
2. **演示 / 测试残留账号**：12 个用户里包括 `demo-buyer@example.com`、`buyer2@drill.example` 等 4 个演习账号、`legal-probe-*@example.com`、`demo-admin@example.com`。演示需要 demo-admin 与四个演示账号，其余是否清理由你定。
3. **COOP 缺失**：等域名 + HTTPS 后补，并与 `COOKIE_SECURE=1` 一起上。
4. **`/login` 已登录访问仍显示登录表单**：不拦、可切换账号，不视为问题，仅记录行为。

---

## 六、建议处理顺序

| 顺序 | 项 | 工作量 | 说明 |
|---|---|---|---|
| 1 | P2-1 `/profile` 匿名跳转 | 改 4 行 | 唯一影响真实用户的缺陷，线上同现 |
| 2 | P3-1 大厅文案 | 改 1 行 | 避免演示时被问「不是说要缴保证金吗」 |
| 3 | P3-4 lint 行尾空格 + 补 `eslint.config.mjs` / `tsconfig.json` | 半小时内 | 让 `lint` / `typecheck` 真能跑 |
| 4 | P3-5 `/pay` 匿名 401 噪音 | 改几行 | 控制台干净 |
| 5 | P3-3 18 处 confirm 换 `askConfirm` | 半天 | 上轮遗留，影响内嵌浏览器 |
| 6 | P3-2 claim 顺序 | 小 | 边界体验 |
| 7 | 观察 1 提交代码、观察 2 清理测试账号 | 小 | 随下次发布一起 |

---

## 附：判定无问题的易误报项

- `admin.html` 引用 `/favicon.svg` 磁盘上没有该文件——实际由 `server.js` 动态返回 200（`image/svg+xml`），不是死资源。
- 静态扫描报的 13 个「前端 API 缺失」——全部是 `"/api/x/" + id` 拼接被正则截断所致，已逐个核对真实接口存在且可用（如 `/api/admin/reports/:id/handle`、`/api/favorites/:kind/:targetId`、`/api/payments/:id/confirm`、`/api/users/:id/profile`）。
- `/messages` 的 `#block-btn` 空按钮、`/profile` 两个隐藏 `input[type=file]` 缺标签——前者 `hidden` 由 JS 填文案，后者由可见按钮触发，均非无障碍缺陷。
- 匿名访问 `/profile` 卡住期间没有 JS 异常、没有 4xx 请求——纯粹是流程走不到渲染那一步，更容易被当成「加载慢」。
