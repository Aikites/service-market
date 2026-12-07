// src/auth/store.mjs —— v0 认证数据文件（data/auth.json）。
//
// 设计边界（tasks/T-002.md §3）：
//   - 默认 data/auth.json，可用 AUTH_DATA_FILE 覆盖（测试必须用临时文件）；
//   - 目录不存在时创建；tmp + rename 原子替换；文件权限尽量 0o600（Windows 忽略）；
//   - 同进程写操作用 Promise 队列串行，避免并发写坏 JSON；
//   - 读取时过滤过期会话；
//   - 只读读取走解析缓存，写路径不走缓存（见 src/storage/read-cache.mjs）；
//     会话有效期在 resolveSession 里按当前时间再判一次，缓存不会延长会话。
//
// 明确限制：这是单实例文件存储，不是生产数据库；多进程/多实例会互相覆盖。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/auth.json';
export const STORE_VERSION = 1;

export function authFilePath() {
  const custom = process.env.AUTH_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function emptyStore() {
  return { version: STORE_VERSION, users: [], sessions: [], emailTokens: [] };
}

function normalizeToken(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.userId !== 'string') return null;
  if (typeof raw.purpose !== 'string' || typeof raw.tokenHash !== 'string') return null;
  if (typeof raw.expiresAt !== 'string' || !Number.isFinite(Date.parse(raw.expiresAt))) return null;
  return {
    id: raw.id,
    userId: raw.userId,
    purpose: raw.purpose,
    tokenHash: raw.tokenHash,
    expiresAt: raw.expiresAt,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString(),
    usedAt: typeof raw.usedAt === 'string' ? raw.usedAt : null,
  };
}

const REALNAME_STATUSES = new Set(['NONE', 'PENDING', 'APPROVED', 'REJECTED']);

// 只保留允许的字段：万一旧数据里混进了明文身份证号，读取时直接丢掉。
function normalizeRealname(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const status = typeof raw.status === 'string' ? raw.status.toUpperCase() : '';
  if (!REALNAME_STATUSES.has(status) || status === 'NONE') return null;
  return {
    status,
    name: typeof raw.name === 'string' ? raw.name : '',
    idMasked: typeof raw.idMasked === 'string' ? raw.idMasked : '',
    idHash: typeof raw.idHash === 'string' ? raw.idHash : '',
    submittedAt: typeof raw.submittedAt === 'string' ? raw.submittedAt : null,
    reviewedAt: typeof raw.reviewedAt === 'string' ? raw.reviewedAt : null,
    reviewedBy: typeof raw.reviewedBy === 'string' ? raw.reviewedBy : null,
    note: typeof raw.note === 'string' ? raw.note : null,
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const users = Array.isArray(data.users)
    ? data.users
        .filter(
          (user) =>
            user && typeof user === 'object' && typeof user.id === 'string' && typeof user.email === 'string'
        )
        .map((user) => ({
          ...user,
          // status 是后加的字段，早期账号没有。缺省按 ACTIVE 处理：
          // 否则 forgot-password（只认 ACTIVE）会把这些老账号静默跳过，
          // 表现是「点了找回密码、接口 200、邮件永远不来」。封禁写的是 BANNED，不受影响。
          status: typeof user.status === 'string' && user.status ? user.status : 'ACTIVE',
          emailVerified: user.emailVerified === true,
          emailVerifiedAt: typeof user.emailVerifiedAt === 'string' ? user.emailVerifiedAt : null,
          // 实名记录按白名单字段归一化：身份证号从不落盘，这里只能有掩码与指纹。
          realname: normalizeRealname(user.realname),
        }))
    : [];
  const now = Date.now();
  const sessions = Array.isArray(data.sessions)
    ? data.sessions.filter((session) => {
        if (!session || typeof session !== 'object') return false;
        if (typeof session.tokenHash !== 'string' || typeof session.userId !== 'string') return false;
        const expiresAt = Date.parse(session.expiresAt);
        return Number.isFinite(expiresAt) && expiresAt > now;
      })
    : [];
  const emailTokens = Array.isArray(data.emailTokens)
    ? data.emailTokens
        .map(normalizeToken)
        .filter(Boolean)
        // 过期 7 天以上的令牌直接丢掉，避免文件无限增长。
        .filter((token) => Date.parse(token.expiresAt) > now - 7 * 24 * 3600 * 1000)
    : [];
  return { version: STORE_VERSION, users, sessions, emailTokens };
}

export function readStore() {
  return readCached(authFilePath(), parseStoreFile);
}

// 不走缓存的解析：写路径专用。
function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();

  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return emptyStore();

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 不把文件内容或路径细节抛给客户端，由 HTTP 层统一返回通用错误。
    throw new DataError('认证');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = authFilePath();
  mkdirSync(dirname(file), { recursive: true });

  const payload = {
    version: STORE_VERSION,
    users: Array.isArray(data.users) ? data.users : [],
    sessions: Array.isArray(data.sessions) ? data.sessions : [],
    emailTokens: Array.isArray(data.emailTokens) ? data.emailTokens : [],
  };

  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上 chmod 可能无效，忽略 */
  }
  renameSync(tmp, file);
  forget(file);
  return payload;
}

let writeQueue = Promise.resolve();

// 读-改-写整段串行：mutator 内可以抛错，抛错时不落盘。
export function mutateStore(mutator) {
  const task = writeQueue.then(async () => {
    const data = parseStoreFile(authFilePath());
    const result = await mutator(data);
    writeStore(data);
    return result;
  });
  writeQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}
