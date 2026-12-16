// src/favorites/store.mjs —— 收藏数据文件（data/favorites.json）。
//
// 与其它模块同一套存储约定：
//   - 默认 data/favorites.json，可用 FAVORITES_DATA_FILE 覆盖（测试必须用临时文件）；
//   - 目录不存在时创建；tmp + rename 原子替换；文件权限尽量 0o600（Windows 忽略）；
//   - 同进程写操作用 Promise 队列串行，避免并发写坏 JSON；
//   - 只读读取走解析缓存，写路径不走缓存。
//
// 一条收藏 = 一个 (userId, kind, targetId) 三元组，天然去重，不需要额外的联合主键。

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/favorites.json';
export const FAVORITES_VERSION = 1;

export function favoritesFilePath() {
  const custom = process.env.FAVORITES_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function emptyStore() {
  return { version: FAVORITES_VERSION, items: [] };
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.userId !== 'string' || typeof raw.targetId !== 'string') return null;
  const kind = raw.kind === 'THREAD' ? 'THREAD' : raw.kind === 'ORDER' ? 'ORDER' : null;
  if (!kind) return null;
  return {
    id: text(raw.id, newId('fav')),
    userId: raw.userId,
    kind,
    targetId: raw.targetId,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: FAVORITES_VERSION,
    items: Array.isArray(data.items) ? data.items.map(normalizeItem).filter(Boolean) : [],
  };
}

function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();
  const content = readFileSync(file, 'utf8');
  if (!content.trim()) return emptyStore();
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DataError('收藏');
  }
  return normalizeStore(parsed);
}

export function readStore() {
  return readCached(favoritesFilePath(), parseStoreFile);
}

export function writeStore(data) {
  const file = favoritesFilePath();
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
    const data = parseStoreFile(favoritesFilePath());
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
