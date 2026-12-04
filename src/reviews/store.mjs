// src/reviews/store.mjs —— 评价数据文件（data/reviews.json）。
//
// 与 forum/orders/messages 同一套思路：
//   - 默认 data/reviews.json，可用 REVIEWS_DATA_FILE 覆盖（测试必须用临时文件）；
//   - tmp + rename 原子替换，权限尽量 0o600（Windows 忽略）；
//   - 同进程写操作用 Promise 队列串行，避免并发写坏 JSON。
//
// 结构：
//   reviews: [{ id, orderId, fromId, toId, role, rating, comment, createdAt }]
//   role 是评价人身份：'buyer'（发单方评接单人）/ 'provider'（接单人评发单方）。
//   一个订单里每个用户最多一条：orderId + fromId 唯一。

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/reviews.json';
export const REVIEWS_VERSION = 1;

export function reviewsFilePath() {
  const custom = process.env.REVIEWS_DATA_FILE;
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
  return { version: REVIEWS_VERSION, reviews: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeReview(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.orderId !== 'string') return null;
  if (typeof raw.fromId !== 'string' || typeof raw.toId !== 'string') return null;
  const rating = Number(raw.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return null;
  return {
    id: raw.id,
    orderId: raw.orderId,
    fromId: raw.fromId,
    toId: raw.toId,
    role: raw.role === 'provider' ? 'provider' : 'buyer',
    rating,
    comment: text(raw.comment),
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: REVIEWS_VERSION,
    reviews: Array.isArray(data.reviews) ? data.reviews.map(normalizeReview).filter(Boolean) : [],
  };
}

export function readStore() {
  const file = reviewsFilePath();
  if (!existsSync(file)) return emptyStore();

  const content = readFileSync(file, 'utf8');
  if (!content.trim()) return emptyStore();

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('评价数据文件损坏，需人工处理');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = reviewsFilePath();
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
  return payload;
}

let writeQueue = Promise.resolve();

export function mutateStore(mutator) {
  const task = writeQueue.then(async () => {
    const data = readStore();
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
