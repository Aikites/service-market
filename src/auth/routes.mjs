// src/auth/routes.mjs —— 认证 HTTP 接口。
//
// 路由：POST /api/auth/register | /api/auth/login | /api/auth/logout，
//       GET  /api/auth/me，
//       POST /api/auth/verify-email | /resend-verification | /forgot-password | /reset-password。
// 安全约束（tasks/T-002.md §5/§7）：
//   - 注册角色固定 USER，客户端 role 一律忽略；
//   - 邮箱不存在与密码错误返回同一条 401 文案；
//   - 失败限流两层：IP+邮箱 5 次/分钟、同一 IP 的失败总闸（默认 50 次/10 分钟），
//     都是进程内 Map（多实例失效，v0 单实例）；
//   - 错误统一 { ok:false, error }，不返回堆栈。

import { randomBytes } from 'node:crypto';
import { ensureAdminUser } from './admin.mjs';
import { assertSameOrigin, HttpError, readJsonBody, sendJson } from './http.mjs';
import { sendMail } from './mailer.mjs';
import { getSession, publicUser, requireUser } from './middleware.mjs';
import { checkPasswordPolicy, dummyVerify, hashPassword, verifyPassword } from './password.mjs';
import {
  clearSessionCookie,
  createSession,
  revokeSession,
  revokeUserSessions,
  sessionCookie,
  sessionTokenFromRequest,
} from './session.mjs';
import { realnameView, submitRealname, withdrawRealname } from './realname.mjs';
import { createRateLimiter } from '../messages/ratelimit.mjs';
import { currentLegalVersions } from '../legal.mjs';
import { mutateStore, readStore } from './store.mjs';
import { TOKEN_PURPOSE, consumeEmailToken, createEmailToken, verifyEmailToken } from './tokens.mjs';
import { notify, NOTIFY_TYPE } from '../notify/service.mjs';
import { clientIp } from '../net/client-ip.mjs';
import { normalizeName, nameProblem } from '../moderation/display-name.mjs';
import { isDataError } from '../storage/data-error.mjs';

const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX_ATTEMPTS = 30;
const REGISTER_IP_MAX_ATTEMPTS = 200;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
// 第二道闸：同一 IP 在一段时间内的失败总数。按 IP 记而不是按 IP+邮箱，
// 否则换邮箱就绕过了「5 次/分钟」。阈值给得宽，避免把共用出口（宿舍、公司 NAT）锁死。
const LOGIN_IP_WINDOW_MS = envInt('LOGIN_IP_WINDOW_MS', 10 * 60 * 1000, 1);
const LOGIN_IP_MAX_FAILURES = envInt('LOGIN_IP_MAX_FAILURES', 50, 1);
const MAX_TRACKED_KEYS = 5000;
const EMAIL_MAX_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const registerAttempts = new Map();
const registerIpAttempts = new Map();
const loginFailures = new Map();
const loginIpFailures = new Map();
// B2-7：重发验证邮件 3 次/10 分钟；忘记密码按 IP 5 次/10 分钟（不区分邮箱是否存在）。
const verifyResendAttempts = new Map();
const forgotAttempts = new Map();
// 改密 / 注销确认都要验一次当前密码，同样需要限流：否则拿到一个登录会话就能慢慢试。
const changePasswordFailures = new Map();
const CHANGE_PW_WINDOW_MS = 10 * 60 * 1000;
const CHANGE_PW_MAX = 5;
// 注销冷静期：提交后 30 天内可撤销，到期由管理员在后台执行清理。
const DELETION_COOLING_DAYS = 30;
const VERIFY_RESEND_WINDOW_MS = 10 * 60 * 1000;
const VERIFY_RESEND_MAX = 3;
const FORGOT_WINDOW_MS = 10 * 60 * 1000;
const FORGOT_MAX = 5;

function envInt(name, fallback, min) {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return Math.floor(raw);
}

function sweep(map, windowMs) {
  const now = Date.now();
  for (const [key, entry] of map) {
    if (now - entry.startedAt >= windowMs) map.delete(key);
  }
}

function checkLimit(map, key, windowMs, max) {
  const entry = map.get(key);
  if (!entry) return { limited: false, retryAfter: 0 };
  const now = Date.now();
  if (now - entry.startedAt >= windowMs) return { limited: false, retryAfter: 0 };
  if (entry.count >= max) {
    return {
      limited: true,
      retryAfter: Math.max(1, Math.ceil((entry.startedAt + windowMs - now) / 1000)),
    };
  }
  return { limited: false, retryAfter: 0 };
}

function noteAttempt(map, key, windowMs) {
  const now = Date.now();
  const entry = map.get(key);
  if (!entry || now - entry.startedAt >= windowMs) {
    map.set(key, { count: 1, startedAt: now });
  } else {
    entry.count += 1;
  }
  if (map.size > MAX_TRACKED_KEYS) sweep(map, windowMs);
}

function normalizeEmail(value) {
  return String(value == null ? '' : value)
    .trim()
    .toLowerCase();
}

function validateEmail(email) {
  if (!email) return '请填写邮箱';
  if (email.length > EMAIL_MAX_LENGTH) return `邮箱最长 ${EMAIL_MAX_LENGTH} 个字符`;
  if (!EMAIL_PATTERN.test(email)) return '邮箱格式不正确';
  return null;
}

function sendError(res, status, message, extraHeaders = {}) {
  return sendJson(res, status, { ok: false, error: message }, extraHeaders);
}

// 邮件里的链接前缀：优先 SITE_ORIGIN，其次按请求头推断（反向代理时看 x-forwarded-proto）。
function siteOrigin(req) {
  const configured = String(process.env.SITE_ORIGIN || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const forwarded = String((req.headers && req.headers['x-forwarded-proto']) || '')
    .split(',')[0]
    .trim();
  const proto = forwarded === 'https' ? 'https' : 'http';
  const host = String((req.headers && req.headers.host) || '127.0.0.1:3000');
  return `${proto}://${host}`;
}

async function sendVerificationEmail(user, origin) {
  const token = await createEmailToken({ userId: user.id, purpose: TOKEN_PURPOSE.VERIFY_EMAIL });
  const link = `${origin}/verify-email?token=${encodeURIComponent(token)}`;
  await sendMail({
    to: user.email,
    subject: '验证你的邮箱',
    text: [
      `${user.name}，你好：`,
      '',
      '请打开下面的链接完成邮箱验证（24 小时内有效）：',
      link,
      '',
      '如果不是你本人操作，忽略这封邮件即可。',
    ].join('\n'),
  });
  return link;
}

async function sendResetEmail(user, origin) {
  const token = await createEmailToken({ userId: user.id, purpose: TOKEN_PURPOSE.RESET_PASSWORD });
  const link = `${origin}/reset-password?token=${encodeURIComponent(token)}`;
  await sendMail({
    to: user.email,
    subject: '重置你的登录密码',
    text: [
      `${user.name}，你好：`,
      '',
      '请打开下面的链接设置新密码（30 分钟内有效，且只能使用一次）：',
      link,
      '',
      '如果不是你本人操作，忽略这封邮件，原密码不受影响。',
    ].join('\n'),
  });
  return link;
}

async function handleRegister(req, res) {
  assertSameOrigin(req);

  const ip = clientIp(req);
  // 第一层：整站 IP 熔断，阈值给得宽松，只防单机狂刷，不会因为某个用户反复失败就锁死全站。
  const ipLimit = checkLimit(registerIpAttempts, ip, REGISTER_WINDOW_MS, REGISTER_IP_MAX_ATTEMPTS);
  if (ipLimit.limited) {
    return sendError(res, 429, '注册过于频繁，请稍后再试', { 'retry-after': String(ipLimit.retryAfter) });
  }
  noteAttempt(registerIpAttempts, ip, REGISTER_WINDOW_MS);

  const body = await readJsonBody(req);

  const email = normalizeEmail(body.email);
  const emailProblem = validateEmail(email);
  if (emailProblem) return sendError(res, 400, emailProblem);

  // 第二层：同一 IP + 同一邮箱的重复提交，避免单个人反复试把同伴一起锁住。
  const key = `${ip}|${email}`;
  const limit = checkLimit(registerAttempts, key, REGISTER_WINDOW_MS, REGISTER_MAX_ATTEMPTS);
  if (limit.limited) {
    return sendError(res, 429, '该邮箱注册尝试过多，请稍后再试', { 'retry-after': String(limit.retryAfter) });
  }
  noteAttempt(registerAttempts, key, REGISTER_WINDOW_MS);

  // V21-2：昵称会原样进别人的通知正文（"某某 回复了…"），是长期展示位，
  // 必须过敏感词与官方保留词；含零宽直接拒绝，避免 "\u200b\u200b" 骗过最小长度。
  if (typeof body.name !== 'string') return sendError(res, 400, '请填写称呼');
  const name = normalizeName(body.name);
  const displayNameProblem = nameProblem(name);
  if (displayNameProblem) return sendError(res, 400, displayNameProblem);

  const password = typeof body.password === 'string' ? body.password : '';
  const passwordProblem = checkPasswordPolicy(password, email);
  if (passwordProblem) return sendError(res, 400, passwordProblem);

  // 协议同意：必须显式为 true 才放行。以前只拦 `false`，省略字段也能注册成功、
  // 落库 termsVersion=null —— 等于给「没同意协议」留了个口子，合规上说不清。
  if (body.acceptTerms !== true) {
    return sendError(res, 400, '请先阅读并同意《用户协议》和《隐私政策》');
  }
  // 未成年人门槛（v41）：注册必须显式确认已满 18 周岁并留痕；实名提交还会按证件出生日期再校验一次，
  // 即使自报确认不实，未满 18 周岁也无法通过实名，从而不能发单/接单。
  if (body.ageConfirmed !== true) {
    return sendError(res, 400, '请确认已年满 18 周岁');
  }
  const legal = currentLegalVersions();

  // 首次注册时兜底引导管理员（幂等；未配置环境变量时直接返回 null）。
  await ensureAdminUser();

  if (readStore().users.some((user) => user.email === email)) {
    return sendError(res, 409, '邮箱已注册');
  }

  const passwordHash = await hashPassword(password);
  const now = new Date().toISOString();

  let created;
  try {
    created = await mutateStore((data) => {
      if (data.users.some((user) => user.email === email)) {
        throw new HttpError(409, '邮箱已注册');
      }
      const user = {
        id: `usr_${randomBytes(9).toString('base64url')}`,
        email,
        name,
        passwordHash,
        // 角色固定 USER；body.role 一律忽略，防止自升管理员。
        role: 'USER',
        status: 'ACTIVE',
        // B2-7：注册默认未验证；不强制拦截业务，只在页面上提示 + 可重发。
        emailVerified: false,
        emailVerifiedAt: null,
        createdAt: now,
        updatedAt: now,
        // 注册/登录 IP 用于 §2.3 团伙识别（同 IP 交叉互评报警），只在服务端留存。
        lastIp: ip || null,
        lastSeenAt: now,
        // 协议同意留痕：版本号 + 时间 + 当时的 IP，用来证明「他同意的是哪一版」。
        // 走到这里一定 acceptTerms === true，所以每个新账号都有完整记录。
        termsVersion: legal.termsVersion,
        privacyVersion: legal.privacyVersion,
        termsAcceptedAt: now,
        termsAcceptedIp: ip || null,
        // 年龄确认留痕：自报声明 + 时间 + IP；真实年龄上限由实名证件出生日期兜底。
        ageConfirmed: true,
        ageConfirmedAt: now,
        ageConfirmedIp: ip || null,
      };
      data.users.push(user);
      return user;
    });
  } catch (error) {
    if (error instanceof HttpError) return sendError(res, error.status, error.message);
    throw error;
  }

  const { token } = await createSession(created.id);

  // 验证邮件发不出去不影响注册：账号已写入，用户可以在页面上点「重新发送」。
  let verificationSent = false;
  try {
    await sendVerificationEmail(created, siteOrigin(req));
    verificationSent = true;
  } catch (error) {
    console.error('[auth] 验证邮件发送失败:', error && error.message ? error.message : error);
  }

  return sendJson(
    res,
    201,
    { ok: true, user: publicUser(created), verificationSent },
    { 'set-cookie': sessionCookie(token, req) }
  );
}

async function handleLogin(req, res) {
  assertSameOrigin(req);

  const ip = clientIp(req);

  // 先按 IP 判闸，再解析请求体：被拦下的请求不再消耗解析开销。
  const ipLimit = checkLimit(loginIpFailures, ip, LOGIN_IP_WINDOW_MS, LOGIN_IP_MAX_FAILURES);
  if (ipLimit.limited) {
    return sendError(res, 429, '登录尝试过于频繁，请稍后再试', {
      'retry-after': String(ipLimit.retryAfter),
    });
  }

  const body = await readJsonBody(req);
  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  const key = `${ip}|${email}`;

  const limit = checkLimit(loginFailures, key, LOGIN_WINDOW_MS, LOGIN_MAX_FAILURES);
  if (limit.limited) {
    return sendError(res, 429, '登录失败次数过多，请稍后再试', {
      'retry-after': String(limit.retryAfter),
    });
  }

  const user = readStore().users.find((item) => item.email === email) || null;
  const passwordOk = user ? await verifyPassword(password, user.passwordHash) : await dummyVerify(password);

  if (!user || !passwordOk) {
    noteAttempt(loginFailures, key, LOGIN_WINDOW_MS);
    // IP 桶只记失败、且成功不清零：否则拿到一个已知正确账号就能「洗白」整轮撞库。
    noteAttempt(loginIpFailures, ip, LOGIN_IP_WINDOW_MS);
    // 不区分「邮箱不存在」和「密码错误」。
    return sendError(res, 401, '邮箱或密码错误');
  }

  // 封禁提示放在密码校验之后：不知道密码的人无法借登录接口探测账号状态。
  if (user.status === 'BANNED') {
    return sendError(res, 403, '账号已被封禁，如有疑问请联系管理员');
  }
  // 已注销清理的账号：密码也已作废，这里再兜一层，统一按凭据错误处理，不暴露账号状态。
  if (user.status !== 'ACTIVE') {
    return sendError(res, 401, '邮箱或密码错误');
  }

  loginFailures.delete(key);
  // 记录最近登录 IP（§2.3 诈骗团伙识别用），失败不阻断登录。
  try {
    await mutateStore((data) => {
      const target = data.users.find((item) => item.id === user.id);
      if (!target) return;
      target.lastIp = ip || target.lastIp || null;
      target.lastSeenAt = new Date().toISOString();
    });
  } catch {
    /* IP 记录失败不影响登录 */
  }
  const { token } = await createSession(user.id);
  return sendJson(res, 200, { ok: true, user: publicUser(user) }, { 'set-cookie': sessionCookie(token, req) });
}

async function handleLogout(req, res) {
  assertSameOrigin(req);
  const token = sessionTokenFromRequest(req);
  if (token) await revokeSession(token);
  // 幂等：未登录也返回 200。
  return sendJson(res, 200, { ok: true }, { 'set-cookie': clearSessionCookie(req) });
}

// 登录状态下改密：旧密码 + 新密码。改完把其它设备全部下线，当前设备换新会话。
async function handleChangePassword(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);

  const limit = checkLimit(changePasswordFailures, user.id, CHANGE_PW_WINDOW_MS, CHANGE_PW_MAX);
  if (limit.limited) {
    return sendError(res, 429, '密码尝试次数过多，请 10 分钟后再试', {
      'retry-after': String(limit.retryAfter),
    });
  }

  const body = await readJsonBody(req);
  const current = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const next = typeof body.newPassword === 'string' ? body.newPassword : '';

  if (!(await verifyPassword(current, user.passwordHash))) {
    noteAttempt(changePasswordFailures, user.id, CHANGE_PW_WINDOW_MS);
    return sendError(res, 400, '当前密码不正确');
  }
  if (current === next) return sendError(res, 400, '新密码不能与当前密码相同');
  const problem = checkPasswordPolicy(next, user.email);
  if (problem) return sendError(res, 400, problem);

  const passwordHash = await hashPassword(next);
  await mutateStore((data) => {
    const target = data.users.find((item) => item.id === user.id);
    if (!target) throw new HttpError(404, '账号不存在');
    target.passwordHash = passwordHash;
    target.updatedAt = new Date().toISOString();
  });
  changePasswordFailures.delete(user.id);

  // 先吊销全部会话，再给当前设备发一张新会话：别的设备立刻掉线，自己不用重新登录。
  await revokeUserSessions(user.id);
  const { token } = await createSession(user.id);
  try {
    await notify({
      userId: user.id,
      type: NOTIFY_TYPE.PASSWORD_CHANGED,
      title: '登录密码已修改',
      body: '密码刚刚被修改，其它设备的登录已全部失效。如非本人操作，请立即用邮箱重置密码。',
      link: '/profile',
    });
  } catch (error) {
    console.error('[auth] 改密通知写入失败:', error && error.message ? error.message : error);
  }

  return sendJson(res, 200, { ok: true, changedAt: new Date().toISOString() }, { 'set-cookie': sessionCookie(token, req) });
}

// 注销申请：密码确认 → 记 30 天冷静期 → 通知管理员。冷静期内可随时撤销。
async function handleDeletionRequest(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);

  const body = await readJsonBody(req);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!(await verifyPassword(password, user.passwordHash))) {
    noteAttempt(changePasswordFailures, `del:${user.id}`, CHANGE_PW_WINDOW_MS);
    return sendError(res, 400, '密码不正确');
  }
  if (user.deletionScheduledAt) {
    return sendError(res, 409, '已经提交过注销申请，可以在个人中心撤销');
  }

  const now = new Date();
  const due = new Date(now.getTime() + DELETION_COOLING_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';

  const updated = await mutateStore((data) => {
    const target = data.users.find((item) => item.id === user.id);
    if (!target) throw new HttpError(404, '账号不存在');
    target.deletionRequestedAt = now.toISOString();
    target.deletionScheduledAt = due;
    target.deletionReason = reason;
    return target;
  });

  // 通知管理员：到期后按后台流程清理（不自动删，留人工兜底）。
  try {
    for (const admin of readStore().users.filter((item) => item.role === 'ADMIN' && item.status === 'ACTIVE')) {
      await notify({
        userId: admin.id,
        type: NOTIFY_TYPE.ACCOUNT_DELETION,
        title: '收到注销申请',
        body: `${updated.name || updated.email}（${updated.email}）申请注销，冷静期至 ${due.slice(0, 10)}` +
          (reason ? `。原因：${reason}` : ''),
        link: '/admin.html',
      });
    }
  } catch (error) {
    console.error('[auth] 注销申请通知失败:', error && error.message ? error.message : error);
  }

  return sendJson(res, 200, { ok: true, user: publicUser(updated) });
}

async function handleDeletionCancel(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  if (!user.deletionScheduledAt) return sendError(res, 400, '当前没有待处理的注销申请');

  const updated = await mutateStore((data) => {
    const target = data.users.find((item) => item.id === user.id);
    if (!target) throw new HttpError(404, '账号不存在');
    target.deletionRequestedAt = null;
    target.deletionScheduledAt = null;
    target.deletionReason = '';
    return target;
  });
  return sendJson(res, 200, { ok: true, user: publicUser(updated) });
}

async function handleMe(req, res) {  // 匿名（压根没带会话 Cookie）返 200 + user:null：每个页面都要问一次「我登录了吗」，
  // 用 401 会把控制台刷满必然的红色错误，真实问题反而看不见。
  // 带了 Cookie 但过期/被吊销/被封禁，仍然返 401 —— 那是「会话失效」，值得让前端知道。
  if (!sessionTokenFromRequest(req)) {
    return sendJson(res, 200, { ok: true, user: null, session: null });
  }
  const found = await getSession(req);
  if (!found) return sendError(res, 401, '未登录');
  return sendJson(res, 200, {
    ok: true,
    user: publicUser(found.user),
    session: { expiresAt: found.session.expiresAt },
  });
}

async function handleVerifyEmail(req, res) {
  assertSameOrigin(req);
  const body = await readJsonBody(req);
  const userId = await consumeEmailToken({
    token: body.token,
    purpose: TOKEN_PURPOSE.VERIFY_EMAIL,
  });
  if (!userId) return sendError(res, 400, '链接无效或已过期，请重新发送验证邮件');

  const user = await mutateStore((data) => {
    const target = data.users.find((item) => item.id === userId);
    if (!target) return null;
    target.emailVerified = true;
    target.emailVerifiedAt = new Date().toISOString();
    target.updatedAt = target.emailVerifiedAt;
    return target;
  });
  if (!user) return sendError(res, 400, '账号不存在');

  // 验证结果留一条站内记录：用户换设备/清缓存后仍能看到「这账号的邮箱确实验过」。
  try {
    await notify({
      userId: user.id,
      type: NOTIFY_TYPE.ACCOUNT_VERIFIED,
      title: '邮箱已验证',
      body: `${user.email} 验证成功，账号可以正常使用了`,
      link: '/profile',
    });
  } catch (error) {
    console.error('[auth] 验证通知写入失败:', error && error.message ? error.message : error);
  }
  return sendJson(res, 200, { ok: true, user: publicUser(user) });
}

async function handleResendVerification(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  if (user.emailVerified === true) return sendError(res, 409, '邮箱已验证，无需重复发送');

  const limit = checkLimit(verifyResendAttempts, user.id, VERIFY_RESEND_WINDOW_MS, VERIFY_RESEND_MAX);
  if (limit.limited) {
    return sendError(res, 429, '发送过于频繁，请稍后再试', { 'retry-after': String(limit.retryAfter) });
  }
  noteAttempt(verifyResendAttempts, user.id, VERIFY_RESEND_WINDOW_MS);

  try {
    await sendVerificationEmail(user, siteOrigin(req));
  } catch (error) {
    console.error('[auth] 重发验证邮件失败:', error && error.message ? error.message : error);
    return sendError(res, 503, '邮件服务暂不可用，请稍后再试');
  }
  return sendJson(res, 200, { ok: true, sent: true });
}

async function handleForgotPassword(req, res) {
  assertSameOrigin(req);
  const ip = clientIp(req);

  // 按 IP 限流：无论邮箱是否存在都占额度，避免用频率差探测账号是否存在。
  const limit = checkLimit(forgotAttempts, ip, FORGOT_WINDOW_MS, FORGOT_MAX);
  if (limit.limited) {
    return sendError(res, 429, '请求过于频繁，请稍后再试', { 'retry-after': String(limit.retryAfter) });
  }
  noteAttempt(forgotAttempts, ip, FORGOT_WINDOW_MS);

  const body = await readJsonBody(req);
  const email = normalizeEmail(body.email);
  const user = readStore().users.find((item) => item.email === email && item.status === 'ACTIVE');

  // 恒返回 200：不暴露邮箱是否注册。
  if (user) {
    try {
      await sendResetEmail(user, siteOrigin(req));
    } catch (error) {
      console.error('[auth] 重置邮件发送失败:', error && error.message ? error.message : error);
    }
  }
  return sendJson(res, 200, { ok: true, sent: true });
}

async function handleResetPassword(req, res) {
  assertSameOrigin(req);
  const body = await readJsonBody(req);
  const password = typeof body.password === 'string' ? body.password : '';

  const userId = verifyEmailToken({ token: body.token, purpose: TOKEN_PURPOSE.RESET_PASSWORD });
  if (!userId) return sendError(res, 400, '链接无效或已过期，请重新申请重置密码');

  const user = readStore().users.find((item) => item.id === userId);
  if (!user) return sendError(res, 400, '账号不存在');

  const problem = checkPasswordPolicy(password, user.email);
  if (problem) return sendError(res, 400, problem);

  const passwordHash = await hashPassword(password);
  const now = new Date().toISOString();
  await mutateStore((data) => {
    const target = data.users.find((item) => item.id === userId);
    if (!target) return;
    target.passwordHash = passwordHash;
    target.passwordChangedAt = now;
    target.updatedAt = now;
  });
  // 用完即焚：先校验密码再消费令牌，密码不合规时链接还能再用。
  await consumeEmailToken({ token: body.token, purpose: TOKEN_PURPOSE.RESET_PASSWORD });
  // 改密后所有旧会话失效（含当前浏览器）。
  await revokeUserSessions(userId);

  // 安全留痕：站内通知 + 一封确认邮件。即便操作人不是本人，也能第一时间看到。
  try {
    await notify({
      userId,
      type: NOTIFY_TYPE.PASSWORD_CHANGED,
      title: '登录密码已修改',
      body: '你的账号密码刚刚被重置，所有旧登录已失效；如非本人操作，请立即用邮箱重置并联系管理员。',
      link: '/forgot-password',
    });
  } catch (error) {
    console.error('[auth] 改密通知写入失败:', error && error.message ? error.message : error);
  }
  try {
    await sendMail({
      to: user.email,
      subject: '你的登录密码已修改',
      text: [
        `${user.name}，你好：`,
        '',
        '你的账号密码刚刚被重置，所有旧的登录状态已失效。',
        '如果这不是你本人操作，请立即重新走一遍「忘记密码」并联系管理员。',
      ].join('\n'),
    });
  } catch (error) {
    console.error('[auth] 改密确认邮件发送失败:', error && error.message ? error.message : error);
  }

  return sendJson(res, 200, { ok: true }, { 'set-cookie': clearSessionCookie(req) });
}

// 实名提交频控：正常用户不会一分钟交三次；脚本拿假号码试校验位会先撞到这里。
const realnameLimiter = createRateLimiter({
  burstWindowMs: 60 * 1000,
  burstLimit: 3,
  sustainedWindowMs: 60 * 60 * 1000,
  sustainedLimit: 10,
  label: '实名认证提交',
});

async function handleRealnameGet(req, res) {
  const { user } = await requireUser(req);
  return sendJson(res, 200, { ok: true, realname: realnameView(user) });
}

async function handleRealnameSubmit(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  realnameLimiter.assertAllowed(user.id);
  const body = await readJsonBody(req);
  const realname = await submitRealname({
    userId: user.id,
    name: body.name,
    idNumber: body.idNumber,
  });
  return sendJson(res, 200, { ok: true, realname });
}

async function handleRealnameWithdraw(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const realname = await withdrawRealname({ userId: user.id });
  return sendJson(res, 200, { ok: true, realname });
}

const ROUTES = {
  '/api/auth/register': { POST: handleRegister },
  '/api/auth/login': { POST: handleLogin },
  '/api/auth/logout': { POST: handleLogout },
  '/api/auth/me': { GET: handleMe },
  '/api/auth/change-password': { POST: handleChangePassword },
  '/api/auth/deletion-request': { POST: handleDeletionRequest },
  '/api/auth/deletion-cancel': { POST: handleDeletionCancel },
  '/api/auth/verify-email': { POST: handleVerifyEmail },
  '/api/auth/resend-verification': { POST: handleResendVerification },
  '/api/auth/forgot-password': { POST: handleForgotPassword },
  '/api/auth/reset-password': { POST: handleResetPassword },
  '/api/auth/realname': { GET: handleRealnameGet, POST: handleRealnameSubmit, DELETE: handleRealnameWithdraw },
};

// 返回 true 表示该请求已被认证路由接管，false 表示交给 server.js 继续匹配。
export async function handleAuthRoute(req, res, pathname) {
  const handlers = ROUTES[pathname];
  if (!handlers) return false;

  const method = String(req.method || 'GET').toUpperCase();
  const handler = handlers[method];
  if (!handler) {
    sendError(res, 405, '方法不允许', { allow: Object.keys(handlers).join(', ') });
    return true;
  }

  try {
    await handler(req, res);
  } catch (error) {
    if (error instanceof HttpError) {
      sendError(res, error.status, error.message);
    } else if (isDataError(error)) {
      console.error('[auth] 数据文件异常:', error.kind || 'unknown');
      sendError(res, 503, '数据文件异常，请联系管理员');
    } else if (!res.headersSent) {
      console.error('[auth] 认证接口内部错误:', error && error.message ? error.message : 'unknown');
      sendError(res, 500, '服务暂时不可用');
    } else {
      res.end();
    }
  }
  return true;
}
