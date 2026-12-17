# 运维手册（发单平台）

> 面向：把本仓库跑在服务器上的人。命令都在项目根目录执行，`$APP` 指线上解包目录（当前为 `$HOME/app`）。
> 环境变量清单见 `.env.example`；风控阈值语义见 `docs/risk-control.md`；接口与页面见 `docs/forum-orders.md`。

## 1. 部署形态

| 项 | 线上取值 | 说明 |
|---|---|---|
| 进程 | `node server.js`，tmux 会话 `site9022` | 断开 SSH 不停；watchdog 每分钟拉起 |
| 监听 | `HOST=0.0.0.0 PORT=9022` | 当前**直接对外暴露**，前面没有反代 |
| 入口 | 公网 IP `:9022` 直连 | 有反代时才需要 `TRUST_PROXY`，见 §2.1 |
| 账号 | `s24103160129`，应用在 `~/app` | 同机还有别的容器（9029 等），别动 |
| 数据 | `~/app/data/*.json` + `~/app/data/uploads/` | JSON 原子写；图片独立目录 |
| 备份 | `~/app/backups/data-<时间戳>.tar.gz` | 含 13 份业务 JSON + `uploads.json` + `uploads/` 图片 + `manifest.json` |

> 拓扑事实（2026-12-06 核实）：`ss -ltnp` 显示 9022 直接监听 `0.0.0.0`，nginx 没有 9022 的 `proxy_pass`，
> 公网直连 `/api/health` 返回 200。因此线上**不设** `TRUST_PROXY`——设了也不会错，但没有收益，
> 反而会掩盖「IP 全变成 127.0.0.1」这个真实故障信号。哪天把站点挪到 nginx / cloudflared 后面，再打开。

## 2. 必须显式配的四个开关

### 2.1 TRUST_PROXY —— 只在有反代时开

`src/net/client-ip.mjs` 默认**忽略一切转发头**，只信 `socket.remoteAddress`。这在本地开发和当前直连拓扑下都对；一旦前面挂了 cloudflared / Nginx 却没开，全站都会被记成 `127.0.0.1`：

- 注册/登录的按 IP 闸变成全站共用一个额度；
- §2.3 团伙识别、按 IP 的限流全部失效；
- 日志里看不出异常，**只能靠启动诊断发现**。

配法（可信代理是本机回环时最简单）：

```bash
TRUST_PROXY=1
```

反代不在本机时写精确 IP：`TRUST_PROXY=10.0.0.2,10.0.0.3`。

判据：启动日志出现 `[net] TRUST_PROXY 已开启，可信代理：127.0.0.1, ::1`。若看到 `[net] 收到转发头但 TRUST_PROXY 未开启` 的告警，说明配漏了。

### 2.2 SMTP_* —— 验证邮件与找回密码的唯一通道

不配 `SMTP_HOST` 时邮件只写 `data/outbox`，接口照样返回成功，**用户永远收不到信**。线上用 QQ 邮箱（发件与登录同一账号）：

```bash
SMTP_HOST=smtp.qq.com
SMTP_PORT=465
SMTP_SECURE=1
SMTP_USER=1744590013@qq.com
SMTP_PASS=<QQ 邮箱设置 → 账户 → 开启 SMTP 后生成的 16 位授权码>
SMTP_FROM=1744590013@qq.com
SMTP_HELO=smtp.qq.com
```

`SMTP_PASS` **不是 QQ 登录密码**，是授权码；写错的表现是认证返回 `535`。发件地址必须与 `SMTP_USER` 一致，否则 QQ 拒收。授权码怎么生成（含手机端路径与常见卡点）见 [`docs/qq-smtp.md`](./qq-smtp.md)。

上线前自检（两条都跑）：

```bash
# 协议级自检：本地起 SMTP sink，验 STARTTLS + AUTH LOGIN + DATA，不需要真实邮箱
node scripts/mail-check.mjs --self-test

# 真实投递自检：用上面的 SMTP_* 真发一封到自己的邮箱
SMTP_HOST=smtp.qq.com SMTP_PORT=465 SMTP_SECURE=1 \
SMTP_USER=1744590013@qq.com SMTP_PASS=授权码 SMTP_FROM=1744590013@qq.com \
  node scripts/mail-check.mjs --to 1744590013@qq.com
```

端口口径（别再靠 465/587 猜）：

| 场景 | 配置 |
|---|---|
| 465（implicit TLS） | `SMTP_PORT=465`，可省 `SMTP_SECURE`（QQ 用这条） |
| 587（STARTTLS） | `SMTP_PORT=587`，留空 `SMTP_SECURE`，客户端会自动升级 |
| 内网自签证书 | 追加 `SMTP_TLS_INSECURE=1`（公网禁用，启动会打警告） |

`SMTP_HELO` 建议填发件域名，部分服务商要求 EHLO 域名与 From 一致，否则 550。

启动日志会直接点出常见配漏：有 `SMTP_USER` 没 `SMTP_PASS`、`SMTP_FROM` 与账号不一致、QQ 域名提示。

线上已于 2026-12-07 配好并经真实投递验证（`smtp.qq.com:465`，901ms 投递成功，退出码 0）。授权码只写在服务器 `~/site.env`（600），**不进仓库**；要换码就重新生成后改这一处再 `bash ~/run-site.sh`。

### 2.2.1 上传图片的回收与配额

删帖、删单、删凭证会在事务落盘后立即回收不再被引用的图片，并释放配额。兜底还有两层：

- 进程每 `UPLOADS_GC_INTERVAL_HOURS`（默认 12）小时扫一次上传目录，删掉「无人引用且超过 `UPLOADS_GC_GRACE_HOURS`（默认 24）小时」的文件；
- 手动核对：`node scripts/uploads-gc.mjs`（预演，只统计）/ `--apply`（真删）。

配额默认每用户 20MB / 100 张，可用 `UPLOAD_USER_QUOTA_BYTES`、`UPLOAD_USER_MAX_FILES` 调整。恢复备份后建议跑一次预演，确认账本与磁盘一致。

### 2.3 SITE_ORIGIN —— 邮件链接不能靠猜

验证邮件/重置链接按 `SITE_ORIGIN` 拼；不填则按请求 Host 推断 —— 任何人只要伪造 `Host` 头，
就能让站点给用户发一封指向攻击者域名的「重置密码」邮件（v21 实测过）。

```bash
# 有域名和 HTTPS 时（最终形态）
SITE_ORIGIN=https://your-domain.example
# 还没域名、直连 IP 时也必须设，否则 Host 头劫持仍然成立
SITE_ORIGIN=http://175.24.207.162:9022
```

启动日志出现 `[mail] 未设置 SITE_ORIGIN` 就是在提醒这一项没配。

线上已设成 `http://175.24.207.162:9022`（2026-12-07）。实测伪造 `Host: evil.example.com` 请求找回密码，
邮件里的链接仍是 `http://175.24.207.162:9022/reset-password?token=…`。有域名和证书后改成 `https://…` 并把 `COOKIE_SECURE` 一起过一遍。

### 2.3.1 环境变量只维护一份：`~/site.env`

线上 `start-site.sh`、`run-site.sh`、`watchdog.sh` 都 `source ~/site.env`，变量只写在这一处（权限 600）。

之前三个脚本各写一遍，`watchdog.sh` 只带 `HOST/PORT/NODE_ENV`——半夜被 watchdog 接管一次，
`SITE_ORIGIN`（以及后来加的 SMTP_*）就悄悄消失了，Host 头劫持的修复等于自动撤销。
（`AUTH_DATA_FILE` 靠 cwd 落到同一个 `app/data/auth.json`，所以没出事，但依赖 cwd 本身就脆。）
现在改完 `site.env` 执行 `bash ~/run-site.sh` 即可；watchdog 拉起时也带同一份配置。

### 2.3.2 历史账号的 `status` 字段

`status` 是后加的字段，早期账号没有。`forgot-password` 只认 `status === 'ACTIVE'`，缺字段的账号会被静默跳过
（接口 200、邮件不来）。代码已改成「缺省按 ACTIVE 处理」，线上数据也于 2026-12-07 补齐（备份在 `~/auth-backup-*.json`）。
以后再遇到「某类账号收不到信」，先查这条。

### 2.4 COOKIE_SECURE —— 只在反代不转发协议时手动开

默认跟随请求协议（HTTPS 才加 Secure）。**若 TLS 在反代终结且不转发 `X-Forwarded-Proto`，保留默认会把登录挡在门外**，此时才设 `COOKIE_SECURE=1`。反过来，若你在 HTTP 上强设 `COOKIE_SECURE=1`，浏览器不会回传 Cookie，表现为「登录成功但立刻掉线」。

### 2.5 域名 + HTTPS 上线清单（v38 预备完成）

代码侧已就绪：HTTPS 请求自动附加 `Cross-Origin-Opener-Policy: same-origin` 与 `Strict-Transport-Security: max-age=31536000`；纯 HTTP 下不会下发这两项（浏览器会忽略 COOP 并刷控制台警告）。上线域名时按顺序做：

1. **DNS 与证书**：域名 A 记录指向服务器；用云厂商证书或 Let's Encrypt（certbot/acme.sh）申请证书并配置自动续期（续期失败要能被 §4.3 的巡检/告警发现）。
2. **前置反向代理**：推荐 Nginx/Caddy 终结 TLS 后转发到 `127.0.0.1:9022`：
   - 转发 `X-Forwarded-Proto: https`、`X-Real-IP`、`Host`；
   - 站点进程改为 `HOST=127.0.0.1` 只听回环，不再 `0.0.0.0` 裸露 9022。
3. **环境变量**（只改 `~/site.env`）：`SITE_ORIGIN=https://你的域名`；`TRUST_PROXY=1`（反代在本机）或精确代理 IP 列表；`COOKIE_SECURE` 保持留空（跟随协议；只有反代不转发 `X-Forwarded-Proto` 时才设 `1`）。改完 `bash ~/run-site.sh`，启动日志确认出现 `[net] TRUST_PROXY 已开启`。
4. **验收**：
   ```bash
   curl -sI https://你的域名/ | grep -iE 'strict-transport-security|cross-origin-opener-policy|x-frame-options|content-security-policy'
   curl -sI http://你的域名/ | head -3            # 应 301/308 跳转到 https
   curl -sI https://你的域名/api/health
   ```
   五项安全头（HSTS、COOP、CSP、X-Frame-Options、nosniff）齐全；伪造 `Host: evil.example.com` 请求找回密码，邮件链接仍指向 `SITE_ORIGIN`；登录后刷新不掉线（Cookie 带 Secure 且能回传）。
5. 上线后把 `EMAIL_VERIFY_REQUIRED` 与真实支付等事项按 §2.6 / §7 的节奏推进。

### 2.6 邮箱验证门禁（`EMAIL_VERIFY_REQUIRED`，v38 / v40）

- `EMAIL_VERIFY_REQUIRED=1` 时，发单（`POST /api/orders`）与接单（`POST /api/orders/:id/claim`）要求 `emailVerified === true`，否则 403「请先完成邮箱验证后再发单或接单」；管理员不受限。代码默认关闭（本地开发用），**线上 2026-12-18 起已在 `~/site.env` 设为 `1`**。
- 打开前先看覆盖情况：
  ```bash
  cd ~/app && . ~/site.env && ~/runtime/node/bin/node scripts/email-verify-report.mjs --full
  ```
  输出 ACTIVE 账号的已验证/未验证数量与脱敏名单。未验证账号登录后：
  - 左侧栏账号区会显示「邮箱未验证 · 去验证 →」入口（v39），点击跳到个人中心「邮箱验证」面板；
  - 个人中心可「发送验证邮件」（24 小时内有效）；`#verify` 可直接定位该面板。
- **演示账号补验证（v40）**：仓库文档里的演示账号并不是真实邮箱，用脚本按白名单一次性标记已验证（只改 `emailVerified/emailVerifiedAt/updatedAt` 并清掉这些账号的未用验证 token，先备份 `auth.json`，不改密码）：
  ```bash
  cd ~/app && . ~/site.env && ~/runtime/node/bin/node scripts/verify-demo-emails.mjs          # 预览
  cd ~/app && . ~/site.env && ~/runtime/node/bin/node scripts/verify-demo-emails.mjs --yes --backup-dir ~/backups
  ```
  白名单：`admin@qq.com`、`demo-admin@example.com`、`1744590013@qq.com`、`liming@qq.com`、`wangfang@qq.com`、`chenjie@qq.com`、`zhaomin@qq.com`、`demo@example.com`、`runner@example.com`。真实注册用户不在白名单内，仍需走邮件验证。
- 2026-12-18 线上状态：上述演示/管理员账号已全部标记；ACTIVE 15 人中已验证 8（53.3%），剩余 7 个为历史测试注册号（`114214@qq.com`、`1@1.com`、`kk@qq.com`、`123@qq.com`、`13131159199@qq.com`、`17876795687@163.com`、`george260224@outlook.com`）。给它们发单/接单会 403，登录后按侧栏提示验证即可。
- 回滚：把 `~/site.env` 里 `EMAIL_VERIFY_REQUIRED` 改回 `0` 并重启服务即可（`kill` 当前 app 进程后 `setsid bash ~/start-detached.sh`）。
- 年龄确认与第三方实名核验（v41）见 §2.7。

### 2.7 年龄门禁与第三方实名核验（v41）

- **注册年龄确认**：`POST /api/auth/register` 必须同时带 `acceptTerms=true` 与 `ageConfirmed=true`，否则 400；用户记录落库 `ageConfirmed/ageConfirmedAt/ageConfirmedIp`。注册页有两个必勾选框（协议、年满 18 周岁），未勾选按钮禁用。
- **实名 18 周岁兜底**：实名提交仍按身份证出生日期计算年龄，未满 18 周岁直接 400「需年满 18 周岁才能实名认证」；未实名不能发单/接单，所以即使自报确认不实也无法参与交易。
- **第三方核验渠道**（默认 `REALNAME_PROVIDER=manual`，只做本地格式/校验位/年龄 + 人工审核，不发任何外部请求）：
  ```bash
  REALNAME_PROVIDER=http
  REALNAME_PROVIDER_URL=https://核验网关.example/verify
  REALNAME_PROVIDER_TOKEN=<供应商令牌>
  REALNAME_PROVIDER_TIMEOUT_MS=8000
  ```
  协议：站点 `POST` JSON `{ name, idNumber, userId }`，带 `Authorization: Bearer <token>` 与 `X-Provider-Signature: hex(HMAC-SHA256(token, 原始请求体))`；网关返回 `{ verified: true|false, requestId?, reason? }`。
  - 只有 `verified=true` 才落 `realname.status=PENDING` 并记录 `provider/providerRequestId/providerCheckedAt`，仍由管理员最终审核；
  - `verified=false` 返回 422 且不落实名记录；超时/非 2xx/报文异常返回 503 **失败关闭**（不会静默退回人工）；
  - 生产环境（`NODE_ENV=production`）要求 `https://`；证件号只在内存转发，不写日志、不落盘。
- 当前线上保持 `manual`；启用 `http` 前先用供应商沙箱跑通并同步更新协议/隐私文本（新增支付/核验共享信息说明）。

### 2.8 渠道退款任务与人工重推（v42）

- **口径分层**：流水 `status=REFUNDED` 是业务口径（订单完成/取消/超时/放弃/封禁结算时立即写入，订单快照继续镜像它）；渠道资金是否退回看 `refund.status`：`PENDING`（待渠道受理/确认）→ `SUCCESS`（已退回，带 `channelRefundNo` 与 `succeededAt`）或 `FAILED`（`manual=true` 表示自动重试已放弃，等人工）。`FORFEITED` 不走渠道退款；`demo` 渠道不产生 `refund` 子对象，维持同步退回。
- **执行**：`server.js` 启动后每 `PAYMENT_REFUND_INTERVAL_MS`（默认 15s）由 `src/payments/refund-worker.mjs` 扫描到期任务：新任务/可重试失败调 `channel.refund()`（退款单号 `refund.no` 即渠道 `out_refund_no`，重推幂等）；渠道返回受理中（`PENDING`）则按 `PAYMENT_REFUND_QUERY_AFTER_MS`（默认 5 分钟）改走 `channel.queryRefund()` 补查；可重试失败按 30s→2m→10m→1h→6h 退避，累计 8 次仍失败或不可重试失败直接 `FAILED + manual`。可用 `PAYMENT_REFUND_WORKER=0` 关闭进程内 worker。
- **回调**：`POST /api/payments/notify/:provider` 在验签后按 `event` 分发，除 `payment.paid` 外支持 `refund.succeeded` / `refund.failed`（字段：`refundNo`、`channelRefundNo?`、`amountCents`、`currency`、`reason?`、`retryable?`）；金额/币种/渠道与本地不一致返回 409 不落账，已 `SUCCESS` 的退款再收到任何结果幂等忽略（不回退）。
- **人工排查/重推**（`~/app` 下先 `. ~/site.env`）：
  ```bash
  ~/runtime/node/bin/node scripts/pay-refunds.mjs --once                 # 手动跑一轮（cron 兜底/关闭 worker 时）
  ~/runtime/node/bin/node scripts/pay-refunds.mjs --retry <payId> --json # 重置并重推一笔转人工/卡住的退款
  ~/runtime/node/bin/node scripts/pay-refunds.mjs --now <ISO> --limit 5  # 排障模拟时间
  grep -n "\"manual\": true" data/payments.json                         # 找转人工的退款流水
  ```
  退出码：0 正常 / 1 执行失败 / 2 用法错误。`--retry` 会把 `refund` 重置为 `PENDING`（清 `manual`、`attempts`、`queries`、`error`）并用同一 `refund.no` 重推，不会重复退款。
- **模拟/测试**（仅联调与测试，生产不配即 `sync`）：`PAYMENT_SANDBOX_REFUND_MODE=sync|pending|retry|fatal`（默认 sync 同步成功；pending 受理后等回调/查询；retry 前 `PAYMENT_SANDBOX_RETRY_FAILS` 次可重试失败后成功；fatal 不可重试失败）。
- **v43 已补齐**：日终对账（§2.9）、`ops-watch` 的 `refund:failed`/`refund:stuck`/`reconcile:*` 告警、前端退款子状态文案、管理台「支付退款」页签与人工重推、渠道回调契约泛化（`verifyNotify`/`fetchBill`）。
- **真实渠道仍需**：按 `src/payments/channels/index.mjs` 契约新增 `channels/wechat.mjs` / `channels/alipay.mjs`（`verifyNotify` 验签并转标准事件、`fetchBill` 拉渠道日终账单、退款/查询 API）；商户号、证书与域名 HTTPS 到位前线上保持 `demo`。

### 2.9 日终对账、退款巡检与管理台重推（v43）


- **对账口径**：按北京时间自然日 `[00:00, 次日 00:00)`，比较三方——渠道账单行（`channel.fetchBill({date})`，`PAY`/`REFUND`，仅 `SUCCESS`）、本地 `payments.json` 流水与订单 `orders.deposits` 快照。差异分 6 类：`only_channel`（渠道有本地无）、`only_local`（本地已入账/已退款且当日无账单）、`amount_mismatch`、`status_mismatch`（状态或入账日期与对账日不符）、`duplicate_trade`、`snapshot_drift`（订单快照与流水不一致）。
- **命令**（`~/app` 下先 `. ~/site.env`）：
  ```bash
  ~/runtime/node/bin/node scripts/pay-reconcile.mjs                          # 默认北京时间昨天，输出 reports/reconcile/reconcile-<date>.json
  ~/runtime/node/bin/node scripts/pay-reconcile.mjs --date 2026-12-17 --json  # 指定日期 / 机器可读输出
  ~/runtime/node/bin/node scripts/pay-reconcile.mjs --fix-snapshots           # 仅修快照漂移（状态/金额/refundedAt/forfeitedAt，要求 paymentId 指向同单）
  ~/runtime/node/bin/node scripts/pay-reconcile.mjs --provider sandbox --bill-file /tmp/bill.json  # 用账单文件对账（联调/差异复现）
  ```
  退出码 0 平账 / 1 有差异 / 2 用法或执行错误；`--out <dir>` 或 `PAYMENT_RECONCILE_DIR` 可改输出目录。`sandbox` 的 `fetchBill` 由本地流水投影（只用于跑通链路与发现快照漂移），**不能替代真实渠道账单**；`demo` 渠道无网关流水，生成 `providers: []` 的空平账报告。`--fix-snapshots` 只动订单快照、不改流水与渠道资金状态。
- **线上 cron**：每日 02:10 生成前一天的平账报告（先于 03:00 巡检宽限截止）：
  ```cron
  10 2 * * * /bin/bash -c '. /home/s24103160129/site.env; cd /home/s24103160129/app && /home/s24103160129/runtime/node/bin/node scripts/pay-reconcile.mjs >> /home/s24103160129/pay-reconcile.log 2>&1'
  ```
- **巡检告警（`ops-watch` 新增 3 类）**：
  - `refund:failed`：`refund.status=FAILED` 且已转人工（`manual=true` 或无 `nextTryAt`），或 `manual=true` 但状态不是 `SUCCESS/PENDING`；需按 §2.8 人工排查重推（管理台「支付退款」页签或 `pay-refunds.mjs --retry`）。
  - `refund:stuck`：`refund.status=PENDING` 超过 `OPS_REFUND_STUCK_MINUTES`（默认 30）分钟无进展（从 `requestedAt/refundedAt/updatedAt/createdAt` 起算）。
  - `reconcile:missing` / `reconcile:diff`：应有日期（北京时间昨天；00:00–03:00 宽限为前天）在 `OPS_RECONCILE_DIR`（默认 `reports/reconcile`）缺报告/报告不可解析，或 `ok=false`/`summary.diffs>0`。`OPS_RECONCILE_REQUIRED=0` 可关闭对账检查（仅调试/未接真实渠道时临时使用）。
- **管理台**：`/admin.html` 新增「支付退款」页签（`GET /api/admin/payments?status&refund&limit&offset`）——按流水状态（ALL/PENDING/PAID/REFUNDED/FORFEITED/EXPIRED）与退款子状态（ALL/PENDING/SUCCESS/FAILED/MANUAL）筛选，显示统计、渠道、退款单号、重试/查询次数与下次时间；非 `SUCCESS` 的退款可点「重推退款」（`POST /api/admin/payments/:id/retry-refund`：重置为 `PENDING` 清 `manual/attempts/queries/error`，用同一 `refund.no` 立即跑一轮退款批处理，前端 `pay.html` 同时显示「退款处理中/退款异常/已原路退回」）。总览接口 `GET /api/admin/overview` 同步返回 `payments` 统计。
- **演示管理员口令**：`scripts/ensure-demo-admin.mjs` 不再内置口令，只读环境变量 `DEMO_ADMIN_PASSWORD`（≥12 位）；`--reset` 重写 `passwordHash` 并清理该账号会话，`--remove` 删除。口令只写在 `~/site.env` 或临时 `export`，不得写入仓库/文档/脚本。
- **前端**：订单接口在 `buyerDeposit/providerDeposit` 快照上附带 `refundStatus`/`refundManual`（不暴露 `paymentId`），`order.html`、`my-orders.html`、`pay.html` 据此显示退款进度与转人工提示。

## 3. 升级流程

```bash
# 1) 本地打包（不含 data/、backups/、deploy/、node_modules）
tar -czf app.tar.gz --exclude=data --exclude=backups --exclude=deploy --exclude=node_modules .

# 2) 上传后在服务器执行：先停服务 → 三重备份 → 解包到 app.new → 迁数据 → 切换 → 启动
#    沿用已有的 r*_upgrade_*.sh 结构；核心是「切换前 data 已备份、切换后立即自检」

# 3) 自检（缺一不可）
curl -s http://127.0.0.1:9022/api/health          # {"ok":true,"data":"ok"}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9022/            # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9022/api/orders  # 200/401 均可，不能 500
node scripts/backup.mjs --dry-run                  # 确认 13 份业务 JSON + uploads.json + uploads/ 都在清单里
node scripts/release-manifest.mjs > /tmp/expect.sha # 本地生成发布清单（server.js/package.json/*.html/assets/src/scripts 全量）
node scripts/release-manifest.mjs --check /tmp/expect.sha   # 在线上 ~/app 执行，全部一致才继续
node scripts/backup-check.mjs --dir ~/backups      # 回读最新归档，校验 manifest/sha256 且当前数据文件无遗漏
```

> 部署后的 sha256 核对清单必须覆盖 `server.js`、`*.html`、`assets/`、`src/`、**`scripts/` 全量（含 `scripts/lib/`）与 `package.json`**。
> 只核对前四类会让线上运维脚本（备份 / 种子 / site-check / 迁移）悄悄停在旧版——2026-12-16 第四轮检查就发现线上 `scripts/backup.mjs` 落后、归档漏了 `payments.json`。
> 核对命令：`(cd ~/app && find server.js package.json ./*.html assets src scripts -type f | sort | xargs sha256sum)` 与本地同口径结果比对。

启动日志应依次出现：`发单平台已启动` → `[net] TRUST_PROXY ...` → `[mail] SMTP 通道 ...` → `[uploads] 图片目录 ...` → `[uploads] 垃圾回收 ...` → `[http] 监听 ...`。缺 `[net]` 或看到 `[mail] 未配置 SMTP_HOST`，说明 §2 有项没配。

## 4. 备份与恢复

```bash
node scripts/backup.mjs                 # 归档 14 份 JSON（13 份业务数据 + uploads.json）+ uploads/ + manifest.json
node scripts/backup.mjs --dry-run       # 只看清单，不写文件
node scripts/backup.mjs --keep 30       # 保留 30 份（默认 10）
node scripts/backup.mjs --mirror /mnt/bk2 --keep 14   # 成功后同时复制一份到镜像目录（另一块盘/NAS/同步目录）
node scripts/backup-check.mjs --dir backups           # 回读最新归档并核对（cron 每次备份后跑）
node scripts/restore-drill.mjs --dir backups          # 恢复演练：解到临时目录 + 健康检查 + 保证金对账（不碰 data/）
```

- 线上 cron 现状（2026-12-17 起）：
  - `25 3 * * *` 备份（`--out ~/backups --mirror ~/backups-mirror --keep 14`）；
  - `35 3 * * *` `backup-check` 回读校验；
  - `40 3 * * 0` 每周日 `restore-drill --dir ~/backups` 恢复演练（输出追加到 `~/backup.log`）。
  每日只产出一份归档，镜像目录保留同名副本。
- **异地/NAS（v41 工具已落地）**：镜像目录必须与主备份不在同一块盘（挂载第二块盘/NAS/云盘同步目录），再用 `scripts/offsite-sync.mjs` 推到真正的第二故障域：
  ```bash
  node scripts/offsite-sync.mjs --from backups --to /mnt/nas/backup --keep 14     # 本地/挂载 NAS：复制 + sha256 校验 + 清理旧副本
  node scripts/offsite-sync.mjs --from backups --to rclone:nas:backup            # rclone 远端：copyto + size 校验
  node scripts/offsite-sync.mjs --from backups --to rsync:user@host:/srv/backup  # rsync over SSH（--checksum）
  ```
  也可用 `OPS_OFFSITE_TARGET` 设默认目标；`--dry-run` 只预览。NAS 挂载到本机某目录时，把该目录填到 `~/site.env` 的 `OPS_OFFSITE_DIR`，巡检会要求最新归档已出现在那里（缺失报 `offsite:missing`），并在备份 cron 后追加一次 `offsite-sync.mjs`。**当前线上尚未挂载外部 NAS，也没有配置 `OPS_OFFSITE_DIR`**；开发机仍用 `bash deploy/pull_offsite.sh` 拉最新归档到工作区 `offsite-backups/` 作为第二机器副本（手动/按需执行，演示前 `deploy/demo_prepare.sh` 会先拉一次）。
- **恢复演练**：`restore-drill.mjs` 校验归档 → 解包到系统临时目录 → 复核每个文件/图片 sha256 → 把 13+1 份数据指到临时目录跑 `checkDataHealth()` → 按流水与订单 `deposits` 快照对账（paymentId/状态/金额一致、已结束订单无 PAID 残留）。任何一步失败退出码 1；每周自动跑一次，结果留在 `~/backup.log`。

### 4.2 备份为什么必须回读校验

2026-12-16 第四轮检查发现线上旧版 `backup.mjs` 漏打包 `payments.json`，但 cron 每天照样退出 0、日志照样写「已生成」。现在有三道保险：

1. 备份源清单只在 `scripts/lib/backup-sources.mjs` 维护一份，`backup.mjs`、`backup-check.mjs`、`restore-drill.mjs` 共用；
2. `backup-check.mjs` 会把归档的 manifest 与实际内容逐个对 sha256，并对照当前 `data/` 里现存的数据文件——**现存的任何一个没进归档就判失败**；
3. `ops-watch.mjs` 每 10 分钟巡检，最新归档缺失/过期（>26h）/校验失败都会邮件告警（见 §4.3）。

### 4.3 巡检告警与日志切割（v38 / v39）

```bash
# 手动巡检一次（不写状态、不发信）
cd ~/app && . ~/site.env && ~/runtime/node/bin/node scripts/ops-watch.mjs --dry-run
# 线上 cron（已配置，2026-12-16 起）每 10 分钟：
#   */10 * * * * /bin/bash -c '. /home/s24103160129/site.env; cd /home/s24103160129/app && OPS_BACKUP_DIR=/home/s24103160129/backups OPS_MIRROR_DIR=/home/s24103160129/backups-mirror OPS_DISK_PATH=/home/s24103160129/app /home/s24103160129/runtime/node/bin/node scripts/ops-watch.mjs >> /home/s24103160129/ops-watch.log 2>&1'
```

- 检查项（v43 起共 8 类）：
  1. `/api/health` 200 且 data ok；
  2. 磁盘占用 ≤ `OPS_DISK_WARN_PCT`（默认 85%）；
  3. 最新备份 ≤ `OPS_BACKUP_MAX_AGE_HOURS`（默认 26h）且通过 backup-check；
  4. 配置了镜像目录时最新归档必须已镜像；配置了 `OPS_OFFSITE_DIR` 时最新归档必须已同步到异地目录；
  5. 任一 JSON 数据文件超过 `OPS_DATA_MAX_MB`（默认 20MB）——达到 `§7` 的迁移评估条件；
  6. 实名待审超过 `OPS_REVIEW_SLA_HOURS`（默认 24h）或注销冷静期已届满未清理（提醒到管理台处理）；
  7. 渠道退款：`refund:failed`（FAILED 且转人工/无下次重试）与 `refund:stuck`（PENDING 超过 `OPS_REFUND_STUCK_MINUTES`，默认 30 分钟）——见 §2.9；
  8. 日终对账：应有日期缺报告/报告不可解析（`reconcile:missing`）或报告不平时（`reconcile:diff`）——读 `OPS_RECONCILE_DIR`（默认 `reports/reconcile`），`OPS_RECONCILE_REQUIRED=0` 可关闭。
- **注意备份目录**：线上备份在 `~/backups`（不是 `~/app/backups`），所以 cron 里必须显式给 `OPS_BACKUP_DIR=~/backups`、`OPS_MIRROR_DIR=~/backups-mirror`、`OPS_DISK_PATH=~/app`，否则巡检会误报「没有归档」或跳过磁盘检查（2026-12-16 上线时踩过，已修正）。
- 告警邮件发到 `OPS_ALERT_EMAIL`（未配则用 `SMTP_FROM`，即站点自己的 QQ 邮箱），主题带 `[交易站点巡检]`；新异常立即发，持续异常每 360 分钟重发一次（`OPS_ALERT_COOLDOWN_MINUTES`），恢复时发「已恢复」。状态在 `data/.ops-watch-state.json`。未配置 SMTP 时邮件只落 `data/outbox`。
- **群机器人（v41）**：在 `~/site.env` 增加 `export OPS_ALERT_WEBHOOK_URL="https://..."` 即可与邮件并行推送（`OPS_ALERT_WEBHOOK_TYPE=auto` 按域名自动识别企业微信 `qyapi.weixin.qq.com`、钉钉 `oapi.dingtalk.com`、飞书 `open.feishu.cn`，其余按通用 JSON；也可显式指定 `wecom|dingtalk|feishu|generic`）。企业微信/钉钉返回 `errcode≠0`、飞书返回 `code≠0`、HTTP 非 2xx 或超时都记为失败并在日志提示，但不会阻塞邮件发送。**当前线上未配置群机器人地址**（需要先在群内创建机器人并复制 webhook 地址）。
- 2026-12-17 起线上 `~/site.env` 显式写入 `export OPS_ALERT_EMAIL="1744590013@qq.com"`（站点管理员常用 QQ 邮箱，与 SMTP 发信账号一致）；要换收件人改这一行即可，改完无需重启服务，cron 下次执行自动生效。2026-12-18 已用 `mail-check --to` 实测该地址可收信（SMTP 直投 780ms），并试跑 `ops-watch --dry-run` 全部正常。
- 日志切割（copytruncate，不重启进程）：
  ```bash
  # 每周日 04:05：超过 5MB 的日志复制到 .1 并截断原文件，保留 3 份
  # crontab: 5 4 * * 0 cd ~/app && ~/runtime/node/bin/node scripts/log-rotate.mjs --files ~/app.log,~/watchdog.log,~/backup.log,~/ops-watch.log --max-bytes 5242880 --keep 3 >> ~/ops-watch.log 2>&1
  ```

- 归档里 `uploads/` 是相对路径，`UPLOAD_DIR=data/uploads`（默认）时可直接恢复；自定义过目录的，先解到临时目录再挪。
- 建议 cron 每日一次并 `--out` 到独立盘；只有 JSON 没有图片的备份是**不完整**的，帖子附图会 404。

恢复（先停服务）：

```bash
tmux kill-session -t site9022
tar -xzf backups/data-20261206-220000.tar.gz -C $APP/data   # JSON + uploads 一起回去
cd $APP && HOST=0.0.0.0 PORT=9022 TRUST_PROXY=1 node server.js
curl -s http://127.0.0.1:9022/api/health
```

## 4.1 注销申请到期处理

- 用户提交注销后有 **30 天冷静期**（个人中心「账号安全」可随时撤销）；期间后台只显示「注销中」，不提供清理按钮。
- 冷静期届满后（`deletionScheduledAt <= 当前时间`）：
  1. 后台 `/admin.html` →「用户」：状态列显示「注销中」，操作列出现 **「完成注销清理」**，确认后调用 `POST /api/admin/users/:id/purge`；
  2. 或在服务器上批量：`node scripts/purge-accounts.mjs` 先预览到期名单，`--yes` 会先调用 `scripts/backup.mjs` 备份再逐个清理（线上在 `~/app` 下用 `~/runtime/node/bin/node`，环境变量沿用 `~/site.env`）。
- 「清理」是**匿名化**：邮箱改为 `deleted-<userId>@deleted.invalid`、称呼「已注销用户」、密码作废、实名 / 主页装扮 / 关注 / 收藏清除、会话吊销、状态置 `DELETED`；订单、帖子、评价、保证金流水保留用于对账与举证；原邮箱随即释放，可重新注册。
- 管理员账号不能直接清理（需先降为普通用户）；不要直接手改 `auth.json` 删用户，否则帖子 / 订单 / 支付会留下悬空引用。
- 概览页「待处理注销」显示待办数量与已到期数量，作为每日巡检的入口。

### 4.4 演示数据基线与一键还原（v40）

答辩/演练前把站点恢复到固定基线（演示账号、订单、帖子、保证金流水与上传图片都回到快照时刻，演练中产生的测试注册/订单不会留在台面上）。

```bash
cd ~/app
# 1) 从当前数据建基线（含 14 份 JSON + uploads/ + baseline.json 清单；已有基线需加 --force 刷新）
~/runtime/node/bin/node scripts/demo-reset.mjs --snapshot --baseline ~/demo-baseline
# 2) 对比当前数据与基线（逐份 sha256；不一致退出码 1）
~/runtime/node/bin/node scripts/demo-reset.mjs --check --baseline ~/demo-baseline
# 3) 预览还原
~/runtime/node/bin/node scripts/demo-reset.mjs --restore --baseline ~/demo-baseline --backup-dir ~/backups
# 4) 真正还原（--yes 才写；先调用 backup.mjs 打包当前数据到 ~/backups，再按文件原子替换）
~/runtime/node/bin/node scripts/demo-reset.mjs --restore --yes --baseline ~/demo-baseline --backup-dir ~/backups
```

- 适合「每场演示前」执行一次；还原后刷新浏览器即可，无需重启服务（单实例读取缓存按 inode/mtime/size 失效）。
- 基线在 `~/demo-baseline`（站点目录外），本地基线放在 `demo-baseline/`（已 `.gitignore`，不要提交）。
- 还原会覆盖 `auth.json`，快照之后新注册的账号会消失；演示账号的已验证状态以基线为准（线上基线是补完邮箱验证后创建的）。
- 2026-12-18 线上已建立 `~/demo-baseline` 并实际执行过一次还原演练：还原前后 `--check` 一致、健康检查 200，还原前自动备份在 `~/backups`。
- **固定流程（v41 一键脚本，v43 起带 `--retime`）**：在开发机工作区执行 `bash deploy/demo_prepare.sh`，依次完成：拉取线上最新归档到 `offsite-backups/` 并校验 → 线上 `demo-reset --restore --yes --retime --baseline ~/demo-baseline --backup-dir ~/backups --mirror-dir ~/backups-mirror` → `--check` 与 `/api/health`、`ops-watch --dry-run`。还原后刷新浏览器即可。
- **基线续期 `--retime`（v43）**：基线是某一时刻的快照，隔几天再用时 `OPEN` 单（7 天 TTL）与 `PENDING` 流水会被惰性扫单直接关闭，答辩时大厅空着。`--retime` 在还原前把基线 JSON 里**不晚于当前时间**的 ISO 时间戳整体平移（`orders.json`/`payments.json` 以各自最新 `createdAt` 对齐到 20 分钟前，其它文件最新过去时间对齐到 5 分钟前；晚于当前的时间如会话 `expiresAt` 不动），并更新 `baseline.json` 的 `size/sha256/retimedAt/retime`；演示数据相对间隔保留（如订单—支付相隔 1 分钟）。必须与 `--restore --yes` 同用，`--check` 随后应通过。

## 5. 发布前的闸门

```bash
node scripts/verify.mjs        # 10 个阶段，0 违规才算过
npx vitest run                 # 85 文件 / 334 项
node scripts/e2e-smoke.mjs     # 17 步 API 全链路（自起临时服务）
node scripts/ui-smoke.mjs      # Playwright 浏览器冒烟：25 项（含注册→发单→发布保证金→管理台审核与支付退款页签→接单→接单保证金；需 npm install 与 npx playwright install chromium）
```

口径注意：`scope` 与 `test_integrity` 是**对着 git 工作区算 diff** 的——

- 工作区应保持干净：每个迭代一个提交，闸门只审这一次的改动；
- 若 `scope` 报「越界文件」列出的是整批历史文件，说明工作区积了未提交的改动，先提交再跑，而不是去放宽任务卡；
- **不要为了让闸门变绿去改 `scripts/verify.mjs` / `package.json`**：这两个在 `policy.protected_paths` 里，属人工闸门，改它们本身就会被 `scope` 判违规。

## 6. 故障排查

| 症状 | 判据 | 处理 |
|---|---|---|
| 用户说收不到验证邮件 | `data/outbox/` 有 `.eml` | 没配 `SMTP_HOST`，按 §2.2 配好并跑 `mail-check` |
| 邮件接口 503「邮件服务暂不可用」 | 服务端日志有 `SMTP 返回 5xx` | 口令/授权码错、发件域名未验证、端口口径错（465 却按 587 配） |
| 登录成功但立刻掉线 | 响应 Set-Cookie 带 `Secure`，站点是 http | 去掉 `COOKIE_SECURE`，或让反代转发 `X-Forwarded-Proto` |
| 所有人都被限流/同 IP | `[net] 收到转发头但 TRUST_PROXY 未开启` | 按 §2.1 开 `TRUST_PROXY` |
| 接口 503「数据文件异常」 | `/api/health` 同样 503 | `data/*.json` 被改坏，用最近备份恢复；不要手改 JSON 补字段 |
| 帖子附图 404 | `data/uploads/` 里没有对应文件 | 恢复备份时漏了 `uploads/`，见 §4 |
| 抢单大厅一直「没有订单」 | `/api/orders` 返回 200 且 `total=0` | 惰性扫单会释放超时单；确认 `ORDER_OPEN_TTL_HOURS` 与系统时间 |

## 7. 容量、日志与演进（v38）

- **JSON 单实例边界**：所有写操作在进程内串行（`mutateStore` 写锁）；单文件整份读写，`data/*.json` 增长到数 MB 后每次写都会明显变慢。观测口径：`du -h data/*.json`、备份时长、请求 p95；`ops-watch` 会在任一业务 JSON 超过 `OPS_DATA_MAX_MB`（默认 20MB）时主动发信告警（v39）。
- **迁移到 SQLite/Postgres 的触发条件**（满足任一即应启动，不再继续堆 JSON）：
  1. 任一份业务 JSON 超过 **20 MB**，或备份（打包+sha256 回读）时长超过 30 秒；
  2. 需要多实例/多进程部署或零停机发布；
  3. 需要按时间范围/多条件聚合查询（对账报表、运营统计）而现有接口开始全量扫文件；
  4. 单日写到触顶（`ORDER_SWEEP_INTERVAL_MS` 扫单与写锁开始出现可感知排队）。
- **图片**：`data/uploads/` 持续增长时，先看 `scripts/uploads-gc.mjs` 预演与孤图回收；单目录超过约 10 万张或磁盘告警频繁时，再考虑按用户/日期分片或对象存储（届时备份脚本需同步支持远端拉取）。
- **日志**：`~/app.log`、`~/watchdog.log`、`~/backup.log`、`~/ops-watch.log` 由 `scripts/log-rotate.mjs` 每周切割（见 §4.3），单份上限 5MB、保留 3 份；`ops-watch` 会在磁盘 >85% 时告警。
- **v41 已落地（代码与本地验证）**：沙箱支付网关闭环与验签回调、注册年龄确认 + 第三方实名核验适配器、NAS/rclone/rsync 异地同步脚本与巡检项、群机器人告警、一键演示准备脚本。
- **v42 第一步已落地（代码与本地验证）**：渠道退款任务（流水 `refund` 子状态、`refund-worker` 进程内定时器 + `scripts/pay-refunds.mjs` 手动/重推、`refund.succeeded/failed` 回调事件、退避重试与转人工、沙箱退款模拟）；线上仍 `PAYMENT_PROVIDER=demo`，无真实资金流。
- **v43 已落地**：日终对账脚本与报告、巡检退款/对账 3 类告警、前端退款子状态文案、管理台支付退款视图/重推、回调契约泛化（`verifyNotify`/`fetchBill`）、演示基线 `--retime`、演示管理员口令去硬编码；线上 `demo` 模式下每日生成空平账报告，真实渠道适配器仍待商户资质。
- **仍需外部条件才能生效**：真实支付商户号/证书与渠道适配（`docs/payment-gateway-plan.md` §5）、第三方实名供应商账号与合规文本更新、NAS/对象存储目的地与备份 cron 接入、群机器人 webhook 地址、域名与 HTTPS（按毕业作品阶段暂缓）。
