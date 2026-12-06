// src/messages/store.mjs —— 私信数据文件（data/messages.json）。
//
// 与 forum/orders 的 store 同一套思路：
//   - 默认 data/messages.json，可用 MESSAGES_DATA_FILE 覆盖（测试必须用临时文件）；
//   - tmp + rename 原子替换，权限尽量 0o600（Windows 忽略）；
//   - 同进程写操作用 Promise 队列串行，避免并发写坏 JSON。
//
// 结构：
//   conversations: [{ id, participants:[userId, userId], createdAt, updatedAt, lastMessageAt }]
//   messages:      [{ id, conversationId, fromId, toId, body, createdAt, readAt,
//                     orderId, orderTitle, orderPriceCents, orderStatus }]
//   orderId 非空表示这条私信附带了自己发布的订单卡片；快照字段只用于订单不存在时兜底。
//   blocks:        [{ userId, blockedId, createdAt }]  userId 拉黑了 blockedId
// 会话按 participants 两人固定成对，不区分发起方。
// 举报统一落在 data/reports.json（见 src/reports/），这里只存拉黑关系。
// 只读读取走解析缓存，写路径不走缓存（见 src/storage/read-cache.mjs）。

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/messages.json';
export const MESSAGES_VERSION = 1;

export function messagesFilePath() {
  const custom = process.env.MESSAGES_DATA_FILE;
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
  return { version: MESSAGES_VERSION, conversations: [], messages: [], blocks: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeConversation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string') return null;
  if (!Array.isArray(raw.participants) || raw.participants.length !== 2) return null;
  const participants = raw.participants.filter((id) => typeof id === 'string' && id);
  if (participants.length !== 2) return null;
  const createdAt = text(raw.createdAt, new Date(0).toISOString());
  return {
    id: raw.id,
    participants,
    createdAt,
    updatedAt: text(raw.updatedAt, createdAt),
    lastMessageAt: raw.lastMessageAt ? text(raw.lastMessageAt) : null,
  };
}

function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.conversationId !== 'string') return null;
  if (typeof raw.fromId !== 'string' || typeof raw.toId !== 'string') return null;
  return {
    id: raw.id,
    conversationId: raw.conversationId,
    fromId: raw.fromId,
    toId: raw.toId,
    body: text(raw.body),
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
    readAt: raw.readAt ? text(raw.readAt) : null,
    orderId: raw.orderId ? text(raw.orderId) : null,
    orderTitle: raw.orderTitle ? text(raw.orderTitle) : null,
    orderPriceCents: Number.isInteger(raw.orderPriceCents) ? raw.orderPriceCents : null,
    orderStatus: raw.orderStatus ? text(raw.orderStatus) : null,
  };
}

function normalizeBlock(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.userId !== 'string' || typeof raw.blockedId !== 'string') return null;
  if (!raw.userId || !raw.blockedId || raw.userId === raw.blockedId) return null;
  return {
    userId: raw.userId,
    blockedId: raw.blockedId,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: MESSAGES_VERSION,
    conversations: Array.isArray(data.conversations)
      ? data.conversations.map(normalizeConversation).filter(Boolean)
      : [],
    messages: Array.isArray(data.messages) ? data.messages.map(normalizeMessage).filter(Boolean) : [],
    blocks: Array.isArray(data.blocks) ? data.blocks.map(normalizeBlock).filter(Boolean) : [],
  };
}

export function readStore() {
  return readCached(messagesFilePath(), parseStoreFile);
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
    throw new DataError('私信');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = messagesFilePath();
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
    const data = parseStoreFile(messagesFilePath());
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

// 首次访问时把空库落盘，后续读取就有稳定文件（幂等）。
export function ensureStore() {
  if (!ensurePromise) {
    ensurePromise = mutateStore((data) => data).catch((error) => {
      ensurePromise = null;
      throw error;
    });
  }
  return ensurePromise;
}
