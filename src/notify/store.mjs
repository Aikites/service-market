// src/notify/store.mjs —— 通知数据文件（data/notifications.json）。
//
// 与其它 store 同一套边界：单文件、tmp + rename 原子替换、Promise 队列串行、0o600；
// 只读走解析缓存（mtime:ino:size 失效），写路径不走缓存。
//
// 结构：
//   items: [{
//     id, userId, type, title, body, link, createdAt, readAt,
//     mergeKey, count, meta
//   }]
//
// 说明：
//   - type 见 src/notify/service.mjs 的 NOTIFY_TYPE；
//   - readAt 为 null 表示未读；
//   - mergeKey 非空时，「同用户 + 同 type + 同 key + 未读」会合并成一条（count++），
//     避免「同一个人连回 50 帖」把通知列表顶爆；
//   - 每用户最多 200 条（NOTIFY_MAX_PER_USER），超出时裁掉最旧的。

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/notifications.json';
export const NOTIFICATIONS_VERSION = 1;

export function notificationsFilePath() {
  const custom = process.env.NOTIFICATIONS_DATA_FILE;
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
  return { version: NOTIFICATIONS_VERSION, items: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' && value ? value : fallback;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.userId !== 'string') return null;
  if (typeof raw.type !== 'string' || !raw.type) return null;
  return {
    id: raw.id,
    userId: raw.userId,
    type: raw.type,
    title: text(raw.title, '通知'),
    body: text(raw.body),
    link: raw.link ? text(raw.link) : null,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
    readAt: raw.readAt ? text(raw.readAt) : null,
    mergeKey: raw.mergeKey ? text(raw.mergeKey) : null,
    count: Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 1,
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: NOTIFICATIONS_VERSION,
    items: Array.isArray(data.items) ? data.items.map(normalizeItem).filter(Boolean) : [],
  };
}

export function readStore() {
  return readCached(notificationsFilePath(), parseStoreFile);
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
    throw new DataError('通知');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = notificationsFilePath();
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
    const data = parseStoreFile(notificationsFilePath());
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
