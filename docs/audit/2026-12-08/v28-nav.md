# v28：全站左侧导航（2026-12-08 00:51 上线）

## 一句话

12 个页面各自的顶栏收成一份共享侧栏（`assets/nav.js` + `assets/nav.css`），
功能入口只有一处维护；桌面固定侧栏可折成 76px 图标条，手机变顶栏 + 抽屉。

## 改了什么

| 文件 | 变化 |
| --- | --- |
| `assets/nav.js`（新） | 渲染侧栏/顶栏、当前页高亮、登录态、退出、私信未读、折叠记忆、抽屉交互 |
| `assets/nav.css`（新） | 全部 `appnav-` 前缀样式，颜色取页面已有的 CSS 变量，缺失时有深色回落 |
| 12 个页面 | 删掉各自 `<nav class="nav">` / `<div class="top">` 与 `.nav` 样式；改为引两个共享资源 |
| 页面脚本 | 删掉 `#who` / `#auth-*` / `#nav-logout` 的显示与退出绑定，统一交给组件 |
| `server.js` | `/assets/` 白名单加 `nav.js`、`nav.css` |
| `scripts/site-check.mjs` | 页面清单加两个新资源 |
| `scripts/backup.mjs` | 备份清单补 `profiles.json`、`shares.json`（v27 会漏装扮与转发） |
| 顺手修 | `order.html` 缺 `share.js`（转发按钮一直不出现）；`orders-new.html`、`verify-email.html` 缺 `.hidden`（默认渲染出空框/多一个按钮） |

## 为什么这么做

- **入口不一致**：`order.html` 没有私信、`feed.html` 没有发布订单，用户在不同页看到的导航不同。
- **登录态三套写法**：`#who`、`#auth-user`、`#nav-logout` 各写一遍，加一个入口要改十个文件。
- **手机端**：旧顶栏靠横向滚动，5 个以上入口就要滑，且「注册」经常被挤到第二行。

## 组件行为

- 菜单：广场（发单广场/发布订单/我的发单）、社区（论坛/发帖/动态/私信）、我的（我的主页/管理台-仅管理员）。
- 高亮：`/` 与 `/forum*` → 论坛（根路径服务的就是论坛首页），`/forum/new` → 发帖，`/hall` → 广场；
  订单详情与他人主页不高亮，避免误导。
- 登录态：一次 `/api/auth/me`；用户卡显示昵称首字母、实名状态、角色；退出 `POST /api/auth/logout` 后回首页。
- 通知：铃铛挂载点在侧栏底部，`notify.js` 原样接管；弹层向上展开、宽度贴合侧栏，不会被裁。
- 未读：`/api/messages/unread` 首次 + 每分钟（私信页跳过）+ 切回标签页时刷新。
- 折叠：桌面折成 76px 图标条，`localStorage.appnav.collapsed` 记忆，折叠时用 `title` 补名称。
- 移动：≤900px 顶栏 56px，抽屉支持遮罩、`Esc`、抽屉内 ×、点链接自动收起；打开锁滚动。

## 验收

- `vitest run`：65 文件 / 234 用例全绿。
- `scripts/site-check.mjs`：24/24（页面清单含 `nav.js`、`nav.css`）。
- `scripts/verify.mjs`：PASSED（10 阶段，2 条历史告警）。
- `deploy/r19_upgrade_v28.sh`：线上 v27 → v28，**pass=71 fail=0**。
- 浏览器实测（本地 + 线上 175.24.207.162:9022）：11 个页面高亮正确、无横向溢出、无控制台报错；
  折叠 76px、通知面板在视口内、移动端抽屉开合与 `Esc` 正常。

## 上线后现场

```
账号 11 / 订单 8 / 帖子 5 / 私信 5 / 转发 3 / 装扮 4
实名 NONE 7 / APPROVED 4 ; 完整身份证号未落盘
```

`SITE_ORIGIN` 仍是 `http://175.24.207.162:9022`（域名 + HTTPS 仍待外部条件）。

## 回滚

```bash
rm -rf ~/app && mv ~/app.old ~/app
rm -rf ~/app/data && cp -a ~/data-v28-snapshot-20261208-005049 ~/app/data
bash ~/watchdog.sh
```

（本轮连续部署三次，`~/app.old` 已被覆盖为同版本；如需回 v27，用 `deploy/app-v27.tar.gz` 重新解包。）

## 遗留 / 未做

- 抽屉未做焦点陷阱（键盘 Tab 可以走到背后内容）；
- 侧栏不显示未读通知数（只有红点，由 `notify.js` 控制）；
- 折叠状态是本地记忆，不跟账号走；
- 域名 + HTTPS、支付托管、订单事件邮件外发等旧账未动。
