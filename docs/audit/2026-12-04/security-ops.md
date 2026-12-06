# 安全与运维检查

## 当前已做

- 密码：scrypt（N=16384/r=8/p=1，16 字节盐，64 字节 key）
- 会话：服务端 session，token 只存 SHA-256
- Cookie：`sm_session`、HttpOnly、SameSite=Lax、Path=/、7 天；生产环境 Secure
- 写接口：`requireUser`/`requireAdmin` 从服务端会话取身份
- 同源检查：带 Origin 的 POST 必须与 Host 同源
- 登录限流：IP + email，1 分钟 5 次失败
- 订单：先到先得，JSON store 串行队列，防双接单
- 评价：只有 COMPLETED 订单的买卖双方能评，一人一次
- 管理员：不能改自己的角色；最后一个管理员不能降级
- 默认 HOST 已改为 127.0.0.1，避免误暴露局域网

## 仍需处理

### 1. 错误信息（已处理）

`server.js` 两处兜底 catch 已改为固定文案 `服务暂时不可用`，堆栈只写服务端日志；legacy 竞标接口数据缺失时返回固定 503，不再透出 `chain/`、`tasks/` 路径。

### 2. CSRF

当前依赖 SameSite=Lax + Origin 检查 + Fetch Metadata（缺 `Origin` 且 `Sec-Fetch-Site: cross-site` 直接 403），没有 CSRF token。v0 可接受；如果要公开上线，建议补 token 或严格 SameSite=Strict 评估。

### 3. 管理员审计

改角色、删帖、删除内容没有 AuditLog。建议记录：

```json
{ "actorId", "action", "targetType", "targetId", "createdAt" }
```

### 4. 私信防刷（已处理）

`sendMessage` 前过 `src/messages/ratelimit.mjs`：按用户 5 秒 5 条 / 60 秒 30 条，超限 429 + `Retry-After`；参数非法的请求不占配额。

### 5. 备份（已处理）

```bash
npm run backup                  # → backups/data-YYYYMMDD-HHMMSS.tar.gz（含 manifest + sha256）
npm run backup -- --keep 30 --out D:\bk
```

恢复：停服务后 `tar -xzf backups/data-xxx.tar.gz -C data`，README「备份与恢复」有完整步骤。`backups/` 已 gitignore。

### 6. 部署

没有 Dockerfile / systemd / PM2 / Nginx 说明。建议至少给一种：

- 单机 `node server.js` + systemd
- Dockerfile
- 反向代理 + HTTPS

### 7. 依赖/Node

- 目标 Node 22–24，本地 Node 24.15.0
- 没有 lockfile
- `cloudflared.exe` 55MB 已 gitignore，不要提交
- 生产不要用 `HOST=0.0.0.0` + 无鉴权管理员

## 公开演示前检查表

- [ ] `HOST=127.0.0.1`，通过反向代理暴露
- [ ] `NODE_ENV=production`，Cookie 带 Secure
- [ ] 设置强 `ADMIN_PASSWORD`，不要用示例值
- [ ] `data/` 不进 git
- [ ] 备份 `data/`
- [ ] 关闭调试日志
- [ ] 限流/错误文案统一
