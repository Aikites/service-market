# 支付网关闭环、实名核验适配器、异地同步与群机器人告警、演示准备（v41）

时间：2026-12-18 02:00–03:15（GMT+8）
范围：按上一轮遗留清单逐项补齐——第 2 条真实支付网关（沙箱闭环，线上仍默认 demo）、年龄确认与第三方实名适配器、真正异地同步与群机器人告警、演示前固定流程一键化、收敛 INV-002 告警、确认 CI `ui-smoke`。

## 一、第 2 条 支付网关：沙箱渠道完整闭环（线上仍默认 demo）

- 新增 `src/payments/gateway.mjs`：渠道配置 `PAYMENT_PROVIDER=demo|sandbox`（未知值 503；sandbox 缺 `PAYMENT_WEBHOOK_SECRET` 时非生产兜底 `sandbox-dev-secret`、生产不兜底）、交易号 `sbx_<ts>_<hex>`、收银台地址 `/pay?order=..&role=..&gateway=sandbox`、回调签名 `X-Payment-Signature = hex(HMAC-SHA256(secret, "<timestamp>.<rawBody>"))` 与验签（64 位 hex、5 分钟时间窗、`timingSafeEqual`）。
- `src/payments/store.mjs`：流水新增 `provider`（默认 `demo`，白名单）、`gatewayTradeNo`、`checkoutUrl`、`notifyHash`、`refundNo`。
- `src/payments/service.mjs`：`createDepositPayment` 按渠道写 `provider=PAYMENT_PROVIDER`，sandbox 生成 `gatewayTradeNo/checkoutUrl`，同渠道复用 PENDING；`confirmPayment` 对非 demo 流水 409；新增 `markGatewayPaymentPaid` 校验 provider/币种 `CNY`/金额/交易号与本地流水一致，`PENDING→PAID` 幂等，`EXPIRED` 拒绝；`settleOrderDeposits` 退款为 sandbox 流水生成 `refundNo = rf_<ts>_<hex>`。
- `src/payments/routes.mjs`：
  - `POST /api/payments/notify/:provider`（无会话/无 CSRF）：非 sandbox 渠道 404、当前渠道非 sandbox 409、缺 secret 503 → 验签失败 401 → 仅处理 `event=payment.paid` → 记账 → 推进订单；`notifyHash = sha256(rawBody)` 留痕。
  - `POST /api/payments/:id/sandbox/pay`（登录）：服务端模拟沙箱收银台，用同一格式自签报文并走 `processGatewayNotification` 同一处理函数（完整验签/核对/幂等），非本人 403、demo 渠道拒绝。
  - 订单推进统一到 `finalizePaidPayment`：买家 `applyBuyerDeposit`、接单方 `claimOrder`；重复回调按订单保证金快照 `paymentId` 判定幂等；抢单失败只退本次这一笔并提示「保证金已退回」。
- `pay.html`：sandbox 渠道显示「沙箱网关支付（模拟）」按钮，调 `/sandbox/pay`；成功页展示渠道方法与交易号；demo 渠道行为不变。
- 测试：新增 `tests/site/payment-gateway.test.mjs`（3 用例）覆盖下单生成交易号、缺签/错签/过期/少额/错币种均不入账、有效回调入账 + 订单 OPEN + 重复回调幂等、收银台买家/服务方两种角色、完成后生成退款单号、未知渠道 404 与 `payment.refunded` 忽略。
- 文档：`docs/payment-gateway-plan.md` 更新为「v41 沙箱闭环已落地；生产仍待商户资质」，补接入生产需的 3 件事（商户号与渠道密钥、回调适配器、`PAYMENT_PROVIDER` 切换）；`.env.example` 增加 `PAYMENT_PROVIDER/PAYMENT_WEBHOOK_SECRET`。

## 二、注册年龄确认与第三方实名核验适配器

- `src/auth/routes.mjs` + `register.html`：注册要求 `ageConfirmed=true`（缺省 400「请确认已年满 18 周岁」），落库 `ageConfirmed/ageConfirmedAt/ageConfirmedIp`；注册页新增必勾选 `#age`，与协议勾选联动；实名仍按证件出生日期二次校验 18 周岁。
- 新增 `src/auth/realname-provider.mjs`：`REALNAME_PROVIDER=manual|http`；`http` 时 `POST REALNAME_PROVIDER_URL`（JSON `{name,idNumber,userId}`、`Authorization: Bearer`、`X-Provider-Signature=HMAC-SHA256(token, rawBody)`），响应 `{verified, requestId?, reason?}`；生产强制 `https:`；`verified=false` → 422 不落库；网络失败/非 2xx/报文异常 → 503 失败关闭；只落 `provider/providerRequestId/providerCheckedAt`，不落证件号与明文响应。
- 测试：新增 `tests/site/realname-provider.test.mjs`（3 用例：通过落 PENDING 且带受理号、拒绝 422 不落库、5xx 503 不落库；断言请求头签名与库内无证件号）；`tests/auth/register.test.mjs` 增加缺年龄确认 400 用例与留痕断言。

## 三、异地同步、巡检异地目录与群机器人告警

- 新增 `scripts/offsite-sync.mjs`：支持本地/NAS 挂载目录（拷贝 + sha256 校验 + `.part` 原子替换 + `--keep` 清理）、`rclone:<remote>:<path>`（copyto + size 校验）、`rsync:<user@host>:<path>`（`-a --partial --checksum`）；参数 `--from/--archive/--to|OPS_OFFSITE_TARGET/--keep/--dry-run/--json`，退出码 0/1/2；`package.json` 增加 `offsite:sync`。
- `scripts/ops-watch.mjs`：新增 `OPS_OFFSITE_DIR` 异地目录检查（缺最新归档报 `offsite:missing`）；新增群机器人推送 `OPS_ALERT_WEBHOOK_URL` / `OPS_ALERT_WEBHOOK_TYPE=auto|wecom|dingtalk|feishu|generic`（按域名自动识别），与邮件并行，`errcode/code≠0` 判失败，`--dry-run` 不推送并提示。
- 测试：新增 `tests/scripts/offsite-sync.test.mjs`（3 用例）、`tests/scripts/ops-webhook.test.mjs`（3 用例），`ops-watch.test.mjs` 增加异地目录缺失断言。

## 四、演示前固定流程与部署脚本

- 新增/完善 `deploy/demo_prepare.sh`：拉最新线上归档到工作区 `offsite-backups`（`pull_offsite.sh`，含 `backup-check`）→ 线上 `demo-reset --restore --yes --baseline ~/demo-baseline --backup-dir ~/backups --mirror-dir ~/backups-mirror` → `demo-reset --check` + `/api/health` + `ops-watch --dry-run`。`scripts/demo-reset.mjs` 新增 `--mirror-dir`，还原前备份自动同步镜像。
- 实测修了两个脚本问题：① `demo_prepare.sh` 未把含 paramiko 的 Python 放进 PATH，`_ssh.mjs` 报 `ModuleNotFoundError: paramiko`；② 第 3 步 `ops-watch` 未传 `OPS_BACKUP_DIR/OPS_MIRROR_DIR/OPS_DISK_PATH` 导致误报备份目录为空。同时因为 `remote.py` 的 `cmd` 不会把远端退出码带回本地，改为按输出关键字把关并修正退出码。
- 完整跑通：拉取 `data-20261218-030844.tar.gz` 校验 PASS、还原 11 份 JSON + 3 张图、`--check` 一致、健康 ok、`ops-watch OK`，脚本退出码 0。

## 五、告警收敛

- `docs/invariants.json`：INV-002 的 `check.exposure_warn=false`（敞口告警是可配置提示项，非违规），`assumption` 文案同步；`docs/invariants.md` 对应更新。schema/invariant 两阶段 PASS。
- 价格表 `pricing.unverified` 未动（`verified=false` 保留），因为官方价格页模型名已更新为 `deepseek-flash`/`deepseek-v4-pro` 且区分高峰/闲时，需负责人核对后执行 `--mark-pricing-verified --by <人>`。

## 六、部署与校验

- 本地：`vitest` **81 文件 / 319 用例**全过；`eslint` 0、`tsc --noEmit` 0；`e2e-smoke` 17 步 PASS；`ui-smoke` 24 项 PASS（含 `#age` 勾选）；`site-check` 27/27；`verify` 10 阶段 PASS（提交后复跑 `scope` 通过），仅剩 1 条 `pricing.unverified` 告警；`npm run test:integrity` 8/8。
- 提交并推送：`31e2b93`（36 文件，+1457/−91）。GitHub Actions run `50133636610`：`verify-factory (node 22)`、`verify-factory (node 24)`、`ui-smoke (playwright)` **全部 success**。
- 线上部署 `deploy/r37_deploy_round8.sh`：上传 16 个运行时文件 `.new` → 语法/JSON/页面预检 → 备份 `~/backups/round8-20261218-030714` → 替换 → 重启（健康 200、新模块就位）。首轮 **42 PASS / 5 FAIL**，逐项定位：
  1. `release-manifest` 21 项 `mismatch`：均为历史上传时保留了 CRLF、而本地/HEAD 已归一为 LF 的旧文件（`favorites.html`、`feed.html`、`forum.html`、`index.html`、`scripts/review-bids.mjs`、`scripts/verify.mjs`、`src/**` 15 个），属行尾差异非内容差异；
  2. 注册页「年满 18 周岁」出现 2 次，脚本按 `=1` 计数过严；
  3. 回调入口用表单格式 `curl -d '{}'` 被 JSON 体校验以 415 拒收，属脚本写法问题；改 `content-type: application/json` 后 demo 渠道 409、未知渠道 404；
  4. 演示基线漂移（auth/orders/notifications/payments 4 份与 `~/demo-baseline` 不一致），为基线建立后的演示数据变动，按固定流程重跑 `demo_prepare.sh` 后变为一致。
- 处置：把 21 个行尾归一文件按 LF 重新上传替换线上副本（`sha256` 与本地/HEAD 一致，仅 CRLF→LF，Node 对 LF 正常）；跑 `demo_prepare.sh` 还原基线；再用 `deploy/r38_verify_v41.sh` 复核 **30 PASS / 0 FAIL**：发布清单 **134 个文件 sha256 全部一致**、页面 7/7 200、`#age` 与沙箱文案在页、未确认年龄注册 400、`site.env` 未设 `PAYMENT_PROVIDER/REALNAME_PROVIDER`（沿用 demo/manual）、沙箱回调 409 拒收、未知渠道 404、收银台/汇总 401、基线一致、`ops-watch OK`、`backup-check PASS`、`liming` 登录 200。
- 线上 `~/site.env` 本轮未改（支付 demo、实名 manual），未产生任何真实资金流，也无需改 cron。

## 七、说明与剩余

- 沙箱闭环已用自动化测试与服务端自签回调验证，但**未接入真实商户渠道**；生产启用还需：商户资质与密钥、对应渠道的回调验签/退款适配器、`PAYMENT_PROVIDER` 与 `PAYMENT_WEBHOOK_SECRET` 配置，以及资金对账与退款接口联调。
- 第三方实名默认仍 `manual`；`http` 适配器只用本地假网关测过，真实供应商需商务与协议确认（证件号仅透传不落库，受理号留痕）。
- 真正异地介质/NAS 与群机器人只落地了工具与巡检项，线上尚未配置 `OPS_OFFSITE_TARGET`/`OPS_OFFSITE_DIR`/`OPS_ALERT_WEBHOOK_URL`，需选定 NAS 挂载或对象存储与群机器人地址后启用。
- 本地 `offsite-backups/` 现有 3 份归档（拉取自线上 `~/backups`），是工作区副本，不是独立介质。
- 价格表 `verified` 仍为 `false`，待负责人确认官方价格页后签字标记。
- 仍未做：域名 + HTTPS（`docs/runbook.md` §2.5）、短信/站内实时推送等。
