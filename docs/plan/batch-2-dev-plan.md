# 第二批开发计划（v20）

> 承接 `docs/plan/batch-1-dev-plan.md`。第一批 7 项已于 2026-12-06 完成（40 文件 / 163 项测试，含 23 项人工全流程）。
> 本批目标：把 v18 对比矩阵里「半成品 / 缺失」中**不依赖第三方资质**的 7 项补齐，让论坛从「公告板」变成「有关系的社区」，让站点具备公开运营前的账号自证能力。

---

## 一、范围与来源

| 编号 | 项目 | 来源 | 类型 |
|---|---|---|---|
| B2-1 | 代理 IP 修正（V18-6） | v18 复检 P2，上线前置 | 纯后端 |
| B2-2 | 敏感词表（发帖/回复/订单/私信） | 论坛矩阵「治理与合规」缺失 | 纯后端 |
| B2-3 | 帖子和回复限时编辑（15 分钟，留痕） | 论坛矩阵「内容能力」缺失 | 后端 + 前端 |
| B2-4 | 个人主页 | 论坛矩阵「社交关系」0% | 后端 + 新页面 |
| B2-5 | 关注 + 动态流 | 同上 | 后端 + 前端 |
| B2-6 | 图片上传（发帖附图，≤3 张） | 论坛矩阵「内容能力」缺失 | 后端 + 存储 + 前端 |
| B2-7 | 邮箱验证 + 找回密码 | 接单矩阵「供给侧」与账号安全 | 后端 + 邮件通道 + 页面 |

明确不在本批：实名认证、支付托管、保证金、争议仲裁、距离匹配（需第三方资质与合规）；第三方登录；富文本；视频；通知中心扩展（已有 4 类）。

---

## 二、四个提交

| 提交 | 内容 | 依赖 | 新增测试 |
|---|---|---|---|
| 1 | B2-1 代理 IP + B2-2 敏感词 | ✅ 完成 | `client-ip` 6、`sensitive-words` 2 |
| 2 | B2-3 限时编辑 | ✅ 完成 | `forum-edit` 2 |
| 3 | B2-4 个人主页 + B2-5 关注/动态流 | ✅ 完成 | `follow-feed` 2 |
| 4 | B2-6 图片上传 | ✅ 完成 | `uploads` 1 |
| 5 | B2-7 邮箱验证 + 找回密码 | ✅ 完成 | `email-verify` 1、`password-reset` 1 |

顺序理由：IP 是部署前置且风险最低，先做；敏感词要被发帖/编辑/私信共用，必须在编辑之前；个人主页与关注是一个数据模型，同提交；上传只挂在帖子详情，放在帖子编辑稳定之后；邮件涉及新依赖（SMTP/发件通道），放最后，失败也不影响前四项。

---

## 三、B2-1 代理 IP 修正

### 现状问题

`auth/routes.mjs#clientIp` 写的是 `req.socket.remoteAddress || x-forwarded-for`。`remoteAddress` 恒有值，所以 `x-forwarded-for` **永远不会被读到**。套上 cloudflared / Nginx 后全员都是 `127.0.0.1`：
- 注册 IP 闸 200 次/小时变成全站共用；
- 登录失败闸 50 次/10 分钟变成全站共用（50 次错密码锁死所有人）；
- §2.3 团伙识别把所有人标成同 IP。

### 设计

新增 `src/net/client-ip.mjs`：

```js
export function clientIp(req, env = process.env) // → string
export function normalizeIp(value) // ::ffff:127.0.0.1 → 127.0.0.1；非法返回 ''
```

规则：
1. `TRUST_PROXY` 为空 → **完全忽略转发头**，只用 socket 地址（直连部署的默认，安全）。
2. `TRUST_PROXY` 为 `1`/`true`/`loopback` → 可信代理 = `127.0.0.1`、`::1`；也可写逗号分隔的**精确 IP**。
3. socket 地址不在可信列表 → 忽略转发头（防止客户端伪造 XFF 绕过限流）。
4. 可信时依次取：`cf-connecting-ip` → `x-real-ip` → `x-forwarded-for` 从右往左第一个不在可信列表里的地址。
5. 取到的值必须能通过 `net.isIP` 校验，否则回退 socket 地址。

### 接入点

- `auth/routes.mjs`：删除本地 `clientIp`，改导入。
- `orders/service.mjs` / `reviews/service.mjs` / `risk`：确认现有 IP 来源是否直接读 header，一处改为统一函数。

### 验收

- 直连请求带伪造 `x-forwarded-for: 1.2.3.4` → 仍记 socket 地址（不可伪造）。
- `TRUST_PROXY=1` 且 socket 为 127.0.0.1 → 读 `cf-connecting-ip`；无则读 XFF 最右非代理项。
- `TRUST_PROXY=1` 但 socket 为 8.8.8.8 → 忽略头。
- 钉住：两个不同 XFF 值的请求，登录失败计数**互不影响**（原来会共用 127.0.0.1）。

---

## 四、B2-2 敏感词表

### 设计

新增 `src/moderation/sensitive.mjs`：

```js
export function assertClean(text, field = '内容') // 命中抛 HttpError(400, `${field}包含违规词`)
export function findHit(text) // → { word, index } | null（仅供测试与后台日志，不回客户端）
export function enabled() // MODERATION_DISABLED=1 时关闭
```

- 内置词表保守（代考、博彩、赌博、色情、裸聊、约炮、办证、洗钱、枪支、毒品、刷单返利、外围等），**不含**「测试」「刷单」这类高频中性词，避免误伤。
- `SENSITIVE_WORDS` 环境变量可追加，逗号分隔；大小写不敏感；全角半角做一次 normalize（NFKC）。
- **不回显命中的词**，只回「第 N 项内容包含违规词」，避免成为词表探测接口。

### 接入点

| 位置 | 字段 |
|---|---|
| `forum/service.mjs#createThread` | 标题 + 正文 |
| `forum/service.mjs#createReply` | 正文 |
| `orders/service.mjs#createOrder/updateOrder` | 标题 + 描述 |
| `messages/service.mjs#sendMessage` | 正文 |
| `reviews/service.mjs#submitReview` | 评价内容（若有） |

### 验收

- 内置词命中 → 400，且响应体不含该词本身。
- `SENSITIVE_WORDS=测试词` 追加生效；`MODERATION_DISABLED=1` 时放行。
- 全角写法（如「賭博」的 NFKC 变体）也能命中。
- 正常订单/帖子/私信不受影响（回归全量必须全绿）。

---

## 五、B2-3 帖子和回复限时编辑

### 规则

- 只有作者可编辑；窗口 `FORUM_EDIT_WINDOW_MINUTES`（默认 15）分钟，从 `createdAt` 起算。
- 编辑后写 `editedAt` / `editCount`，`updatedAt` 同步；编辑次数不设上限，但**窗口只算一次**（首次编辑起算？否：仍按 createdAt，窗口过后完全锁定）。
- 编辑同样过 `assertTitle/assertContent` 与敏感词。
- 已删除帖子/回复不可编辑（404）。
- 公开数据加 `edited`（`editCount>0`）、`editedAt`、`canEdit`（仅作者且窗口内为 true）。

### 接口

| 方法 | 路径 | 体 |
|---|---|---|
| PATCH | `/api/forum/threads/:id` | `{ title?, content? }`，至少一项 |
| PATCH | `/api/forum/replies/:id` | `{ content }` |

返回更新后的对象；403 = 非作者；409 = 超时窗口（文案给出剩余分钟规则）。

### 前端

- `forum-thread.html`：自己的帖子在窗口内显示「编辑」，切换为 textarea + 保存/取消；回复同理（单条内联编辑）。
- 编辑后标题旁显示「已编辑」。

### 验收

- 窗口内编辑成功，`editCount=1`、`edited=true`。
- 第 16 分钟编辑 → 409。
- 他人编辑 → 403。
- 编辑时写入敏感词 → 400，且原内容不变。
- 列表/详情返回 `canEdit`：作者窗口内 true，其他人 false。

---

## 六、B2-4 个人主页 + B2-5 关注 / 动态流

### 数据

新增 `data/social.json`（`SOCIAL_DATA_FILE` 可覆盖）：

```json
{ "version": 1,
  "follows": [{ "followerId": "usr_a", "followeeId": "usr_b", "createdAt": "..." }] }
```

关注是**单向**的（与拉黑不同）；重复关注幂等（返回 `following: true`），`DELETE` 或再次 POST 取消。

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/users/:id/profile` | 公开资料 + 统计 + 最近 5 帖 |
| POST | `/api/users/:id/follow` | 切换关注，返回 `{ following, followerCount }` |
| GET | `/api/users/:id/followers` | 分页，仅 id + 昵称 |
| GET | `/api/users/:id/following` | 同上 |
| GET | `/api/feed` | 关注的人 + 自己的帖子，按时间倒序；无关注时回「全站热门」并标 `fallback: true` |

资料字段：`id / name / joinedAt / creditTier / badges / threadCount / replyCount / likeReceived / followerCount / followingCount / following`（viewer 视角）+ `recentThreads[5]`。
**不返回**邮箱、IP、处罚明细（沿用 v16 匿名脱敏口径）。

### 页面

- 新增 `profile.html`，路由 `/u/:id`（以及 `/profile?id=` 兼容）；显示昵称、加入时间、信用档位、统计、关注按钮、最近帖子、关注/粉丝列表入口。
- `forum.html` 列表作者名改为可点击 → `/u/:id`；导航加「动态」→ `/feed`，新增 `feed.html`（复用列表样式，显示「关注的人」与「全站热门」两个 tab）。

### 注册点（漏一处就 503 或备份缺文件）

`health.mjs` READERS、`backup.mjs` SOURCES、`seed.mjs` 映射、`tests/site/helpers.mjs` env、`.env.example`。

### 验收

- 关注 / 取关切换，重复关注不产生重复行。
- 不能关注自己（400）、不能关注不存在用户（404）、被封禁用户不显示关注按钮。
- 动态流只含关注对象 + 自己；取关后消失；无关注时 `fallback=true`。
- 资料页不泄露邮箱与 IP（响应 JSON 断言）。

---

## 七、B2-6 图片上传

### 设计（不引第三方依赖）

- `POST /api/uploads/image`，JSON `{ filename, mime, data(base64) }`。
- 限制：解码后 ≤ 2MB（`UPLOAD_MAX_BYTES`）、单请求体 ≤ 3MB、每用户 10 分钟 20 张。
- 类型白名单：`image/jpeg|png|webp|gif`，并**校验文件头**（FFD8FF / 89504E47 / RIFF…WEBP / GIF8），不一致直接 400。
- 存储：`UPLOAD_DIR`（默认 `data/uploads`），文件名 `randomBytes(16).base64url + ext`，扩展名由**文件头**决定，不用客户端 filename。
- 返回 `{ url: '/uploads/<name>', width?, height? }`（不解析尺寸，避免引图像库）。
- `GET /uploads/:name` 静态读取，严格 `^[A-Za-z0-9_-]{16,64}\.(jpg|png|webp|gif)$`，禁止目录穿越；响应 `content-type` 按扩展名、`cache-control: private, max-age=86400`、`x-content-type-options: nosniff`。
- 帖子模型加 `images: string[]`（≤3），创建/编辑时校验 URL 必须是本站 `/uploads/` 且文件存在。
- 删除帖子不删图（软删，保留证据）；提供后台清理脚本备注，不在本批自动清理。

### 前端

- 发帖页与帖子编辑：`<input type="file" accept="image/*" multiple>`，前端压缩到 ≤1600px / JPEG 0.85 再上传（canvas），最多 3 张，缩略图可移除。
- 详情页渲染图片网格，点击新窗口打开原图。

### 验收

- 正常 PNG/JPEG 上传 → 201 + 可访问 URL（200，正确 content-type）。
- 伪造 mime（声明 png、内容为文本）→ 400。
- 超过 2MB → 413。
- 文件名穿越 `/uploads/../auth.json` → 404。
- 帖子附图 4 张 → 400；附图 URL 非本站 → 400。

---

## 八、B2-7 邮箱验证 + 找回密码

### 邮件通道

新增 `src/auth/mailer.mjs`：

```js
export async function sendMail({ to, subject, text }) // 返回 { delivered: 'smtp'|'outbox'|'console' }
```

- 未配置 `SMTP_HOST` → 写入 `data/outbox/*.eml`（`MAIL_OUTBOX_DIR` 可覆盖）并打印一行日志，**开发/测试用**；接口照常返回成功。
- 配置 `SMTP_HOST/PORT/USER/PASS/SECURE/FROM` → 用 `node:net` + `node:tls` 实现最小 SMTP（EHLO → AUTH LOGIN → MAIL FROM → RCPT TO → DATA → QUIT），超时 10 秒，失败抛错由上层转 503「邮件服务暂不可用」。
- 不引 nodemailer：仓库零运行时依赖是现有约束。

### 令牌

`auth.json` 加 `emailTokens: []`：`{ id, userId, purpose: 'VERIFY_EMAIL'|'RESET_PASSWORD', tokenHash, expiresAt, usedAt, createdAt, ip }`。
- 明文只出现在邮件链接里；库中存 scrypt/sha256 哈希。
- 验证有效期 24 小时，重置 30 分钟；一次性（`usedAt`）。
- 同一用户同 purpose 只保留最新一条未用令牌（发新邮件即作废旧链接）。

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/verify-email` | `{ token }` → 置 `emailVerified=true` |
| POST | `/api/auth/resend-verification` | 登录态；10 分钟 3 次 |
| POST | `/api/auth/forgot-password` | `{ email }`，**恒返回 200**（不泄露邮箱是否存在），IP 10 分钟 5 次 |
| POST | `/api/auth/reset-password` | `{ token, password }` → 改密 + 撤销该用户全部会话 |

### 用户模型

- `emailVerified: boolean`（注册默认 false）、`emailVerifiedAt`。
- `publicUser` 暴露 `emailVerified`；导航/个人主页对未验证显示「邮箱未验证」徽章与「重新发送」按钮。
- 不做强制门槛（未验证仍可发单/发帖），只提示——避免注册流程被邮件通道卡死。

### 页面

- `verify-email.html`（读 `?token=` 自动提交，显示结果）。
- `forgot-password.html`、`reset-password.html`。
- `login.html` 加「忘记密码」链接；注册成功页提示「验证邮件已发送」。

### 验收

- 注册后 outbox 出现验证邮件；用其中 token 验证成功，`emailVerified=true`。
- 过期 token / 已用 token / 伪造 token → 400 且文案一致。
- 未验证用户请求重发 → 发新邮件，旧 token 失效。
- `forgot-password` 对不存在邮箱也返回 200，且不发信。
- 重置成功后旧密码登录 401、新密码 200，且此前的会话 cookie 全部失效。

---

## 九、口径与默认值（需确认，已按推荐值写死）

1. **`TRUST_PROXY` 默认关闭**：只有显式配置才信任转发头。上线套 cloudflared 时必须设 `TRUST_PROXY=1`，否则记到的仍是 127.0.0.1。
2. **敏感词只拦不替换**：命中直接 400，不做「***」替换——替换会让用户以为发布成功。
3. **编辑窗口 15 分钟**：与主流论坛一致；超过后只能删除重发（保留「删帖重发」这一逃生口）。
4. **关注单向、无审批**：与拉黑互补；被关注者只收到计数，不产生通知（避免关注骚扰）。
5. **图片只允许本站 URL**：不接外链，防止图床挂掉与隐私追踪。
6. **邮箱验证不设强制门槛**：先提示后强制，等 SMTP 稳定后再决定是否要求「发单前必须验证」。

---

## 十、验收基线

- 现有 **40 文件 / 163 项**必须保持全绿。
- 本批新增 6 个测试文件约 **24 项**，目标 **≥187 项**。
- 每提交单独跑：`npx vitest run tests/site/<name>.test.mjs`。
- 收尾跑全量 + `node scripts/verify.mjs`（已知 2 项历史失败除外）+ 一次隔离实例人工链路。

---

## 十一、执行记录（2026-12-06 夜，v20）

### 状态

5 个提交全部落地，全量测试从 **40 文件 / 163 项** 变为 **47 文件 / 178 项，全绿**。

| 提交 | 落点 | 测试 |
|---|---|---|
| 1 | `src/net/client-ip.mjs`、`src/moderation/sensitive.mjs`；auth/forum/orders/messages/reviews 接入 | `tests/net/client-ip`(6)、`tests/site/sensitive-words`(2) |
| 2 | 编辑窗口 `validation.mjs#canEditAt`、`service.mjs#editThread/editReply`、PATCH 路由、详情页内联编辑 | `tests/site/forum-edit`(2) |
| 3 | `src/social/{store,service,routes}.mjs`、`profile.html`、`feed.html`、作者名进主页 | `tests/site/follow-feed`(2) |
| 4 | `src/uploads/{service,routes}.mjs`、帖子 `images[]`、发帖页压缩上传、详情图墙 | `tests/site/uploads`(1) |
| 5 | `src/auth/{tokens,mailer}.mjs`、4 个接口、3 个页面、`publicUser.emailVerified` | `tests/site/email-verify`(1)、`password-reset`(1) |

### 与计划的差异（需知）

1. **SMTP 未联调**：`mailer.mjs` 里有一套最小 SMTP 客户端（EHLO/AUTH LOGIN/DATA），但只在 outbox 模式跑过测试；真实发信需要 `SMTP_*` 配置后联调。未配置时邮件写 `data/outbox`，接口照常成功——开发/演示可用，公开运营前必须接入真实通道。
2. **测试项少于计划**：计划估 24 项，实际 15 项。原因是把同类断言合并进同一用例（如上传的 401/伪造/超限/帖子附图合在一条里），覆盖面没减，只是用例粒度更粗。
3. **代理 IP 默认关闭**：`TRUST_PROXY` 为空时仍只认 socket 地址。套 cloudflared 后必须设 `TRUST_PROXY=1`，否则全员 127.0.0.1 的问题照旧——这是「默认安全、显式开启」的取舍。
4. **邮箱验证不设业务门槛**：未验证仍可发单/发帖，只在注册回执与验证页提示；等 SMTP 稳定后再决定是否强制。
5. **附图只在发帖时上传**：编辑接口支持改 `images`，但详情页编辑表单暂未放上传控件（改文字不影响已有图）。
6. **删除帖子不删图**：软删保留证据，图片留在 `data/uploads`，需要时用后台脚本清理（未本批实现）。
7. **`data/outbox` 曾被打进仓库目录**：`tests/auth/helpers.mjs` 早期没设 `MAIL_OUTBOX_DIR`，注册测试把邮件写进了 `data/outbox`（已清理，并给该 helper 补了环境变量）。`data/` 本来就在 `.gitignore` 里，不会入库。

### 上线前仍需

- `TRUST_PROXY=1`（或在反代上透传并关闭直连）；
- `SMTP_*` 真实通道联调；
- `SITE_ORIGIN` 设成正式域名（邮件链接前缀）；
- 备份脚本已含 `social.json`，但**不含 `uploads/` 图片目录**——图片要单独备份。
