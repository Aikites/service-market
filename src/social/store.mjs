// src/social/store.mjs —— 关注关系（data/social.json，第二批 B2-5）。
//
// 只存单向关注：followerId 关注 followeeId。拉黑在 messages 模块，两者互不影响。
// 结构与其它 store 一致：tmp + rename 原子写、Promise 队列串行、0o600。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/social.json';
export const SOCIAL_VERSION = 1;

export function socialFilePath() {
  const custom = process.env.SOCIAL_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function emptyStore() {
  return { version: SOCIAL_VERSION, follows: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeFollow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.followerId !== 'string' || typeof raw.followeeId !== 'string') return null;
  if (!raw.followerId || !raw.followeeId || raw.followerId === raw.followeeId) return null;
  return {
    followerId: raw.followerId,
    followeeId: raw.followeeId,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const follows = Array.isArray(data.follows) ? data.follows.map(normalizeFollow).filter(Boolean) : [];
  // 去重：同一对关系只保留一条（并发关注可能写进两行）。
  const seen = new Set();
  const unique = [];
  for (const follow of follows) {
    const key = `${follow.followerId}|${follow.followeeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(follow);
  }
  return { version: SOCIAL_VERSION, follows: unique };
}

export function readStore() {
  return readCached(socialFilePath(), parseStoreFile);
}

function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();
  const content = readFileSync(file, 'utf8');
  if (!content.trim()) return emptyStore();

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DataError('关注关系');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = socialFilePath();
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
    const data = parseStoreFile(socialFilePath());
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
