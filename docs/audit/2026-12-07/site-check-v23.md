# 整站检查（v23）—— 四项收尾完成后的复核

日期：2026-12-07
范围：v22 检查提出的 4 项可立即做的收尾（第 3 项「域名 + HTTPS」因需外部条件未做）

## 1. 本轮完成的能力

| 项 | 落点 | 结果 |
|---|---|---|
| profile 匿名返回 `role` | `src/social/service.mjs` getProfile | 公开资料不再下发 `role`；`isSelf` 场景同样不带；本人角色仍从 `/api/auth/me` 取 |
| 订单图片与服务凭证 | `src/orders/{validation,service,routes}.mjs`、`orders-new.html`、`order.html` | 发单 ≤3 张附图；接单人在 `CLAIMED/IN_PROGRESS` 可传 ≤4 张凭证；伪造地址 400、重复 409、越权 403、取消/完成后 409 |
| EXIF 剥离 + 上传配额 | `src/uploads/metadata.mjs`、`src/uploads/quota.mjs`、`service.mjs` | JPEG/PNG/WebP/GIF 元数据段裁掉；每用户默认 20MB / 100 张，超限 413 且不落文件 |
| 置顶入口 + 分页文档 | `src/admin/routes.mjs`、`src/forum/service.mjs`、`admin.html`、`docs/api-pagination.md` | 后台可置顶/取消；`pinned` 非布尔 400、已删除帖子 409；三套分页语义写入文档 |

第 3 项（域名 + HTTPS + `SITE_ORIGIN`）没有动：需要域名解析与证书，属于外部条件，
仍是全站唯一的 P1 部署层缺口（明文物传输 + 邮件链接可被 Host 头劫持）。

## 2. 测试

| 层面 | 结果 |
|---|---|
| 单元/集成（vitest） | **55 文件 / 201 项全通过**（本轮 +4 文件 / +7 项） |
| 仓库闸门 `scripts/verify.mjs` | **10 个阶段全部 PASS**，0 违规，2 条告警仍是 chain 价格层历史项 |
| 全站巡检 `scripts/site-check.mjs` | **18/18 通过**（临时目录 + 随机端口，未触碰仓库 `data/`） |

新增测试：

- `tests/site/uploads-metadata.test.mjs`：EXIF/PNG 文本块剥离、配额张数与容量上限、账本落临时目录；
- `tests/site/orders-images.test.mjs`：附图校验、凭证的权限/状态/数量边界、匿名不下发上传者 id；
- `tests/site/forum-pin.test.mjs`：权限三态、布尔类型校验、置顶排序、已删除 409；
- `tests/site/profile-privacy.test.mjs`：匿名/登录/本人三种视角均无 `role`，管理员与普通用户字段集一致。

巡检覆盖 18 组断言：健康检查、13 个页面路由、敏感路径 404、注册登录、资料字段边界、
上传取回与 `nosniff`、EXIF 剥离、伪造上传、带图发单、凭证状态机、发帖/回复/点赞、
后台置顶、后台权限三态、通知归属、CSRF、昵称与零宽敏感词、删单后 404 与论坛解耦。

## 3. 检查结论

没有发现会导致数据损坏、越权或资金损失的缺陷。

新增能力的边界都验证过：

- **图片**只认 `/uploads/` 下真实存在的文件（`imageExists`），不能塞外站 URL 或死链；
- **凭证**必须由该单接单人上传，且订单已进入服务阶段；完成后不再接受；
- **上传配额**在写盘前判定，失败请求不产生文件（巡检与测试都确认了文件数）；
- **置顶**只对公开帖子生效，`pinned` 只认布尔值，普通用户 403；
- **profile** 的字段集对管理员与普通用户完全一致，不会因为"字段多一个"暴露身份。

## 4. 仍然存在的差距（按优先级）

| 级别 | 项 | 说明 |
|---|---|---|
| P1 | HTTPS + 域名 + `SITE_ORIGIN` | 需外部条件；一次配置同时解决明文传输与 Host 头劫持 |
| P2 | 邮箱验证仍是哑功能 | 需要 SMTP 账号；代码侧 STARTTLS 已就绪 |
| P3 | 上传文件没有回收 | 删帖/删单不删图，配额会随使用缓慢耗尽；需要"未被引用图片"清理任务 |
| P3 | 订单附图无编辑入口 | `PATCH` 接受 `images`，页面只开放建单入口 |
| P3 | 凭证不可删除 | 误传只能联系管理员；先记录，等有真实诉求再做 |
| P3 | 通知仍为 7 类 | 评价、举报处置、置顶等系统动作不通知 |
| P3 | 线上仍是 v20 | 本轮与 v21 的代码都未部署到 9022 |

## 5. 复跑方式

```bash
npx vitest run                 # 55 文件 / 201 项
node scripts/verify.mjs        # 10 阶段闸门
node scripts/site-check.mjs    # 18 项端到端，临时实例
```
