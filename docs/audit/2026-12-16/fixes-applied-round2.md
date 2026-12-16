# 第二轮检查问题修复记录（v35）

对应报告：`full-check-round2.md`。按报告「建议处理顺序」逐项处理，本地与线上均已更新并逐字节比对一致（104 个文件 sha256 全同）。

## 1. 用户协议 / 隐私政策 v1.1（P2-1、P2-2）

- `terms.html`（v1.0 → **v1.1**，生效日期 2026-12-16）
  - §二 注销条款：补充个人中心「账号安全」自助申请、30 天冷静期可撤销、届满后删除或匿名化。
  - §三 平台性质：改为「不代收、代付或托管**交易款项**，未接入在线支付、抽佣或交易资金托管」；新增「履约保证金」条款（发单 / 接单保证金 ≥ ¥10、退回 / 不退回情形、抢单失败全额退回）与「支付说明」（当前为站内演示流程，不产生真实资金划转）。
  - §九 责任限制：赔偿上限口径改为「实际支付的费用（不含已退回的保证金）」，不再写「本平台目前不收费」。
  - 文末拟定说明：由「无支付」改为「实名制发单接单、履约保证金（站内演示支付）、无抽佣」。
- `privacy.html`（同步 **v1.1**，2026-12-16）
  - §二 新增「4. 履约保证金与支付记录」（订单号、角色、金额、状态、支付方式、时间；演示流程不收集真实支付凭证），原「安全与运行」顺延为 5。
  - §三 新增「履约担保与退款核对」目的；核心服务列举补「保证金」。
  - §七 新增保证金与支付记录保存期限；账号与业务数据条改为「30 天冷静期届满后 15 个工作日内删除或匿名化，业务记录去标识化保留」。
  - §九 撤回同意 / 注销账号：改为与实现一致的自助入口（个人中心实名区块撤回实名、账号安全提交注销）。
  - 文末说明删掉「无支付」，改为「履约保证金为站内演示支付」。
- `src/legal.mjs`：`TERMS_VERSION` / `PRIVACY_VERSION` 均改为 `2026-12-16`（新注册用户落库新版本，历史用户记录不变）。
- 浏览器核对：两页 v1.1 文案 7 项检查全过，无横向溢出。

## 2. 注销冷静期届满后的清理（P2-3，新增）

- 新模块 `src/auth/purge.mjs`：`purgeAccount({ userId, actorId })`
  - 仅处理「普通用户 + 有注销申请 + `deletionScheduledAt <= now` + 状态非 DELETED」；管理员 / 本人 / 未届满 / 无申请 / 重复清理分别返回 400 / 409。
  - 匿名化：邮箱改 `deleted-<userId>@deleted.invalid`、称呼「已注销用户」、密码置 `!purged`、实名清空、状态 `DELETED`、清 `lastIp` 与邮箱令牌；清除主页装扮（回收头像/背景图）、关注关系、收藏；吊销全部会话；在途订单按封禁清理口径收尾并结算保证金。
  - 订单 / 帖子 / 评价 / 保证金流水保留用于交易留痕（作者显示为已注销用户）；原邮箱释放可重新注册。
- `POST /api/admin/users/:id/purge`（管理员）：后台「用户」表新增：
  - 状态列显示「注销中 / 已注销」（悬停看到冷静期到期日或清理完成时间）；
  - 操作列对到期账号出现「完成注销清理」按钮（确认弹窗，不可撤销提示）；
  - 概览「用户」新增「待处理注销」（有到期时附「已到期 N」）。
- `GET /api/admin/overview` 增加 `users.deletionPending` / `users.deletionDue`；`GET /api/admin/users` 增加注销相关字段与 `DELETED` 状态。
- 登录：非 `ACTIVE` 账号（如 `DELETED`）在密码校验之后统一返回 401「邮箱或密码错误」。
- 批量脚本 `scripts/purge-accounts.mjs`：默认预览到期名单，`--yes` 先调用 `scripts/backup.mjs` 再逐个清理。
- `docs/runbook.md` 新增 §4.1「注销申请到期处理」，并修正备份 JSON 数量与测试数量。

## 3. 实名信息自助撤回（P2-4，新增）

- `src/auth/realname.mjs`：新增 `withdrawRealname({ userId })`，清除 `realname`（姓名、掩码、指纹），并发送 `REALNAME_WITHDRAWN` 站内通知；用户名下存在 `PENDING_DEPOSIT / OPEN / CLAIMED / IN_PROGRESS` 订单时返回 409。
- `DELETE /api/auth/realname`（同源校验 + 登录）。
- `profile.html`：已实名状态显示「撤回实名信息」按钮（确认框说明后果），撤回后刷新为未实名；未实名 / 审核中 / 已驳回不显示。
- `src/notify/service.mjs`：`NOTIFY_TYPE` 增加 `REALNAME_WITHDRAWN`。

## 4. 文档与运维偏差（P3-1 ～ P3-4）

- `docs/账号与访问地址.md`：删除已不存在的「页面有『演示环境』标识」表述；该文件已加入 `.gitignore`（含明文口令，不入库）。
- `docs/功能开发说明书.md`：页面数 22 → 21；补充注销清理、实名撤回、后台新入口与 API。
- `docs/legal.md`：更新「文本与实现的一致性」与「还没做的」两节。
- `docs/audit/2026-12-11/full-demo-walkthrough.md`：移除管理员明文口令，改为指向账号文档。
- 线上 5 个落后文件（`src/admin/routes.mjs`、`src/payments/routes.mjs`、`src/payments/store.mjs`、`src/risk/service.mjs`、`src/social/service.mjs`）随本轮部署同步；部署后本地 ↔ 线上 104 个文件 sha256 全部一致。
- 线上测试单 `ord_mX4MpiOAlOyS`（标题 `111111`，发单人 `admin@qq.com`，OPEN）已按「发单方取消」处理：订单 `CANCELLED`（原因：站点清理测试订单），发布保证金流水 `REFUNDED`，大厅不再出现；清理前已备份 orders / payments / risk / notifications 到 `~/backups/round2-20261216-222433/data/`。
- 工作区 84 项改动已提交 git（v30–v35 合并提交）；`docs/账号与访问地址.md` 与 `docs/audit/**/shots|demo` 以外不再有未跟踪文件（截图按仓库既有惯例入库）。

## 5. 验证

| 项 | 结果 |
|---|---|
| `npx vitest run` | 72 文件 / **285** 用例全绿（新增 `account-purge.test.mjs` 3 条、`realname.test.mjs` 撤回 3 条） |
| `node scripts/site-check.mjs` | 27/27 |
| `npx eslint .` / `npx tsc --noEmit` | 0 错误 / 0 告警 |
| 本地浏览器核对 | 李明看到撤回按钮、陈杰不显示、后台待处理注销与用户表正常、协议 / 隐私 7 项文本检查全过、0 异常 |
| 线上部署脚本 `deploy/r31_deploy_round2.sh` | 15 个文件语法 / 哈希通过；健康检查、页面文案核对通过（后台两项检查因匿名 302 属校验脚本口径问题，已用管理员登录态复核：200、含新入口、overview 返回 `deletionPending:0`） |
| 线上管理员登录态复核 | `/admin.html` 200（71498 字节）、含 `ov-deletions` 与「完成注销清理」、`/api/admin/overview` 含 `deletionPending/deletionDue` |
| 线上数据复核 | 订单 13 张（OPEN 9 / CANCELLED 2 / IN_PROGRESS 1 / COMPLETED 1），测试单 `111111` 已取消且保证金 REFUNDED |

## 6. 遗留（未变）

- 域名 + HTTPS 未上（COOP、`COOKIE_SECURE=1` 待那时补）。
- 邮箱验证非强制、实名只校验格式、仅图片上传、收藏目标删除后保留、前端转义函数分散、支付为演示流程。
- `node scripts/verify.mjs` 的 `scope` 阶段依赖历史任务卡 `tasks/T-001.md` 的 `allowed_paths`，本轮未改任务卡。
- 演示账号李明、王芳各 5 张在途单仍在发单上限。
