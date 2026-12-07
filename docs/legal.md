# 协议与隐私（v29）

两份对外的法律文本，加上注册时的同意留痕。

## 文件在哪

| 文件 | 作用 |
| --- | --- |
| `terms.html` | 用户协议（`/terms`、`/terms.html`） |
| `privacy.html` | 隐私政策（`/privacy`、`/privacy.html`） |
| `assets/legal.css` | 两份文本共用的版式（必须加进 `server.js` 的 `/assets/` 白名单） |
| `src/legal.mjs` | `TERMS_VERSION` / `PRIVACY_VERSION` 常量，注册时落库用 |
| `assets/nav.js` | 侧栏底部常驻「用户协议 · 隐私政策」入口 |

两份页面都是静态壳，不需要登录；左侧导航由 `nav.js` 渲染，和其它页面一致。

## 注册同意怎么走

1. 注册页 `#agree` 未勾选时提交按钮保持 `disabled`（`syncAgree()`），并提示原因。
2. 提交时带 `acceptTerms: true`。
3. 服务端 `src/auth/routes.mjs`：
   - `acceptTerms === false` → 400「请先阅读并同意《用户协议》和《隐私政策》」；
   - `acceptTerms === true` → 用户记录写入
     `termsVersion`、`privacyVersion`、`termsAcceptedAt`、`termsAcceptedIp`；
   - 不带该字段（老客户端、测试脚本、curl）→ 照常注册，但四个字段为 `null`，
     便于区分「有同意记录」和「历史账号」。
4. 登录页底部一行「登录即表示你已同意…」，指向两份文本。

服务端目前只拦「显式拒绝」，不强制要求该字段存在——这样 200+ 条历史用例不用改。
若要把同意改成硬性前置，把 `acceptTerms !== true` 也按 400 处理即可，
同时给 `tests/*/helpers.mjs` 的注册辅助函数补上 `acceptTerms: true`。

## 改文本的正确姿势

1. 改 `terms.html` / `privacy.html` 的正文与「生效日期」。
2. 同步改 `src/legal.mjs` 里对应的版本常量（日期字符串，与页面一致）。
3. 跑 `node scripts/site-check.mjs`：新增的那条检查会核对两份页面可访问、
   注册页仍带 `id="agree"` / `acceptTerms` / 两条链接。
4. 部署脚本 `deploy/r20_upgrade_v29.sh` 会用 `legal.mjs` 的版本号去两份 HTML 里核对生效日期，
   版本对不上会 FAIL。

页面上不要写死「v1.0」之外的承诺（比如「已通过律师审核」）——目前文本是按实现自查的。

## 文本与实现的一致性

写政策时对齐了这些真实行为，改功能时要回头改文本：

- **不代收代付**：没有支付、抽佣、退款、保证金通道，协议 §三 明说平台不是交易当事人。
- **实名**：发单/接单必须先认证，满 18 岁，一证一号；证件号只存前 3 后 4 + HMAC 指纹，
  姓名明文（仅管理员可见）。政策 §四 与实现一致。
- **数据保留**：会话 7 天、转发 90 天或 2 万条、孤图 24 小时宽限、备份保留 14 份
  （2026-12-08 起线上已加每日备份 cron）。改这些参数时同步改政策 §七。
- **Cookie**：只有 `sm_session`（HttpOnly / SameSite=Lax / 7 天）与 localStorage 的侧栏折叠，
  无第三方统计或广告；CSP 只允许本站资源。政策 §五 与之对应。
- **传输加密**：站点仍是 HTTP，政策 §八 有一段明示「未启用 HTTPS」的风险提示。
  上 HTTPS 后要删掉这段并更新版本号。

## 还没做的

- 用户自助注销入口（协议写了「可申请注销」，目前靠站内私信管理员）。
- 个人信息导出/删除的对外接口（只有管理台按需处理）。
- 未成年人识别只能靠实名年龄校验，注册阶段拦不住。
- 文本未经执业律师复核；正式运营前应带着运营主体信息过一遍。
