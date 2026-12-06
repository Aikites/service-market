# 站点复检（v21 · 2026-12-06 23:40）

本轮对已上线的 v20 做**第四轮复检**：先跑回归与仓库闸门，再逐个读第二批新增模块（uploads / social / notify /
tokens / sensitive / client-ip），最后在临时实例上做端到端主动探测。

- 全量测试：**48 文件 / 181 项全部通过**（60.5s）。
- `node scripts/verify.mjs`：**PASSED**，10 个实跑阶段，0 违规、2 条既有告警。
- 线上 9022：`/api/health` 正常，5 账号 / 1 订单 / 3 帖，`data/` 未被本轮触碰。
- 临时实例探测：`/tmp/probe-host`（跑完清理），仅用临时数据文件，不写仓库与线上。

**结论一句话：v20 的功能闭环基本成立，新代码没有再出现"越权/绕锁"这类结构性问题；但发现 3 个可复现的实际缺陷，
其中 1 个 P1（找回密码链接可被 Host 头劫持），另有 1 个部署层 P1（全站无 HTTPS）。**

---

## 一、回归与闸门复核

| 项 | 结果 |
|---|---|
| 全量测试 48 文件 / 181 项 | ✅ 全通过，无 skip |
| `verify.mjs` | ✅ PASSED（lint / unit / invariant / i18n / build / security / scope / test_integrity 等 10 阶段） |
| 抢单额度在写锁内判定 | ✅ `assertCanClaimQuota` 在 `mutateStore` 内读 `store.orders`，并发不会突破在途/每日上限 |
| 自动释放记账幂等 | ✅ `noStartRecordedAt` 与 `claimedAt` 对齐，同一单被不同人反复接走时各记一次 |
| 申诉上限与频控 | ✅ 同一处罚 2 次（第 3 次 409）+ 1 分钟 3 次 / 1 小时 10 次 |
| 删单后可见性 | ✅ 匿名取详情 404、列表不出现（实测），卡片脱敏生效 |
| 上传响应头 | ✅ `nosniff` + `content-security-policy: default-src 'none'` + 严格命名正则 |
| 敏感路径 | ✅ `/data/auth.json`、`/server.js`、`/package.json`、`/.env`、`/uploads/../../data/auth.json` 全部 404 |
| 关注 / 动态流 / 回复通知 | ✅ 端到端跑通：关注 → `/feed` 出现对方帖子 → 回复 → 作者收到 `FORUM_REPLY` 未读 1 |

---

## 二、新发现问题（按严重度）

### V21-1（P1）找回密码 / 验证邮件链接域名取自 Host 头 → 账号接管

`siteOrigin(req)` 在 `SITE_ORIGIN` 未配置时，直接拼 `x-forwarded-proto` + `req.headers.host`
（`src/auth/routes.mjs:115-124`），而 `assertSameOrigin` 只比较 `Origin` 与 `Host` 是否**互相一致**，
不校验 Host 是否是本站域名（`src/auth/http.mjs:89-110`）。

临时实例实测：

```
POST /api/auth/forgot-password
Host: evil.example.com
Origin: http://evil.example.com
{"email":"victim@test.com"}

→ 200 {"ok":true,"sent":true}
→ outbox 邮件正文：http://evil.example.com/reset-password?token=UZAMzYl-kgiM0FkJRRsilGfXmQvm95WY
```

令牌是真的、有效的。攻击路径：知道受害者邮箱 → 用脚本发一次 `forgot-password`（伪造 Host）→
平台以官方地址发出一封"重置密码"邮件 → 受害者点开 → 令牌进攻击者站点日志 → 改密接管。

线上核实：`/proc/<pid>/environ` 共 33 个变量，**没有 `SITE_ORIGIN`**，所以这不是理论风险。
（顺带：`verify-email` 链接走同一个 `siteOrigin`，同样可被劫持，只是影响限于本人账号。）

**修法（两层都要做）**
1. 部署：生产显式配置 `SITE_ORIGIN`（唯一权威来源）。
2. 代码：未配 `SITE_ORIGIN` 时**不要用 Host 拼外链**——改为 `ALLOWED_HOSTS` 白名单，Host 不在名单内
   直接不发信并返回 400；`x-forwarded-proto` 也只在可信代理下才采信。

### V21-2（P2）注册昵称不过滤、可冒充管理员

`handleRegister` 只校验长度 2–30（`src/auth/routes.mjs:187-191`），不走 `assertClean`，也没有字符白名单。
实测两个都注册成功：

```
name:"代考包过"  → 200
name:"管理员"    → 200
```

昵称会原样出现在帖子列表、帖子详情、私信、个人主页，以及**别人的通知正文**里：

```
{"type":"FORUM_REPLY","body":"代考包过 回复了「这是标题测试」：…"}
```

这等于给了一条绕过内容审核的展示位，还能冒充官方/管理员。

**修法**：注册与改昵称都过 `assertClean`；字符白名单去掉 Cc/Cf（含零宽、RLO）；加保留字表
（管理员 / admin / 客服 / 官方 / 系统）。

### V21-3（P2）敏感词可被零宽字符绕过

`normalize` 只做 `NFKC + toLowerCase + /\s+/ 去空白`（`src/moderation/sensitive.mjs:51-56`），
而 U+200B / U+200C / U+200D 不属于 `\s`。实测：

```
内容 "赌博"        → 400 标题或正文包含违规内容
内容 "赌\u200b博"  → 200 发布成功
```

**修法**：normalize 里追加剔除 `[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]`；
可选再做一次简繁/全半角映射，但零宽是成本最低的一条，先补。

### V21-4（P1，部署层）全站没有 HTTPS

- `9022` 纯 HTTP；`443` 无证书（nginx 502）；`80` 是另一套系统（「作业提交系统」），不是本站。
- Cookie 为 `HttpOnly + SameSite=Lax`，但 `Secure` 只在请求是 HTTPS 时才加（`src/auth/session.mjs:143-148`），
  当前等价于不加。

影响：登录密码、会话 Cookie、私信内容、找回密码令牌**全部明文过公网**。这一点比本轮任何代码缺陷都更直接。

**修法**：上域名 + Let's Encrypt（或在前面加 cloudflared）。此举与 V21-1 一起解决：
有了域名就配 `SITE_ORIGIN`，有反代就配 `TRUST_PROXY=1`，三件事是同一批。

### V21-5（P2）邮箱验证是"哑功能"：无入口、不拦业务、生产发不出信

- `emailVerified` 在 `src/` 里除 auth 模块外**零引用**，任何业务都不看它。
- 页面无"邮箱未验证"提示，`verify-email.html` 只能靠邮件链接进入，站内没有入口。
- 生产 `SMTP_HOST` 未配置，邮件只写 outbox，但注册页仍提示「验证邮件已发送，请查收」（`register.html:115`）。

结果：用户以为验证过了，实际既没收到信、也没有任何功能因此改变；找回密码同理（用户点了收不到）。

**修法**：① 注册/顶栏加"未验证 + 重发"入口；② 发信结果如实区分（outbox 与真投递），
未配 SMTP 时提示"邮件通道未启用"；③ 产品上决定未验证是否限制发帖/接单（这是它唯一有意义的用法）。

### V21-6（P2）关注无上限、无频控，且 social.json 全量重写

`toggleFollow` 只校验自关注、目标存在、未封禁（`src/social/service.mjs:90-114`），
**没有每用户关注上限，也没有频率限制**；而 `social.json` 每次关注/取关都是整份读-改-写。

影响：单账号可灌到几十万条关注，之后每次关注都要重写整份文件（写放大型 DoS），
同时把 `/feed` 的 `followeeIds` 撑大。与 `notifications` 的 `MAX_PER_USER=200` 形成对比——那边有界，这边没有。

**修法**：每用户关注上限（建议 500）+ 关注/取关频控（如 1 分钟 30 次）；超限 429。

### V21-7（P3）通知覆盖不全：完成、取消、被取消都不通知

全站只有 4 类通知：`ORDER_CLAIMED` / `FORUM_REPLY` / `REVIEW_RECEIVED` / `RISK_NOTICE`。

缺的恰恰是决定"这一单能不能收尾"的三类：
- 接单方点"完成" → 发单方收不到提醒，不会回来验收/评价（评价率与复购都靠这一步）；
- 发单方取消 → 接单方不知道；
- 系统自动释放 → 发单方不知道自己的单被挂了 24 小时又放回大厅（`PROVIDER_NO_START` 只通知接单方被处罚）。

**修法**：补 `ORDER_COMPLETED`（给发单方）、`ORDER_CANCELLED`（给双方）、`ORDER_RELEASED`（给发单方），
合并键沿用 `orderId`。

### V21-8（P3）公开资料泄露 role 与他人信用档

`/api/users/:id/profile` 匿名可读，返回里含 `role` 与 `creditTier`。线上实测：

```
{"id":"usr_qG--l6cMmuul","name":"1231123","role":"USER",…,"creditTier":"LOW",…}
```

`role` 会暴露管理员身份（便于定向社工/钓鱼）；`creditTier` 把对手的信用状况直接摆给陌生人看。

**修法**：`role` 只在 `isSelf` 时返回；`creditTier` 改为仅登录可见，或只给"高于/低于平均"。

### V21-9（P3）找回密码存在账号枚举的计时侧信道（配 SMTP 后显现）

`handleForgotPassword` 两条路径都返回 200，但存在用户时 `await sendResetEmail()`（SMTP 往返数百毫秒到数秒），
不存在时立即返回（`src/auth/routes.mjs:388-396`）。当前 SMTP 未配、写 outbox 很快，差异不明显；
**一旦接通真实 SMTP，这个差异就变成可用的枚举信号**。

**修法**：发信改为后台队列（路由不 await），或两条路径对齐到同一基线延迟。

### V21-10（P3）上传无总量配额、无孤儿回收、不剥 EXIF

`saveImage` 只有 10 分钟 20 张、单张 2MB 的频控（`src/uploads/service.mjs:47-53,68-93`），
没有每用户累计上限、没有被删帖后的图片回收、图片按原样落盘。
线上磁盘尚余 1.6T，短期不致命；但用户上传带 GPS 的照片会被公开提供，属于隐私问题。

**修法**：每用户总量上限（如 200 张 / 200MB）+ 定时清理未被引用的图片 + 落盘前剥离 EXIF 或至少提示。

---

## 三、顺手核实的几处（本轮结论：无问题）

| 项 | 结论 |
|---|---|
| 抢单并发是否超卖 | 额度判定在订单写锁内，`store.orders` 是锁内状态，不会两单同时挤进第 4 个在途名额 |
| 自动释放会不会漏记 | 去重键=订单+抢单人+claimedAt，同一单被 A/B 先后挂超时会各记一次 |
| 编辑窗口是否可续期 | `canEditAt` 只看 `createdAt`，反复编辑不会延长窗口 |
| 编辑/发帖是否校验附图真实性 | `checkImages` 调 `imageExists`，编辑路径同样校验 |
| 删单后是否还能匿名看详情 | 404，列表也不出现 |
| 上传是否可能存成可执行内容 | 按文件头判类型 + 白名单扩展名 + `nosniff` + `CSP default-src 'none'`，SVG 不被接受 |
| 通知渲染是否可注入 | `notify.js` 全字段 `escapeHtml`，链接过 `safeLink`（只允许单 `/` 开头） |
| 新页面是否用 innerHTML 拼用户数据 | `feed.html` / `profile.html` / `forum-thread.html` 的 `el()` 一律 `textContent` |

---

## 四、其余待办（非本轮新增，仍未做）

- `SMTP_*` 真实投递联调（代码已就绪，缺账号；未配前 V21-5/V21-9 一直存在）。
- 管理员口令明文写在 `start-site.sh`（权限 711，仅本人可读）；建议改 600 或走独立 env 文件并定期更换。
- 生产 `NODE_ENV=development`（不影响功能，仅口径与日志习惯）。
- `handleResetPassword` 无频控（令牌 192 位随机，风险极低，可按需补）。
- 结构性缺口不变：实名、支付托管、保证金、争议仲裁、距离匹配、富文本、视频、@提及、收藏、版主、创作者等级。

---

---

## 五、闭环记录（2026-12-06 23:45）

本轮修完第 2、3 项（不依赖外部服务的那一批），代码与测试同步落地：

| 编号 | 问题 | 修法 | 落点 | 测试 |
|---|---|---|---|---|
| V21-2 | 昵称不过滤，可注册「管理员」「代考包过」，并原样进别人的通知正文 | 新增称呼校验：敏感词 + 官方保留词（管理员/官方/客服/admin/版主…，含全角与空格拆字）+ 零宽/控制字符直接拒绝 + 长度按可见字符算 | `src/moderation/display-name.mjs`、`src/auth/routes.mjs#handleRegister` | `display-name`（5 项，含 30 字边界与 emoji 放行） |
| V21-3 | 敏感词可被零宽字符绕过（`赌\u200b博` 通过，`赌博` 被拦） | 归一顺序改为 NFKC → 去 `\p{Cf}` → 小写 → 去空白；再对去标点的紧凑文本做二次匹配，`赌·博` / `赌-博` 一并覆盖 | `src/moderation/sensitive.mjs#normalize / findHit` | `sensitive-words` 新增 1 项（8 种变体全拦 + 正常标点不误伤） |
| V21-6 | 关注无上限无频控，`social.json` 整份重写可被灌到 MB 级 | 上限 `MAX_FOLLOWING`（默认 500）在写锁内判、取关即释放；频控 10 秒 10 次 / 1 分钟 30 次，超限 429 带 `retry-after` | `src/social/service.mjs`、`src/social/routes.mjs` | `social-limits`（2 项） |
| V21-7 | 通知只有 4 类，订单后半程对方一概不知 | 扩到 7 类：`ORDER_COMPLETED` / `ORDER_CANCELLED` / `ORDER_RELEASED`，接在完成、取消、放弃、自动释放、超时关闭、批量封禁六处；一律锁外发、失败只记日志 | `src/notify/service.mjs`、`src/orders/service.mjs#notifyQuietly` | `order-notices`（5 项）、`notifications` 扩展 |

验证：**51 文件 / 194 项全通过**（原 48 / 181）。新增 3 个测试文件、13 项断言。

两个实现上的判断：

1. **昵称含零宽直接拒绝，不静默剥离**。静默剥离会让用户以为写成功了、实际显示成另一个字；而且「可 见长度」与用户看到的必须一致，否则 `\u200b\u200b` 能骗过最小长度。
2. **通知不发给操作者本人**。发单方自己点的取消、接单人自己点的放弃，再提醒自己一次只是噪音；测试里对这条单独断言。

仍未闭环：V21-1 / V21-4（域名 + HTTPS + `SITE_ORIGIN` + `TRUST_PROXY`，需要域名与 443）、V21-5（等 SMTP 账号）、V21-8 / 9 / 10（侧信道、EXIF、上传配额）。

---

## 六、建议顺序（第 2、3 项已于本轮完成）

1. **V21-1 + V21-4 同批**（域名 + HTTPS + `SITE_ORIGIN` + `TRUST_PROXY`）：一次解决"明文"和"链接劫持"。
2. **V21-2 + V21-3**（昵称过滤、零宽剔除）：都只改校验函数，半天内可完成并补测试。
3. **V21-6**（关注上限与频控）：纯防御，改动小。
4. **V21-7**（三类订单通知）：产品感知最明显，能直接抬评价率。
5. **V21-5**（验证入口与如实提示）：等 SMTP 接通一起做，否则用户还是收不到信。
6. V21-8 / V21-9 / V21-10：随手收尾。

> 1–3 不依赖外部服务，可以在代码侧先做完；1 里的域名/证书属于你家宽配置，需要你提供域名并放行 443。
