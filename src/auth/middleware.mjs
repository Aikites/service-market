// src/auth/middleware.mjs —— 角色中间件，供静态页与后续管理接口复用。
// 所有身份都来自服务端会话；不信任 body/query/header 里的 userId 或 role。

import { HttpError } from './http.mjs';
import { resolveSession, sessionTokenFromRequest } from './session.mjs';

export function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    // B2-7：前端据此显示「邮箱未验证」提示；不返回令牌与验证时间以外的敏感字段。
    emailVerified: user.emailVerified === true,
    // 实名校验状态：前端据此决定能不能发单/接单，以及显示哪个入口。
    realnameStatus: user.realname && user.realname.status ? user.realname.status : 'NONE',
    // 本人可见的掩码（不含身份证号，本来也没存）。
    realnameMasked: user.realname && user.realname.idMasked ? user.realname.idMasked : '',
    createdAt: user.createdAt,
    // 注销申请：提交后 30 天内可撤销，到期由管理员执行清理。前端据此显示提示与撤销入口。
    deletionScheduledAt: user.deletionScheduledAt || null,
  };
}

// 返回 { user, session, token } 或 null。
export async function getSession(req) {
  const token = sessionTokenFromRequest(req);
  if (!token) return null;
  const found = await resolveSession(token);
  if (!found) return null;
  return { ...found, token };
}

export async function currentUser(req) {
  const found = await getSession(req);
  return found ? found.user : null;
}

export async function requireUser(req) {
  const found = await getSession(req);
  if (!found) throw new HttpError(401, '未登录');
  return found;
}

export async function requireAdmin(req) {
  const found = await getSession(req);
  if (!found) throw new HttpError(401, '未登录');
  if (found.user.role !== 'ADMIN') throw new HttpError(403, '需要管理员权限');
  return found;
}

export function isAdmin(user) {
  return Boolean(user && user.role === 'ADMIN');
}
