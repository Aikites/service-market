# v25 部署上线与演习账号（2026-12-07）

线上地址：http://175.24.207.162:9022　（直连，无反向代理，纯 HTTP）

## 1. 这次上了什么

v20 → v25，跨五个版本的代码一次切换。相对 v20 的可见变化：

- **订单**：图片归属校验（不能再挂别人的图）、服务凭证上传/删除（`POST|DELETE /api/orders/:id/proofs`）、
  凭证只对发单方/接单人/管理员可见、附图可在详情页增删。
- **论坛**：管理员置顶（`POST /api/admin/threads/:id/pin`）、分页三套语义（`docs/api-pagination.md`）。
- **上传**：EXIF/XMP/COM 元数据剥离、每用户 20MB / 100 张配额、孤图 12 小时回收。
- **账号**：`/api/users/:id/profile` 不再下发 `role`（本人从 `/api/auth/me` 取）、
  历史账号缺 `status` 的兼容、`SITE_ORIGIN` 固定邮件链接域名。
- **通知**：7 类扩到 10 类（凭证上传、账号验证、改密确认）。
- **运维**：环境变量统一在 `~/site.env`；watchdog 拉起不再丢配置。

部署脚本：`deploy/r16_upgrade_v25.sh`（停服 → 三重备份 → 解包 → 迁移 data → 写演习数据 → 启动 → 39 项核对）。

## 2. 执行结果

```
pass=39 fail=0
```

关键核对项：

| 项 | 结果 |
|---|---|
| `/api/health` | 200 `{"ok":true,"data":"ok"}` |
| 凭证路由未登录 | 401（v20 是 405，证明确实换了代码） |
| 置顶路由未登录 | 401 |
| 上传路径穿越 / 不存在文件 | 404 / 404 |
| 页面 `/ /hall /forum /login /register /profile.html /feed.html` | 200 |
| 登录态页面 `/my-orders /messages /admin.html` | 302 跳登录（符合预期） |
| `SITE_ORIGIN` 注入进程 | `http://175.24.207.162:9022` |
| `TRUST_PROXY` | 未设（直连拓扑） |
| SMTP | `smtp.qq.com:465` 已生效，启动日志有 mail 行 |
| 孤图回收诊断 | 每 12 小时，宽限 24 小时 |

## 3. 数据对账

部署前后对比（部署前快照 `~/data-v25-snapshot-20261207-225130`）：

| 数据 | 部署前 | 部署后 |
|---|---|---|
| 账号 | 5 | 10 |
| 订单 | 1 | 8 |
| 帖子 | 3 | 5 |
| 通知 | 0 | 9 |
| 图片 | 0 | 2 |

原有 1 笔「帮我拿一下快递」（IN_PROGRESS）完好，未被演习数据覆盖。

## 4. 演习账号

统一口令，账号按用途分工。`@drill.example` 是保留域名，发不出真实邮件——这是故意的：
现场演示「未验证」状态不会因为收不到信而卡住。

| 邮箱 | 名称 | 状态 | 用途 |
|---|---|---|---|
| 1744590013@qq.com | 演习买家·林 | 未验证（真实邮箱，可收信） | 主演示号：验证邮件、找回密码、发单方视角 |
| buyer2@drill.example | 演习买家·周 | 已验证 | 发单方视角、取消单、看板浏览 |
| runner1@drill.example | 演习服务商·陈 | 已验证 | 接单方视角：已接单/服务中 + 服务凭证 |
| runner2@drill.example | 演习服务商·吴 | 已验证 | 接单方视角：已完成 + 双向评价 |
| newbie@drill.example | 演习新人·赵 | 未验证、零数据 | 新人空状态、引导与权限边界 |

管理员仍是 `admin@example.com`（口令沿用 `~/site.env` 里的 `ADMIN_PASSWORD`）。

### 演练数据覆盖的状态

| 状态 | 数量 | 说明 |
|---|---|---|
| OPEN | 3 | 待接单，其中 1 单带发单附图 |
| CLAIMED | 1 | 已接单未开始 |
| IN_PROGRESS | 1 | 服务中，带 1 张服务凭证（仅双方可见） |
| COMPLETED | 1 | 已完成，双向评价（买家 5 星 / 服务商 4 星） |
| CANCELLED | 1 | 已取消 |

另有：论坛 2 帖 2 回复（chat / tech 各一）、私信 3 条（买家·林 ↔ 服务商·陈）。

种子脚本：`scripts/seed-drill.mjs`，可重复执行，按邮箱与标题幂等：

```bash
node scripts/seed-drill.mjs --yes                 # 写入当前数据目录
node scripts/seed-drill.mjs --yes --reset-password # 口令被改过时重置回统一口令
node scripts/seed-drill.mjs --yes --data-dir DIR   # 写到临时目录，不碰正式数据
```

## 5. 回滚路径

```bash
# 代码
rm -rf ~/app && mv ~/app.v20-keep ~/app && bash ~/watchdog.sh
# 数据
rm -rf ~/app/data && cp -a ~/data-v25-snapshot-20261207-225130 ~/app/data
```

`~/app.v20-keep` 是部署前的 v20 目录，`~/data-v25-backup-*.tar.gz` 与 `~/data-v25-snapshot-*`
是数据备份，`~/app/backups/` 里还有应用内备份。

## 6. 部署中踩到的坑

1. **包比提交旧**：先用 `git archive` 打包，之后才 `git commit` 演习种子脚本，
   上传的包里没有 `seed-drill.mjs`，第 5 步整段失败。教训：包必须从 `HEAD` 出，且
   部署脚本要在解包阶段检查关键文件存在（本次已加，`chk "0" "$missing"`）。
2. **watchdog 抢跑**：cron 每分钟跑一次 watchdog，停服窗口内会把旧实例拉起来，
   与写数据竞争。脚本执行期间把 `watchdog.sh` 临时改名，结束时用 `trap` 恢复。
3. **对账字段名**：通知存的是 `items` 不是 `notifications`，对账行一开始显示 0，
   实际 9 条。已修正脚本。

## 7. 仍未做（与 v25 对标结论一致）

- 域名 + HTTPS：`SITE_ORIGIN` 仍是 `http://IP:PORT`，Cookie 与邮件链接受制于明文 HTTP。
- 支付托管 / 抽佣 / 退款 / 提现：整段空白。
- 实名与保证金：接单无门槛。
- 订单事件邮件外发：只有站内通知。
- 邮箱验证不强制：未验证也能发单。
