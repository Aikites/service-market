// src/risk/store.mjs —— 风控数据文件（data/risk.json）。
//
// 与其它 store 同一套边界：单文件、tmp + rename 原子替换、Promise 队列串行、0o600；
// 只读读取走解析缓存，写路径不走缓存（见 src/storage/read-cache.mjs）。
//
// 结构（docs/risk-control.md §0.2 / §6）：
//   penalties: [{
//     id, userId, type, scope, dayKey, orderId, at, until, status, note, source,
//     appeal: { status, reason, at, handledBy, handledAt, note } | null,
//     appealCount（已提交申诉次数，用于「同一处罚最多 2 次」）,
//     revokedAt, revokedBy
//   }]
//   logs:      [{ id, at, userId, rule, detail }]
//   allowlist: [{ userId, note, createdAt, by }]
//   flags:     [{ id, kind, orderId, userId, peerId, at, status, note, handledBy, handledAt, detail }]
//
// 说明：
//   - penalty.type 见 src/risk/rules.mjs 的 PENALTY_TYPE；
//   - penalty.status：ACTIVE（生效，计入阈值）/ PENDING（待后台复核，不计入）/
//     REVOKED（已撤销，不计入、也不再限制）；
//   - penalty.until 为限制到期时间，null 表示「仅警告、无限制」。

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/risk.json';
export const RISK_VERSION = 1;

export const PENALTY_STATUS = { ACTIVE: 'ACTIVE', PENDING: 'PENDING', REVOKED: 'REVOKED' };
export const APPEAL_STATUS = { NONE: 'NONE', PENDING: 'PENDING', ACCEPTED: 'ACCEPTED', REJECTED: 'REJECTED' };
export const FLAG_STATUS = { PENDING: 'PENDING', CONFIRMED: 'CONFIRMED', PASSED: 'PASSED' };
export const FLAG_KIND = { SUSPECT_FAST: 'SUSPECT_FAST', SAME_IP: 'SAME_IP' };

export function riskFilePath() {
  const custom = process.env.RISK_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

export function emptyStore() {
  return { version: RISK_VERSION, penalties: [], logs: [], allowlist: [], flags: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' && value ? value : fallback;
}

function normalizeAppeal(raw) {
  if (!raw || typeof raw !== 'object') {
    return { status: APPEAL_STATUS.NONE, reason: null, at: null, handledBy: null, handledAt: null, note: null };
  }
  const status = Object.values(APPEAL_STATUS).includes(raw.status) ? raw.status : APPEAL_STATUS.NONE;
  return {
    status,
    reason: raw.reason ? text(raw.reason) : null,
    at: raw.at ? text(raw.at) : null,
    handledBy: raw.handledBy ? text(raw.handledBy) : null,
    handledAt: raw.handledAt ? text(raw.handledAt) : null,
    note: raw.note ? text(raw.note) : null,
  };
}

function normalizePenalty(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.userId !== 'string') return null;
  if (typeof raw.type !== 'string') return null;
  const status = Object.values(PENALTY_STATUS).includes(raw.status) ? raw.status : PENALTY_STATUS.ACTIVE;
  return {
    id: raw.id,
    userId: raw.userId,
    type: raw.type,
    scope: text(raw.scope, 'CREATE'),
    dayKey: text(raw.dayKey),
    orderId: raw.orderId ? text(raw.orderId) : null,
    at: text(raw.at, new Date(0).toISOString()),
    until: raw.until ? text(raw.until) : null,
    status,
    note: raw.note ? text(raw.note) : null,
    source: text(raw.source, 'SYSTEM'),
    appeal: normalizeAppeal(raw.appeal),
    // 申诉次数必须是数字类型：缺省或非法值一律按 0 处理，避免「已用尽」被误判。
    appealCount: Number.isInteger(raw.appealCount) && raw.appealCount > 0 ? raw.appealCount : 0,
    revokedAt: raw.revokedAt ? text(raw.revokedAt) : null,
    revokedBy: raw.revokedBy ? text(raw.revokedBy) : null,
    count: Number.isInteger(raw.count) ? raw.count : null,
  };
}

function normalizeLog(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.userId !== 'string') return null;
  return {
    id: raw.id,
    at: text(raw.at, new Date(0).toISOString()),
    userId: raw.userId,
    rule: text(raw.rule, 'UNKNOWN'),
    detail: raw.detail && typeof raw.detail === 'object' ? raw.detail : {},
  };
}

function normalizeAllow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.userId !== 'string' || !raw.userId) return null;
  return {
    userId: raw.userId,
    note: raw.note ? text(raw.note) : null,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
    by: raw.by ? text(raw.by) : null,
  };
}

function normalizeFlag(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.kind !== 'string') return null;
  const status = Object.values(FLAG_STATUS).includes(raw.status) ? raw.status : FLAG_STATUS.PENDING;
  return {
    id: raw.id,
    kind: raw.kind,
    orderId: raw.orderId ? text(raw.orderId) : null,
    userId: raw.userId ? text(raw.userId) : null,
    peerId: raw.peerId ? text(raw.peerId) : null,
    at: text(raw.at, new Date(0).toISOString()),
    status,
    note: raw.note ? text(raw.note) : null,
    handledBy: raw.handledBy ? text(raw.handledBy) : null,
    handledAt: raw.handledAt ? text(raw.handledAt) : null,
    detail: raw.detail && typeof raw.detail === 'object' ? raw.detail : {},
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: RISK_VERSION,
    penalties: Array.isArray(data.penalties) ? data.penalties.map(normalizePenalty).filter(Boolean) : [],
    logs: Array.isArray(data.logs) ? data.logs.map(normalizeLog).filter(Boolean) : [],
    allowlist: Array.isArray(data.allowlist) ? data.allowlist.map(normalizeAllow).filter(Boolean) : [],
    flags: Array.isArray(data.flags) ? data.flags.map(normalizeFlag).filter(Boolean) : [],
  };
}

export function readStore() {
  return readCached(riskFilePath(), parseStoreFile);
}

// 不走缓存的解析：写路径专用（对象会被就地修改）。
function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();

  const content = readFileSync(file, 'utf8');
  if (!content.trim()) return emptyStore();

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DataError('风控');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = riskFilePath();
  mkdirSync(dirname(file), { recursive: true });

  const payload = normalizeStore(data);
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

export function mutateStore(mutator) {
  const task = writeQueue.then(async () => {
    const data = parseStoreFile(riskFilePath());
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

let ensurePromise = null;

// 首次访问时把空库落盘，保证 health 与备份都能看到稳定文件（幂等）。
export function ensureStore() {
  if (!ensurePromise) {
    ensurePromise = mutateStore((data) => data).catch((error) => {
      ensurePromise = null;
      throw error;
    });
  }
  return ensurePromise;
}
