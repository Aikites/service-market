// src/auth/tokens.mjs —— 邮箱验证与重置密码令牌（第二批 B2-7）。
//
// 口径：
//   - 明文令牌只出现在邮件链接里，库里只存 sha256；
//   - 同一用户 + 同一用途只保留最新一条未用令牌（发新邮件即作废旧链接）；
//   - VERIFY_EMAIL 默认 24 小时，RESET_PASSWORD 默认 30 分钟，用一次即失效；
//   - 校验失败统一返回 null，由路由层转成同一条 400 文案，不区分「过期/已用/伪造」。

import { createHash, randomBytes } from 'node:crypto';
import { mutateStore, readStore } from './store.mjs';

export const TOKEN_PURPOSE = { VERIFY_EMAIL: 'VERIFY_EMAIL', RESET_PASSWORD: 'RESET_PASSWORD' };

function envInt(name, fallback, min = 1) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= min ? Math.floor(raw) : fallback;
}

export function tokenTtlMs(purpose) {
  if (purpose === TOKEN_PURPOSE.RESET_PASSWORD) {
    return envInt('RESET_TOKEN_MINUTES', 30) * 60 * 1000;
  }
  return envInt('VERIFY_TOKEN_HOURS', 24) * 3600 * 1000;
}

export function hashEmailToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function newTokenId() {
  return `emt_${randomBytes(9).toString('base64url')}`;
}

// 生成新令牌：作废同用户同用途的旧令牌，返回明文（只在这一刻存在）。
export function createEmailToken({ userId, purpose, now = Date.now() } = {}) {
  const token = randomBytes(24).toString('base64url');
  const tokenHash = hashEmailToken(token);
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + tokenTtlMs(purpose)).toISOString();

  const task = mutateStore((data) => {
    data.emailTokens = (data.emailTokens || []).filter(
      (item) => !(item.userId === userId && item.purpose === purpose && !item.usedAt)
    );
    data.emailTokens.push({
      id: newTokenId(),
      userId,
      purpose,
      tokenHash,
      createdAt,
      expiresAt,
      usedAt: null,
    });
    return token;
  });
  return task;
}

// 消费令牌：成功返回 userId，失败返回 null；成功时写入 usedAt（一次性）。
export function consumeEmailToken({ token, purpose, now = Date.now() } = {}) {
  if (typeof token !== 'string' || !token.trim()) return Promise.resolve(null);
  const tokenHash = hashEmailToken(token.trim());

  const task = mutateStore((data) => {
    const found = (data.emailTokens || []).find(
      (item) =>
        item.tokenHash === tokenHash &&
        item.purpose === purpose &&
        !item.usedAt &&
        Number.isFinite(Date.parse(item.expiresAt)) &&
        Date.parse(item.expiresAt) > now
    );
    if (!found) return null;
    found.usedAt = new Date(now).toISOString();
    return found.userId;
  });
  return task;
}

// 只读校验（不消费）：用于「先验令牌、再校验新密码」的流程，避免密码不合规也把链接烧掉。
export function verifyEmailToken({ token, purpose, now = Date.now() } = {}) {
  if (typeof token !== 'string' || !token.trim()) return null;
  const tokenHash = hashEmailToken(token.trim());
  const found = readStore().emailTokens.find(
    (item) =>
      item.tokenHash === tokenHash &&
      item.purpose === purpose &&
      !item.usedAt &&
      Number.isFinite(Date.parse(item.expiresAt)) &&
      Date.parse(item.expiresAt) > now
  );
  return found ? found.userId : null;
}

export function hasPendingToken({ userId, purpose }) {
  return readStore().emailTokens.some(
    (item) => item.userId === userId && item.purpose === purpose && !item.usedAt
  );
}
