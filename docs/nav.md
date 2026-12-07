# 全站左侧导航（v28）

以前每个页面各写一份顶栏：链接集合不一样（有的没有「动态」，有的没有「私信」）、
登录态各管各的（`#who` / `#auth-user` / `#nav-logout` 三套命名）、手机端靠横向滚动。
v28 把它收成一份共享组件，功能入口全部搬到左边。

## 用法

页面里只要两行：

```html
<link rel="stylesheet" href="/assets/nav.css" />
<script src="/assets/nav.js" defer></script>
```

- `nav.js` 必须排在 `assets/notify.js` 之前（两者都是 `defer`，按文档顺序执行），
  它会在 `<body>` 最前面插入侧栏，并把通知铃铛的挂载点一起放好；
- 静态资源走 `server.js` 的 `/assets/` 白名单，新增文件要同步白名单与 `scripts/site-check.mjs`。

## 菜单结构

| 分组 | 入口 | 路径 |
| --- | --- | --- |
| 广场 | 发单广场 / 发布订单 / 我的发单 | `/hall`、`/orders/new`、`/my-orders` |
| 社区 | 论坛 / 发帖 / 动态 / 私信 | `/forum`、`/forum/new`、`/feed`、`/messages` |
| 我的 | 我的主页 / 管理台（仅管理员） | `/profile`、`/admin.html` |

活跃项由 `activeKey()` 按路径判定：`/` 与 `/forum*` → 论坛（根路径服务的就是论坛首页），
`/forum/new*` → 发帖，`/hall` → 发单广场，订单详情（`/orders/<id>`）与他人主页（`/u/<id>`）不抢高亮，
避免让人以为自己在那一页。

## 行为

- **登录态**：`nav.js` 请求一次 `/api/auth/me`，渲染用户卡（昵称首字母头像、实名/角色）与退出按钮；
  未登录显示「登录 / 注册」。退出走 `POST /api/auth/logout` 后回首页。
  页面脚本不再需要管 `#who`、`#auth-*`、`#nav-logout`。
- **通知**：铃铛挂载点写在侧栏底部，`notify.js` 原样接管；桌面打开时弹层向上展开、贴着侧栏宽度，不会被裁掉。
- **私信未读**：`/api/messages/unread` 拉一次 + 每分钟一次（私信页自身在轮询，跳过），
  切回标签页时再刷一次；数字显示在「私信」右侧。
- **折叠**：桌面可折成 76px 图标条，状态存 `localStorage.appnav.collapsed`，折叠时用原生 `title` 补名称。
- **移动端（≤900px）**：顶部 56px 条（菜单键 + 站名 + 登录/头像），侧栏变抽屉，
  支持遮罩点击、`Esc`、抽屉内 ×、点链接自动收起，打开时锁滚动。

## 页面侧要遵守的约定

- 不要再写 `.nav` / `.top` 顶栏，也不要自建登录态展示；
- 需要「发帖带上当前板块」时改 `#nav-new` 的 `href`（`forum-board.html` 即如此），
  `id` 由组件提供，页面脚本里赋值前建议判空；
- 页面自己的样式表保持原样即可，组件类名统一 `appnav-` 前缀，不会和 `.button`、`.panel` 撞车。

## 顺手修掉的两个老问题

- `order.html` 有转发插槽但没引 `assets/share.js`，订单详情一直没有转发按钮；
- `orders-new.html` 用了 `hidden` 类却没定义 `.hidden`，实名提示未触发时仍渲染一条空虚线框。
