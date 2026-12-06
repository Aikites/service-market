// src/forum/store.mjs —— v0 论坛数据文件（data/forum.json）。
//
// 设计边界（tasks/T-003.md §3）：
//   - 默认 data/forum.json，可用 FORUM_DATA_FILE 覆盖（测试必须用临时文件）；
//   - 目录不存在时创建；tmp + rename 原子替换；文件权限尽量 0o600（Windows 忽略）；
//   - 同进程写操作用 Promise 队列串行，避免并发写坏 JSON（与 src/auth/store.mjs 同一思路）；
//   - 首次访问且文件不存在时写入三个默认板块（幂等）；
//   - 帖子/回复不物理删除，只把 status 改成 DELETED；
//   - 只读读取走解析缓存，写路径不走缓存（见 src/storage/read-cache.mjs）。
//
// 明确限制：这是单实例文件存储，不是生产数据库；多进程/多实例会互相覆盖。

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/forum.json';
export const FORUM_VERSION = 1;
export const THREAD_STATUS = { PUBLISHED: 'PUBLISHED', DELETED: 'DELETED' };

// 三个固定板块：首次写入后由 data/forum.json 作为权威来源。
export const DEFAULT_BOARDS = [
  { slug: 'tech', name: '技术交流', description: '技术问题、方案讨论' },
  { slug: 'demand', name: '需求讨论', description: '需求澄清与自由讨论' },
  { slug: 'chat', name: '闲聊灌水', description: '非技术闲聊' },
];

export function forumFilePath() {
  const custom = process.env.FORUM_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function emptyStore() {
  return {
    version: FORUM_VERSION,
    boards: DEFAULT_BOARDS.map((board) => ({ ...board })),
    threads: [],
    replies: [],
    likes: [],
  };
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function normalizeBoards(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const boards = list
    .filter((board) => board && typeof board === 'object' && typeof board.slug === 'string')
    .map((board) => ({
      slug: board.slug,
      name: text(board.name, board.slug),
      description: text(board.description),
    }));
  return boards.length > 0 ? boards : DEFAULT_BOARDS.map((board) => ({ ...board }));
}

function normalizeThread(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.title !== 'string') return null;
  const status = raw.status === THREAD_STATUS.DELETED ? THREAD_STATUS.DELETED : THREAD_STATUS.PUBLISHED;
  return {
    id: raw.id,
    boardSlug: text(raw.boardSlug),
    authorId: text(raw.authorId),
    title: raw.title,
    content: text(raw.content),
    status,
    pinned: raw.pinned === true,
    refType: typeof raw.refType === 'string' ? raw.refType : null,
    refId: typeof raw.refId === 'string' ? raw.refId : null,
    // 附图（B2-6）：只存本站 /uploads/ 的相对地址，最多 3 张。
    images: Array.isArray(raw.images)
      ? raw.images
          .filter(
            (url) =>
              typeof url === 'string' &&
              /^\/uploads\/[A-Za-z0-9_-]{16,64}\.(?:jpg|png|webp|gif)$/.test(url)
          )
          .slice(0, 3)
      : [],
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
    updatedAt: text(raw.updatedAt, text(raw.createdAt, new Date(0).toISOString())),
    // 限时编辑留痕（B2-3）：editedAt 记录最后一次编辑时间，editCount 供前端显示「已编辑」。
    editedAt: raw.editedAt ? text(raw.editedAt) : null,
    editCount: Number.isInteger(raw.editCount) && raw.editCount > 0 ? raw.editCount : 0,
  };
}

function normalizeReply(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.threadId !== 'string') return null;
  const status = raw.status === THREAD_STATUS.DELETED ? THREAD_STATUS.DELETED : THREAD_STATUS.PUBLISHED;
  return {
    id: raw.id,
    threadId: raw.threadId,
    authorId: text(raw.authorId),
    content: text(raw.content),
    status,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
    editedAt: raw.editedAt ? text(raw.editedAt) : null,
    editCount: Number.isInteger(raw.editCount) && raw.editCount > 0 ? raw.editCount : 0,
  };
}

function normalizeLike(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.threadId !== 'string' || typeof raw.userId !== 'string') return null;
  return {
    threadId: raw.threadId,
    userId: raw.userId,
    createdAt: text(raw.createdAt, new Date(0).toISOString()),
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: FORUM_VERSION,
    boards: normalizeBoards(data.boards),
    threads: Array.isArray(data.threads) ? data.threads.map(normalizeThread).filter(Boolean) : [],
    replies: Array.isArray(data.replies) ? data.replies.map(normalizeReply).filter(Boolean) : [],
    likes: Array.isArray(data.likes) ? data.likes.map(normalizeLike).filter(Boolean) : [],
  };
}

export function readStore() {
  return readCached(forumFilePath(), parseStoreFile);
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
    // 不把文件内容或路径细节抛给客户端，由 HTTP 层统一返回通用错误。
    throw new DataError('论坛');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = forumFilePath();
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

// 读-改-写整段串行：mutator 内可以抛错，抛错时不落盘。
export function mutateStore(mutator) {
  const task = writeQueue.then(async () => {
    const data = parseStoreFile(forumFilePath());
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

// 首次访问时落盘三个默认板块；文件已存在时也会按当前结构重写一次（幂等）。
export function ensureStore() {
  if (!ensurePromise) {
    ensurePromise = mutateStore((data) => data).catch((error) => {
      ensurePromise = null;
      throw error;
    });
  }
  return ensurePromise;
}
