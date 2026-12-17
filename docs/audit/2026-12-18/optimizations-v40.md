# 演示就绪三项（P0-1/2/4）实施记录（v40）

时间：2026-12-18 01:30–01:50（GMT+8）
范围：按上一轮路线图先做 P0 的三项——邮箱验证覆盖与门禁、演示数据基线、浏览器冒烟全链路；域名/HTTPS 按要求暂缓。

## 一、1. 邮箱验证覆盖与门禁

- 新增 `scripts/verify-demo-emails.mjs`：只处理固定白名单（`admin@qq.com`、`demo-admin@example.com`、`1744590013@qq.com`、`liming@qq.com`、`wangfang@qq.com`、`chenjie@qq.com`、`zhaomin@qq.com`、`demo@example.com`、`runner@example.com`）；默认只预览，`--yes` 先把 `auth.json` 备份到 `--backup-dir`（权限 600）再写入 `emailVerified=true`、`emailVerifiedAt/updatedAt`，并清理这些账号的未用验证 token；真实注册用户不动。
- 本地：标记 5 个未验证演示号（`admin@qq.com`、李明、王芳、陈杰、赵敏），本地 ACTIVE 6 人全部已验证（100%）；备份 `backups/auth.pre-demo-email-verify-20261217174336.json`。
- 线上：标记 6 个未验证演示/管理员号（`admin@qq.com`、`1744590013@qq.com`、李明、王芳、陈杰、赵敏），备份 `~/backups/auth.pre-demo-email-verify-20261217174546.json`；`email-verify-report --full` 结果 ACTIVE 15 人、已验证 8（53.3%）。剩余 7 个未验证为历史测试注册号（`114214@qq.com`、`1@1.com`、`kk@qq.com`、`123@qq.com`、`13131159199@qq.com`、`17876795687@163.com`、`george260224@outlook.com`），不在白名单。
- 线上 `~/site.env` 新增 `export EMAIL_VERIFY_REQUIRED=1`（第 38 行，备份 `~/site.env.bak-v40-*`），重启服务，健康 200；演示账号 `liming@qq.com` 登录 200。新注册与 7 个历史测试号发单/接单会被 403 拦下并按侧栏「邮箱未验证 · 去验证 →」引导验证；回滚改回 `0` 并重启即可。
- 文档：`docs/runbook.md` §2.6 更新为线上已开启状态、补验证脚本用法与当前覆盖率；`README.md`、`.env.example`、说明书测试数字同步。

## 二、2. 演示数据基线与一键还原

- 新增 `scripts/demo-reset.mjs`（`--snapshot` / `--restore` / `--check`，支持 `--baseline`、`--data-dir`、`--backup-dir`、`--yes`、`--force`）：
  - 基线目录保存 13+1 份业务 JSON（当前存在的）、`uploads/` 图片与 `baseline.json` 清单（每份文件大小与 sha256）；
  - `--restore` 默认预览，`--yes` 才写入；写入前调用 `scripts/backup.mjs` 打包当前数据，校验基线 sha256 后按文件原子替换；运行中单实例按 inode/mtime/size 失效缓存，无需重启；
  - `--check` 逐份比对 JSON 与图片 sha256，并报出基线后新增的 JSON；`--data-dir` 用于测试/演练。
- 测试：新增 `tests/scripts/demo-ops.test.mjs`（2 用例，覆盖邮箱白名单/备份与快照→改动→预览→还原→校验、还原前 tar 归档存在）。
- 线上基线：`~/demo-baseline`（2026-12-18 01:45 UTC+8 创建；线上当前已生成 11 份 JSON + 3 张图；`reports/social/favorites` 尚未生成，按缺失跳过）。
- 还原演练：线上实际执行 `--restore --yes`，还原前自动备份 `data-20261218-014553.tar.gz`（11 个数据文件 + 3 张图）；还原后 `--check` 一致、健康 200、`backup-check` PASS、`restore-drill` PASS（13 单 / 16 笔流水 / 16 个快照，保证金对账 ok）、`ops-watch --dry-run` OK（已把新归档复制到 `~/backups-mirror`）。
- 本地也建立 `demo-baseline/`（13 份 JSON + 1 张图，`--check` 一致；目录已加入 `.gitignore`）。
- 文档：`docs/runbook.md` 新增 §4.4 演示基线操作步骤；`README.md` 新增「演示前准备」，`package.json` 增加 `demo:verify-emails`、`demo:snapshot`、`demo:reset` 脚本。

## 三、4. 扩展 Playwright 浏览器冒烟

- `scripts/ui-smoke.mjs` 自起临时服务改为 `DEPOSIT_REQUIRED=1`，自检项从 12 项扩到 **24 项**，覆盖：
  1. 匿名页（登录/注册/大厅/论坛/协议/隐私）与 390×844 窄屏无整页横向溢出（登录/注册/大厅）；
  2. 浏览器注册买家并自动登录 → 侧栏未验证邮箱入口 → 发单额度 → 私信黑名单面板 → 个人页验证面板；
  3. 浏览器提交买家实名（待审核）；API 注册服务方并提交实名（待审核）；
  4. 管理台概览数字加载 →「实名」待办页签展示待审记录 → 页面点「通过」审核 2 人；
  5. 浏览器登录买家 → 填发单表单 → 跳转支付页 → 点支付完成 → 订单待接单；
  6. 浏览器登录服务方 → 订单页点「接单」→ 接单保证金支付 → 订单已接单；全程 0 个 JS/控制台错误。
- `--base` 只读模式保留：线上匿名走查 9 项 PASS、演示账号 `liming@qq.com` 走查 13 项 PASS（本地 3000 同为 13 项 PASS）。线上首次带账号走查暴露匿名侧栏渲染竞态（`#appnav-authrow` 读取过早），已改为 `waitForFunction` 等待登录入口后再断言，并重新同步线上脚本。

## 四、部署与校验

- 部署脚本 `deploy/r36_deploy_round7.sh`：4 个文件（`scripts/verify-demo-emails.mjs`、`scripts/demo-reset.mjs`、`scripts/ui-smoke.mjs`、`package.json`）上传 `.new` → 语法/JSON 预检 → 备份 `~/backups/round7-20261218-014539` → 替换 → `release-manifest --check` **131 个文件 sha256 全部一致** → 重启 → 执行第 6–8 步。
- 部署脚本首轮 22 PASS / 1 FAIL：唯一 FAIL 是 `ops-watch` 报「最新归档未镜像」——还原前自动备份生成的 `data-20261218-014553.tar.gz` 未复制到 `~/backups-mirror`（`backup.mjs` 未带 `--mirror`）；已手动补齐镜像并复跑 `ops-watch --dry-run` OK。之后修正 `ui-smoke.mjs` 再次同步，重跑 `release-manifest --check` 仍 131 文件一致。
- 本地校验：`vitest` **77 文件 / 306 用例**全过；`eslint` 0、`tsc` 0；`e2e-smoke` 17 步 PASS；`ui-smoke` 24 项 PASS；`site-check` 27/27；`verify` 提交后复跑 10 阶段 PASS（2 条既有告警未变）。
- 提交：见 `git log -1`（v40）。

## 五、说明与剩余

- `verify-demo-emails.mjs` 的「已验证」是为演示账号补标记，不代表真实邮箱送达；真实用户仍走邮件 token 流程。`1744590013@qq.com` 已由 `mail-check --to` 实测可收信。
- 演示基线创建于线上开启门禁之后，因此基线内的 `auth.json` 已包含演示账号的 `emailVerified=true`；还原后无需再次运行验证脚本。
- 线上还原演练之后多了一份 `data-20261218-014553.tar.gz` 备份（同时存在于主备份与镜像），属正常备份保留。
- 剩余路线图仍需后续决定：真实支付网关（需商户资质）、第三方实名核验/未成年人拦截（合规决策）、真正异地介质/NAS、群机器人告警、CI 运行确认、verify 两条 legacy 告警。
