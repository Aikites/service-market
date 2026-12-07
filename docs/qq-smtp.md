# QQ 邮箱 SMTP 授权码：生成步骤与线上配置

本站用 QQ 邮箱 `1744590013@qq.com` 作发件账号，发验证邮件、找回密码、改密确认。
`SMTP_PASS` 要填的是**授权码**，不是 QQ 登录密码——填密码会一直被拒（`535 Login fail`）。

## 1. 生成授权码（网页版，约 2 分钟）

1. 浏览器打开 <https://mail.qq.com>，用 `1744590013` 登录。
2. 右上角 **设置** → **账户**（新版界面是「设置 → 账号与安全 → 安全设置」，两个入口都能到同一页）。
3. 往下找到 **POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务** 这一段。
4. 点 **IMAP/SMTP 服务**（或 POP3/SMTP 服务）右侧的 **开启**。
5. 按弹窗提示做身份验证：一般是向页面给出的号码**发送一条指定内容的短信**（0.1 元/条，运营商收）；
   也可以走 QQ 安全中心的密保验证。必须先绑定密保手机，否则这一步过不去。
6. 验证通过后，页面弹出 **16 位授权码**（形如 `abcd efgh ijkl mnop`，字母为主，可能有数字）。
   **只显示这一次**，立刻复制到记事本。空格可留可去，脚本会自己清掉。
7. 关掉弹窗后想再看：同一位置点 **生成授权码**，会作废旧码、给一个新码。

手机端路径：QQ 邮箱 App → 我的 → 设置 → 账号 → 收发信协议 → 开启 IMAP/SMTP → 生成授权码。

> 常见卡点
> - 「当前账号未绑定密保手机」：去 <https://aq.qq.com> 绑定后再回来。
> - 提示「操作频繁」：等 10 分钟再试，别连续点。
> - 复制时带了换行或前后空格：脚本会 trim，但换行夹在中间会认证失败，重新复制一次。

## 2. 填到服务器上

线上环境变量集中在 `~/site.env`（`start-site.sh`、`run-site.sh`、`watchdog.sh` 都 source 它）。
把 `site.env` 里这段的注释去掉、填上授权码：

```bash
export SMTP_HOST=smtp.qq.com
export SMTP_PORT=465
export SMTP_SECURE=1
export SMTP_USER=1744590013@qq.com
export SMTP_PASS='这里粘贴16位授权码'
export SMTP_FROM=1744590013@qq.com
export SMTP_HELO=qq.com
```

改完重启（watchdog 每分钟会检查，但别等它，直接重启更快）：

```bash
bash ~/run-site.sh
```

启动日志应出现：

```
[mail] SMTP 通道：smtp.qq.com:465（implicit TLS），发件人 1744590013@qq.com
```

仍是 `[mail] 未配置 SMTP_HOST`，说明 `site.env` 没被读到或注释没去掉。

## 3. 自检

```bash
# 协议级：本地 SMTP sink，验 STARTTLS + AUTH + DATA，不依赖网络
cd ~/app && ~/runtime/node/bin/node scripts/mail-check.mjs --self-test

# 真实投递：用当前环境变量真发一封
cd ~/app && ~/runtime/node/bin/node scripts/mail-check.mjs --to 1744590013@qq.com
```

第二条打印 `已投递` 后去收件箱看（可能在「垃圾邮件」，第一次发信容易进）。
收到就说明整条链路通了，注册验证、找回密码、改密确认都会用这个通道。

## 4. 端口口径

| 场景 | 配置 |
|---|---|
| QQ 邮箱（推荐） | `SMTP_PORT=465` + `SMTP_SECURE=1`，一上来就 TLS |
| 587 | 留空 `SMTP_SECURE`，客户端自动 STARTTLS |
| 内网自签证书 | 另加 `SMTP_TLS_INSECURE=1`，公网禁用 |

## 5. 出问题怎么查

| 现象 | 原因 |
|---|---|
| `535 Login fail` | `SMTP_PASS` 填成了登录密码，或授权码已作废 |
| `550` / `553` | `SMTP_FROM` 与 `SMTP_USER` 不一致，QQ 要求同一账号 |
| 连接超时 | 服务器出网 465 被封；换 587（STARTTLS）试 |
| 接口 200 但收不到信 | 该账号 `status` 不是 `ACTIVE`，或邮箱写错；看 `data/outbox` 是否有落盘 |
