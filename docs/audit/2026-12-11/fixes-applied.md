# 全站问题修复记录（2026-12-11）

对应报告：`docs/audit/2026-12-11/full-site-test.md`
范围：P1 1 项、P2 7 项、P3 7 项，全部处理。

---

## P1 — 影响核心流程

### 1. 确认完成后评价表单不出现
- **改法**：`order.html` 的 `act()` 成功后由「合并 order + render」改为 `await load()`，连带刷新 `reviewState`。
- **效果**：点「确认完成」后评价表单立刻出现，不用再 F5。
- **验证**：浏览器实测点击后 `#review-form` 立即存在；`tests/site/reviews.test.mjs` 仍全绿。

## P2 — 体验与一致性

### 2. 用户 / 板块不存在时停在骨架屏
- `profile.html`：404 分支抛带 `profileMissing` 的错误，整页隐藏 `.hero` 与 `.layout`，显示「没有找到这个用户 + 返回论坛 / 去发单广场」空状态；`document.title` 同步。
- `forum-board.html`：板块不存在时隐藏标题、搜索框、列表与分页，显示「这个板块不存在 + 返回论坛」，且不再发多余的列表请求。

### 3. 非法 / 不存在的订单 id
- `order.html` 把 400 与 404 统一映射为「订单不存在或已失效」，不再显示「订单 id 不合法」这类接口文案，并给出「返回发单广场 / 我的发单」两个出口。

### 4. 匿名看到「实名后接单」
- 三分支：未登录「登录后接单」、已登录未实名「实名后接单」、已实名「接单」。

### 5. 匿名页面必然 401
- 服务端：`GET /api/auth/me` 在**没带会话 Cookie**时返回 `200 { user: null }`；带了 Cookie 但过期/吊销/封禁仍返回 401（保留「会话失效」信号）。
- 前端：`nav.js` 只发一次 `/api/auth/me`，结果写到 `documentElement.dataset.auth` 并以 `window.AppNav.ready` 暴露；`notify.js` 等它确认已登录才启动轮询，匿名不再拉 `/api/notifications`。
- 效果：匿名打开任意页面，控制台 0 条 401；每页少 1–2 次请求。

### 6. 改密与自助注销
- 新增 `POST /api/auth/change-password`：旧密码校验（失败限流 5 次/10 分钟）、弱口令与「新旧相同」拦截、改完吊销全部会话并给当前设备换新会话。
- 新增 `POST /api/auth/deletion-request` / `deletion-cancel`：密码确认 → 30 天冷静期 → 通知全部管理员；期间可撤销。`/api/auth/me` 返回 `deletionScheduledAt`。
- `profile.html` 新增「账号安全」面板（仅本人可见）：改密表单 + 注销申请/撤销。

### 7. 举报只覆盖帖子和私信
- `reports` 新增 `ORDER` 类型（service/store/admin 全链路放通，后台列表显示「订单」并可跳转订单页）。
- 订单详情页加「举报此单」（`POST /api/orders/:id/report`，上下文快照标题/双方昵称）。
- 个人主页加「举报」按钮，复用 `USER` 举报接口。

### 8. 收藏
- 新模块 `src/favorites/*`：`GET /api/favorites`、`/api/favorites/ids`、`POST /api/favorites`、`DELETE /api/favorites/:kind/:targetId`；每人上限 200，重复收藏幂等。
- 大厅卡片、帖子页各加收藏按钮；新增 `/favorites`「我的收藏」页（全部 / 订单 / 帖子），删除后的目标仍保留并标记「已删除」，可手动移除。
- 导航「我的」分组加「我的收藏」。

## P3 — 小问题与技术债

| # | 处理 |
| --- | --- |
| 9 | 403 页补 `viewport` 与 `color-scheme` |
| 10 | `sendFile()` 的 HEAD/GET 都补 `Content-Length`（gzip 时为压缩后长度） |
| 11 | 新增 `Permissions-Policy`（关闭摄像头/麦克风/定位/支付/USB）。COOP 暂不加：纯 HTTP 下浏览器会忽略并在每页打警告，等 HTTPS 上线再补 |
| 12 | 注册必须 `acceptTerms === true`，省略字段不再放行；测试与巡检脚本同步带上该字段 |
| 13 | 新增 `assets/dialog.js` 页内输入框，替换订单取消/退出、我的发单取消/退出/申诉、帖子举报、私信举报、主页举报的原生 `prompt` |
| 14 | 论坛搜索词写入 `?q=`，带 `?q=` 打开时按该词搜索，结果页可刷新/分享 |
| 15 | 后台 8 处、个人主页 3 处、私信页 2 处控件补 `aria-label` |

---

## 顺带修掉的一个隐患
`src/reports/store.mjs` 的归一化只认 `THREAD` / `USER`，新增的 `ORDER` 举报会在写盘时被静默丢弃（表现为「重复举报永远不冲突」）。已把 `ORDER` 加入白名单——否则后台永远收不到订单举报。

## 验证
| 项 | 结果 |
| --- | --- |
| `npx vitest run` | 70 文件 / 265 用例 全通过（新增 `favorites`、`account-security`、订单举报用例） |
| `node scripts/site-check.mjs` | 26/26 通过（新增「收藏订单：加、查、删」与 `dialog.js` 资源检查） |
| 浏览器实测（独立临时实例） | 收藏加/查/删、帖子收藏、我的收藏页、改密、注销面板、订单举报按钮、三类异常页均正常；匿名页面 0 条 401；0 JS 异常 |
| 匿名 `/api/auth/me` | 200 + `user:null`；带失效 Cookie 仍 401 |

## 未做（仍在 v32 及以后）
- 注销到期后的自动清理任务（当前由管理员在后台按申请处理，页面已提示）。
- 邮箱强制验证、未成年人拦截、文档（PDF/Word）上传。
- 收藏排序/分组、收藏夹命名等增强。
