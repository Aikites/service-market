// src/share/store.mjs —— 转发记录（data/shares.json，v26）。
//
// 只为一件事存在：给单子和帖子记「被转发几次」。所以刻意存得很薄——
// 目标、操作者（登录用户 id 或匿名 IP）、渠道、时间，没有正文副本，不跟着目标生命周期联动。
//
// 结构与其它 store 一致：tmp + rename 原子写、Promise 队列串行、0o600。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/shares.json';
export const SHARES_VERSION = 1;

// 单文件存储，条数得有上限：转发是高频低价值动作，留 90 天 / 2 万条足够看趋势。
const MAX_RECORDS = 20000;
const MAX_AGE_MS = 90 * 24 * 3600 * 1000;

export function sharesFilePath() {
  const custom = process.env.SHARES_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function emptyStore() {
  return { version: SHARES_VERSION, shares: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeShare(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const targetType = text(raw.targetType);
  if (targetType !== 'ORDER' && targetType !== 'THREAD') return null;
  const targetId = text(raw.targetId);
  if (!targetId) return null;
  const channel = text(raw.channel, 'LINK');
  return {
    id: text(raw.id) || `shr_${targetType.toLowerCase()}_${targetId}_${text(raw.createdAt)}`,
    targetType,
    targetId,
    userId: text(raw.userId) || null,
    ip: text(raw.ip) || null,
    channel: channel === 'NATIVE' || channel === 'COPY' ? channel : 'LINK',
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const cutoff = Date.now() - MAX_AGE_MS;
  const shares = (Array.isArray(data.shares) ? data.shares : [])
    .map(normalizeShare)
    .filter((item) => item && Number.isFinite(Date.parse(item.createdAt)))
    .filter((item) => Date.parse(item.createdAt) > cutoff)
    .slice(-MAX_RECORDS);
  return { version: SHARES_VERSION, shares };
}

export function readStore() {
  return readCached(sharesFilePath(), parseStoreFile);
}

function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();
  const body = readFileSync(file, 'utf8');
  if (!body.trim()) return emptyStore();
  try {
    return normalizeStore(JSON.parse(body));
  } catch {
    throw new DataError('转发记录');
  }
}

export function writeStore(data) {
  const file = sharesFilePath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    try {
      forget(file);
    } catch {
      /* 缓存清理失败不影响写入结果 */
    }
    throw error;
  }
  forget(file);
}

let queue = Promise.resolve();

export function mutateStore(mutator) {
  const run = queue.then(async () => {
    // 写路径不走读缓存：缓存可能落后于上一次 rename，用文件内容做基准才不会丢记录。
    const data = parseStoreFile(sharesFilePath());
    const result = await mutator(data);
    writeStore(data);
    return result;
  });
  queue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export function ensureStore() {
  const file = sharesFilePath();
  if (!existsSync(file)) writeStore(emptyStore());
}

export { MAX_RECORDS, MAX_AGE_MS };
