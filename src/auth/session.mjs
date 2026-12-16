// src/auth/session.mjs —— 服务端会话与 Cookie。
//
// 约束（tasks/T-002.md §4.2）：
//   - token = randomBytes(32).base64url，只存 sha256(token)；
//   - TTL 7 天；过期/被删/哈希不匹配一律按未登录；
//   - 登录成功先删该用户旧会话再建新会话（轮换）；登出删除当前会话；
//   - Cookie: sm_session / HttpOnly / SameSite=Lax / Path=/ / Max-Age=604800；
//     Secure 只在"这个请求确实是 HTTPS"时加（见 shouldUseSecureCookie）——
//     以前是 NODE_ENV=production 无条件加，线上若还是 HTTP 就会「登录成功但立刻掉线」；
//     COOKIE_SECURE=1/0 可让运维显式覆盖。

import { createHash, randomBytes } from 'node:crypto';
import { mutateStore, readStore } from './store.mjs';

export const SESSION_COOKIE = 'sm_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

export function parseCookieHeader(header) {
  const jar = Object.create(null);
  if (typeof header !== 'string' || !header.trim()) return jar;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      jar[name] = decodeURIComponent(raw);
    } catch {
      jar[name] = raw;
    }
  }
  return jar;
}

export function sessionTokenFromRequest(req) {
  const header = req && req.headers ? req.headers.cookie : undefined;
  const jar = parseCookieHeader(header);
  const token = jar[SESSION_COOKIE];
  return typeof token === 'string' && token ? token : null;
}

function nowIso() {
  return new Date().toISOString();
}

function newSessionId() {
  return `ses_${randomBytes(9).toString('base64url')}`;
}

// 返回 { token, session }；token 只在这一刻出现在内存里，落盘前已哈希。
export async function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const session = {
    id: newSessionId(),
    tokenHash: hashToken(token),
    userId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
  };

  await mutateStore((data) => {
    // 轮换：删除该用户全部旧会话（按 userId，不按 token）。
    data.sessions = data.sessions.filter((item) => item.userId !== userId);
    data.sessions.push(session);
  });

  return { token, session };
}

// 返回 { session, user } 或 null。
export async function resolveSession(token) {
  if (typeof token !== 'string' || !token) return null;

  const data = readStore();
  const tokenHash = hashToken(token);
  const session = data.sessions.find((item) => item.tokenHash === tokenHash);
  if (!session) return null;
  if (!(Date.parse(session.expiresAt) > Date.now())) return null;

  const user = data.users.find((item) => item.id === session.userId);
  if (!user) return null;
  // 非正常状态一律不认会话：封禁立即生效；已注销清理的账号即使旧会话没删干净也拒绝。
  if (user.status !== 'ACTIVE') return null;

  return { session, user };
}

export async function revokeSession(token) {
  if (typeof token !== 'string' || !token) return false;
  const tokenHash = hashToken(token);
  return mutateStore((data) => {
    const before = data.sessions.length;
    data.sessions = data.sessions.filter((item) => item.tokenHash !== tokenHash);
    return data.sessions.length !== before;
  });
}

export async function revokeUserSessions(userId) {
  return mutateStore((data) => {
    const before = data.sessions.length;
    data.sessions = data.sessions.filter((item) => item.userId !== userId);
    return before - data.sessions.length;
  });
}

// 注意：v0 不按请求刷新 lastSeenAt（避免每个请求都写文件）；保留字段供后续使用。
export function sessionRemainingMs(session) {
  const expiresAt = Date.parse(session && session.expiresAt);
  if (!Number.isFinite(expiresAt)) return 0;
  return Math.max(0, expiresAt - Date.now());
}

export function sessionCookie(token, req) {
  return buildCookie(token, Math.floor(SESSION_TTL_MS / 1000), shouldUseSecureCookie(req));
}

export function clearSessionCookie(req) {
  return buildCookie('', 0, shouldUseSecureCookie(req));
}

// 请求本身是不是 HTTPS：直连看 socket.encrypted，反代看 X-Forwarded-Proto。
function requestIsHttps(req) {
  if (!req) return false;
  if (req.socket && req.socket.encrypted) return true;
  const proto = String((req.headers && req.headers['x-forwarded-proto']) || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

// Secure 的判定口径：
//   1. COOKIE_SECURE=1/0 显式指定时听运维的；
//   2. 否则跟着「这个请求是不是 HTTPS」走。
// 不再看 NODE_ENV：线上是 HTTP 却设了 production 时，加 Secure 等于把人挡在门外。
export function shouldUseSecureCookie(req) {
  const explicit = String(process.env.COOKIE_SECURE || '').trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(explicit)) return true;
  if (['0', 'false', 'off', 'no'].includes(explicit)) return false;
  return requestIsHttps(req);
}

function buildCookie(token, maxAgeSeconds, secure) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export { nowIso };
