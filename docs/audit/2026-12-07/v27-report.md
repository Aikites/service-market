# v27 上线记录：个人主页模板 + QQ 式装扮

时间：2026-12-07 23:50–23:56
线上：`http://175.24.207.162:9022`（v26 → v27）
提交：`ef28ed0`（功能）、`ebf64b4`（演习封面生成器）

## 一、这次加了什么

| 能力 | 落点 |
|---|---|
| 平台式公开主页 | `profile.html` 重写，`/u/<id>`：封面 + 头像 + 徽章 + 签名 + 数据条 + 帖子/评价/粉丝/关注页签 + 侧栏资料 |
| 装扮存储 | `src/profile/{themes,store,service}.mjs`，`data/profiles.json` |
| 装扮接口 | `GET/PUT/DELETE /api/profile/appearance`（`src/profile/routes.mjs`） |
| 装扮公开 | `getProfile` 下发 `appearance` 与 `bio`；`appearance.colors` 让匿名访客也能画封面 |
| 评价页签 | `reviewsOfUser` + `GET /api/users/:id/reviews` |
| 图片回收 | `uploads/refs.mjs` 把背景/头像列为长期引用；换图立即回收旧文件 |
| 演示 | 演习账号 4 套皮肤（主演示号为自定义壁纸），新人保持默认皮肤 |

装扮可改：8 套预设主题、自定义背景图、头像、强调色、模糊（0–20）、遮罩（0–0.8）、对齐（上/中/下）、签名（≤60 字）。
默认皮肤按 `userId` 稳定散列，没设置过的人也不会千篇一律。

## 二、验证结果

| 项 | 结果 |
|---|---|
| 单元 / 接口测试 | 65 文件 / 234 项全绿（新增 8 项装扮用例） |
| 端到端巡检 | `site-check` 24/24（新增「主页装扮：默认主题、保存与公开可见」） |
| `scripts/verify.mjs` | 10 阶段 PASSED，0 违规，2 条历史告警（价格表未核、投标敞口） |
| r18 部署核对 | **28/28** |
| 线上页面 | `/profile.html` 200，含 `theme-grid` 与 `realname-form`；`/u/<id>` 200 |
| 线上接口 | 匿名读/写/恢复装扮均 401；`/api/users/:id/reviews` 200 |
| 线上数据 | 11 账号 / 8 订单 / 3 转发 / 4 装扮；`{"CUSTOM":1,"sunset":1,"ocean":1,"forest":1}` |
| 浏览器实测 | 桌面、移动端、匿名、装扮抽屉、评价页签均无 console/page 错误 |

部署前快照：`~/data-v27-snapshot-20261207235617`；归档 `~/data-v27-backup-*.tar.gz`；旧版留在 `~/app.old`。

## 三、踩到的坑

1. **头像顶部被封面切掉**：`.cover` 是 `position: relative`，而 `.hero-body` 是静态流，定位元素会盖在静态兄弟之上——头像负边距向上探出的那一截正好被封面吃掉，看起来像「圆角方块 + 半个字」。给 `.hero-body` 加 `position: relative; z-index: 2` 解决。这类问题截图不看是发现不了的。
2. **`--data-dir` 没映射装扮文件**：`seed-drill.mjs` / `seed.mjs` 的临时目录映射表只到 `social.json`，第一次跑演习数据时把 16 条记到了仓库 `data/profiles.json`（4 次运行 × 4 个账号，用户 id 还各不相同）。补上 `PROFILES_DATA_FILE` 映射，并删掉这份误写入的文件。
3. **自定义主题继承当前强调色**：`theme: CUSTOM` 没有预设色，服务端沿用当前 accent。所以主演示号的自定义封面配的是它默认皮肤的粉色强调色——这是有意的（自定义主题不该把配色重置），但演示时要知道「换个强调色」要自己点。
4. **占位图当封面像加载失败**：演习封面原来复用订单占位图（灰蓝方框），顶在主页上非常像坏图。新增 `coverPhoto` 壁纸生成器：按 `idSeq` 旋转色相的对角三色渐变 + 暗角，960×540。

## 四、接口语义（给后来的自己）

- `PUT /api/profile/appearance` 是**整份覆盖**：字段缺省=沿用，`null`=清空，字符串=换成新值。
- 选预设主题时 `coverUrl` 强制清空，不存在「选了预设但背景还是旧图」的状态。
- 背景/头像必须是本人上传：`imageExists(url, { forUser })`，拿别人的图 400。
- `DELETE` 恢复默认并删除自定义图，配额同步退回。

## 五、回滚

```bash
rm -rf ~/app && mv ~/app.old ~/app && bash ~/watchdog.sh
rm -rf ~/app/data && cp -a ~/data-v27-snapshot-20261207235617 ~/app/data
```

## 六、还欠什么

- 主页只有「最近 5 条帖子」，完整列表得去论坛搜索；
- 没有访客记录、主页点赞、装扮商城/挂件、背景平铺与轮播；
- 图片只做文件头校验，没有真实解码（老问题，未变）；
- 域名与 HTTPS 仍未落地，`SITE_ORIGIN` 还是 `http://175.24.207.162:9022`。
