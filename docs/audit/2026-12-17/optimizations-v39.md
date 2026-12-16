# 第五轮后续优化记录（v39）

时间：2026-12-17 00:10–00:30（GMT+8）
范围：上一轮剩余改进思路中，**域名/HTTPS 暂不处理**（仅毕业作品用途），其余能落地的项继续按优先级优化。

## 一、逐项完成情况

### 1. 告警收件人与线上巡检增强（✅ 完成）
- `scripts/ops-watch.mjs`（v39）在原有 4 类检查上新增：
  - **数据体积**：任一 JSON 数据文件超过 `OPS_DATA_MAX_MB`（默认 20MB）告警，对应 `docs/runbook.md` §7 的迁移评估触发条件；
  - **账号 SLA**：实名待审超过 `OPS_REVIEW_SLA_HOURS`（默认 24h）、注销冷静期已届满未清理的账号数，提醒管理员处理。
- `tests/scripts/ops-watch.test.mjs` 新增用例覆盖上述 3 种告警；总用例 303 → 304。
- 线上 `~/site.env` 显式写入 `export OPS_ALERT_EMAIL="$SMTP_FROM"`（备份 `~/site.env.bak-v39-*`，权限 600）；默认发到站点自己的 QQ 邮箱，改这一行即可换收件人（无需重启，cron 下次执行生效）。
- 线上新版 `ops-watch --dry-run` 实测通过（健康、磁盘、备份、镜像、数据体积、账号 SLA 全部正常）。
- `.env.example`、`README.md`、`docs/runbook.md` §4.3 同步新增 `OPS_DATA_MAX_MB`、`OPS_REVIEW_SLA_HOURS` 说明。

### 2. 邮箱验证引导（✅ 完成，门禁仍保持关闭）
- `assets/nav.js`：已登录且 `emailVerified !== true` 的用户，在侧栏账号区显示「邮箱未验证 · 去验证 →」入口，指向 `/profile#verify`；`assets/nav.css` 增加样式，折叠态隐藏避免挤压图标条。
- `profile.html`：支持 `#verify` 定位到「邮箱验证」面板（加载完成与 hashchange 都会滚动定位），并保留「发送验证邮件」按钮。
- **未打开 `EMAIL_VERIFY_REQUIRED`**：线上 ACTIVE 15 人仅 2 人已验证（13.3%），直接开启会拦住演示账号；先通过侧栏提醒逐步引导，待覆盖率提升后再按 `docs/runbook.md` §2.6 开启。
- 浏览器冒烟已覆盖未验证用户的侧栏入口与个人页验证面板。

### 3. 异地备份与恢复演练（✅ 可落地部分完成）
- 线上 crontab 新增每周恢复演练：`40 3 * * 0` 执行 `restore-drill.mjs --dir ~/backups`，输出追加到 `~/backup.log`（backup 03:25 → backup-check 03:35 → restore-drill 周日 03:40）。
- 线上手动执行恢复演练 PASS：`data-20261216-235658.tar.gz`，11 份数据 + 3 张图，健康检查 ok，保证金对账 ok（13 单 / 16 笔流水 / 16 个快照）。
- 本地工作区新增 `deploy/pull_offsite.sh`（配合 `deploy/remote.py` 新增的 `download` 动作）：拉取线上最新归档到 `offsite-backups/`，保留最近 14 份，并用 `backup-check --no-live-check` 校验；已落一份本地异地副本 `data-20261216-235658.tar.gz`（152353 B，PASS）。
- **限制仍在**：线上只有一块盘，`~/backups-mirror` 与主备份同盘；本地副本依赖开发机手动/计划执行，长期仍建议第二块盘/NAS/对象存储。

### 4. UI 冒烟纳入自动化（✅ 完成）
- 新增 `scripts/ui-smoke.mjs`（Playwright）：
  - 无参数：自起临时服务（临时数据目录，不碰 `data/`），注册未验证用户；检查 6 个匿名页、侧栏未验证提醒、发单额度提示、私信黑名单面板、个人页验证面板、管理台概览；
  - `--base <url> [--email ... --password ...]`：对已有站点做只读走查，给了账号才检查登录后页面。
- `package.json` 新增 `playwright` devDependency 与 `test:ui` / `test:e2e` / `ops:watch` / `backup:check` / `backup:drill` / `email:report` 脚本。
- `.github/workflows/ci.yml` 新增独立 `ui-smoke` job（Node 22，安装 Chromium 后运行脚本）。
- 实测：自起临时服务 **12 项 PASS**；线上只读 **6 项 PASS**（匿名页），0 个 JS/控制台错误。

### 5. verify 两条遗留告警（⏸ 核实后保持原样）
- `pricing.unverified`：官方价格页当前（2026-12）列的是 `deepseek-flash` / `deepseek-v4-pro` 及峰谷价，`chain/pricing.json` 是旧模板（`deepseek-chat` / `deepseek-reasoner` 静态估算），**不能伪造“已核对”**；未改动，仍为告警。
- `INV-002.exposure`：按 `docs/invariants.md` 设计，全体投标报价合计属于“敞口”而非花费，只告警不判违规；保持原样。
- 两条告警不影响 PASSED 结果（0 项违规）。

## 二、本地验证

| 项 | 结果 |
|---|---|
| `npx vitest run` | **76 文件 / 304 用例**全部通过 |
| `npx eslint .` / `npx tsc --noEmit` | 0 错误、0 告警 / 0 错误 |
| `node scripts/site-check.mjs` | 27/27 通过 |
| `node scripts/e2e-smoke.mjs` | 17 步全 PASS |
| `node scripts/ui-smoke.mjs` | 自起临时服务 12 项 PASS |
| `node scripts/ui-smoke.mjs --base http://175.24.207.162:9022` | 线上只读 6 项 PASS |
| `node scripts/verify.mjs` | 10 阶段 PASS（2 条既有告警，见上） |

## 三、线上部署（v39）

- 脚本：`deploy/r35_deploy_round6.sh`，6 个文件：`assets/nav.css`、`assets/nav.js`、`profile.html`、`scripts/ops-watch.mjs`、`scripts/ui-smoke.mjs`、`package.json`。
- 备份旧文件到 `~/backups/round6-20261217-002150/`；发布清单 **129 个文件 sha256 全部一致**；服务重启后健康检查 200 且 `data: ok`，首页/大厅/发单页/个人主页 200。
- 说明：部署脚本 25 项核对中 24 PASS / 1 FAIL，唯一 FAIL 是匿名访问 `/messages` 返回 302 登录（设计如此，上一轮同项已说明），属断言写错，不是功能问题。
- 线上定时任务现状：`25 3` 备份（含镜像）→ `35 3` backup-check → `40 3 * * 0` restore-drill → `*/10` ops-watch（带备份/镜像/磁盘路径）→ 周日 `4:05` log-rotate。

## 四、仍需处理（按建议顺序）

1. **告警收件人**：当前发到站点自己的 QQ 邮箱；要真正及时看到，请在 `~/site.env` 把 `OPS_ALERT_EMAIL` 改成常用邮箱或接群机器人 webhook（后者需另开发）。
2. **邮箱验证覆盖率**：先让活跃用户点侧栏入口完成验证（当前 2/15）；覆盖率足够后再打开 `EMAIL_VERIFY_REQUIRED=1`，否则演示账号会被拦。
3. **真正的异地备份**：挂第二块盘/NAS 或接入对象存储，定期拉走归档；同时可在演示前手动运行一次 `deploy/pull_offsite.sh` 刷新本地副本。
4. **真实支付网关**：需商户资质与回调 HTTPS 域名，按 `docs/payment-gateway-plan.md` 推进，协议需升 v1.2。
5. **合规与产品决策**：第三方实名核验、未成年人拦截（如注册时年龄确认）、人工审核 SLA 具体时长，需产品/法务确认后再实现（目前仅做了 24h 超时提醒）。
6. **数据层迁移评估**：目前 JSON 文件均远小于 20MB；待 ops-watch 触发数据体积告警或出现多实例/聚合查询需求时，再迁移 SQLite/Postgres。
7. **verify 遗留告警**：价格表需人工对照官方页更新并重新登记（模型名已变更，需同步 chain 路由配置）；INV-002 敞口口径如需按报价合计卡，由项目负责人决定是否改 `amount_from`。
8. **域名 + HTTPS**：按用户意见暂缓；代码侧已就绪（COOP/HSTS 按请求协议自动附加），后续按 `runbook` §2.5 走即可。
