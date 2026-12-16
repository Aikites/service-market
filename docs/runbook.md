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

## 5. 发布前的闸门

```bash
node scripts/verify.mjs        # 10 个阶段，0 违规才算过
npx vitest run                 # 72 文件 / 291 项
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
