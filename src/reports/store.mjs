// src/reports/store.mjs —— 举报数据文件（data/reports.json）。
//
// 统一存放帖子举报、用户（私信骚扰）举报与订单纠纷举报，便于管理端一处处置。
// 与其它 store 同一套边界：单文件、tmp + rename 原子替换、Promise 队列串行、0o600。
// 只读读取走解析缓存，写路径不走缓存（见 src/storage/read-cache.mjs）。
//
// 结构：
//   reports: [{ id, kind:'THREAD'|'USER'|'ORDER', targetId, reporterId, reason,
//               context:{ title?, name? }, status:'OPEN'|'RESOLVED'|'DISMISSED',
//               createdAt, handledAt, handledBy, note }]

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/reports.json';
export const REPORTS_VERSION = 1;
export const REPORT_STATUS = { OPEN: 'OPEN', RESOLVED: 'RESOLVED', DISMISSED: 'DISMISSED' };

export function reportsFilePath() {
  const custom = process.env.REPORTS_DATA_FILE;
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
  return { version: REPORTS_VERSION, reports: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeReport(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.targetId !== 'string') return null;
  if (!['THREAD', 'USER', 'ORDER'].includes(raw.kind)) return null;
  if (typeof raw.reporterId !== 'string') return null;
  const status = Object.values(REPORT_STATUS).includes(raw.status) ? raw.status : REPORT_STATUS.OPEN;
  return {
    id: raw.id,
    kind: raw.kind,
    targetId: raw.targetId,
    reporterId: raw.reporterId,
    reason: text(raw.reason),
    context: raw.context && typeof raw.context === 'object' ? raw.context : {},
    status,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
    handledAt: raw.handledAt ? text(raw.handledAt) : null,
    handledBy: raw.handledBy ? text(raw.handledBy) : null,
    note: raw.note ? text(raw.note) : null,
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: REPORTS_VERSION,
    reports: Array.isArray(data.reports) ? data.reports.map(normalizeReport).filter(Boolean) : [],
  };
}

export function readStore() {
  return readCached(reportsFilePath(), parseStoreFile);
}

// 不走缓存的解析：写路径专用。
function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();

  const content = readFileSync(file, 'utf8');
  if (!content.trim()) return emptyStore();

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DataError('举报');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = reportsFilePath();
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
    const data = parseStoreFile(reportsFilePath());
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
