// src/forum/service.mjs —— 论坛业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 约束（tasks/T-003.md §4）：
//   - 公开读：板块、帖子列表、帖子详情；
//   - 登录写：发帖、回复、点赞、作者删除由 routes 层用 requireUser 把关；
//   - 只返回 status=PUBLISHED 的帖子和回复，软删除后不可见；
//   - 帖子列表 pinned desc → createdAt desc；回复 createdAt asc；
//   - 点赞按 (threadId,userId) 唯一，第二次调用取消；
//   - createThread 额外接受 refType/refId，供 T-004 创建订单讨论帖复用。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { THREAD_STATUS, ensureStore, mutateStore, newId, readStore } from './store.mjs';
import {
  PAGE_SIZE,
  assertBoardSlug,
  assertContent,
  assertRef,
  assertTitle,
  clampPage,
  parsePage,
  parsePageSize,
} from './validation.mjs';

const DELETED_AUTHOR_NAME = '已注销用户';
const EXCERPT_MAX = 120;

function nowIso() {
  return new Date().toISOString();
}

// 作者昵称来自认证数据文件；读失败时降级为占位名，不让论坛整体 500。
function userDirectory() {
  const directory = new Map();
  let store;
  try {
    store = readAuthStore();
  } catch {
    return directory;
  }
  for (const user of store.users || []) {
    directory.set(user.id, user);
  }
  return directory;
}

function authorNameOf(users, authorId) {
  const user = users.get(authorId);
  return user && typeof user.name === 'string' && user.name ? user.name : DELETED_AUTHOR_NAME;
}

function excerptOf(content) {
  const flat = String(content || '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > EXCERPT_MAX ? `${chars.slice(0, EXCERPT_MAX).join('')}…` : flat;
}

function countIndex(store) {
  const replies = new Map();
  const likes = new Map();
  for (const reply of store.replies) {
    if (reply.status !== THREAD_STATUS.PUBLISHED) continue;
    replies.set(reply.threadId, (replies.get(reply.threadId) || 0) + 1);
  }
  for (const like of store.likes) {
    likes.set(like.threadId, (likes.get(like.threadId) || 0) + 1);
  }
  return { replies, likes };
}

function likedSet(store, viewerId) {
  const set = new Set();
  if (!viewerId) return set;
  for (const like of store.likes) {
    if (like.userId === viewerId) set.add(like.threadId);
  }
  return set;
}

function compareThreads(a, b) {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  // 时间相同按文件里的插入顺序（Array.prototype.sort 稳定），保证列表顺序可复现。
  return b.createdAt.localeCompare(a.createdAt);
}

function compareReplies(a, b) {
  return a.createdAt.localeCompare(b.createdAt);
}

function contextFor(store, viewerId) {
  return {
    users: userDirectory(),
    counts: countIndex(store),
    liked: likedSet(store, viewerId),
  };
}

function toSummary(thread, ctx) {
  return {
    id: thread.id,
    boardSlug: thread.boardSlug,
    authorId: thread.authorId,
    authorName: authorNameOf(ctx.users, thread.authorId),
    title: thread.title,
    excerpt: excerptOf(thread.content),
    status: thread.status,
    pinned: thread.pinned,
    refType: thread.refType,
    refId: thread.refId,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    replyCount: ctx.counts.replies.get(thread.id) || 0,
    likeCount: ctx.counts.likes.get(thread.id) || 0,
    liked: ctx.liked.has(thread.id),
  };
}

function findPublishedThread(store, threadId) {
  const thread = store.threads.find((item) => item.id === threadId);
  if (!thread || thread.status !== THREAD_STATUS.PUBLISHED) {
    throw new HttpError(404, '帖子不存在或已删除');
  }
  return thread;
}

function requireActor(userId) {
  if (typeof userId !== 'string' || !userId.trim()) {
    throw new HttpError(401, '未登录');
  }
  return userId.trim();
}

function requireBoard(store, boardSlug) {
  const slug = assertBoardSlug(boardSlug);
  const board = store.boards.find((item) => item.slug === slug);
  if (!board) throw new HttpError(400, '板块不存在');
  return board;
}

export async function listBoards() {
  await ensureStore();
  const store = readStore();
  const counts = countIndex(store);
  const published = store.threads.filter((thread) => thread.status === THREAD_STATUS.PUBLISHED);

  return store.boards.map((board) => {
    const threads = published.filter((thread) => thread.boardSlug === board.slug);
    return {
      slug: board.slug,
      name: board.name,
      description: board.description,
      threadCount: threads.length,
      replyCount: threads.reduce((total, thread) => total + (counts.replies.get(thread.id) || 0), 0),
    };
  });
}

export async function listThreads({
  boardSlug = null,
  page = 1,
  pageSize = PAGE_SIZE,
  viewerId = null,
} = {}) {
  await ensureStore();
  const store = readStore();
  const slug = boardSlug ? assertBoardSlug(boardSlug) : null;
  if (slug && !store.boards.some((board) => board.slug === slug)) {
    throw new HttpError(404, '板块不存在');
  }

  const ctx = contextFor(store, viewerId);
  const published = store.threads
    .filter((thread) => thread.status === THREAD_STATUS.PUBLISHED)
    .filter((thread) => !slug || thread.boardSlug === slug)
    .sort(compareThreads);

  const size = parsePageSize(pageSize);
  const total = published.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = clampPage(parsePage(page), totalPages);
  const start = (current - 1) * size;

  return {
    boardSlug: slug,
    page: current,
    pageSize: size,
    total,
    totalPages,
    items: published.slice(start, start + size).map((thread) => toSummary(thread, ctx)),
  };
}

export async function getThread({ threadId, page = 1, pageSize = PAGE_SIZE, viewerId = null } = {}) {
  await ensureStore();
  const store = readStore();
  const thread = findPublishedThread(store, threadId);
  const ctx = contextFor(store, viewerId);
  const board = store.boards.find((item) => item.slug === thread.boardSlug) || null;

  const replies = store.replies
    .filter((reply) => reply.threadId === thread.id && reply.status === THREAD_STATUS.PUBLISHED)
    .sort(compareReplies);
  const size = parsePageSize(pageSize);
  const totalPages = Math.max(1, Math.ceil(replies.length / size));
  const current = clampPage(parsePage(page), totalPages);
  const start = (current - 1) * size;

  return {
    thread: {
      ...toSummary(thread, ctx),
      content: thread.content,
      boardName: board ? board.name : thread.boardSlug,
    },
    replies: {
      page: current,
      pageSize: size,
      total: replies.length,
      totalPages,
      items: replies.slice(start, start + size).map((reply) => ({
        id: reply.id,
        threadId: reply.threadId,
        authorId: reply.authorId,
        authorName: authorNameOf(ctx.users, reply.authorId),
        content: reply.content,
        createdAt: reply.createdAt,
      })),
    },
  };
}

// 供 routes 与 T-004 共用：创建帖子（含订单/需求关联）。
export async function createThread({
  boardSlug,
  title,
  content,
  authorId,
  refType = null,
  refId = null,
  pinned = false,
} = {}) {
  const author = requireActor(authorId);
  const cleanTitle = assertTitle(title);
  const cleanContent = assertContent(content);
  const ref = assertRef(refType, refId);
  await ensureStore();

  return mutateStore((store) => {
    const board = requireBoard(store, boardSlug);
    const now = nowIso();
    const thread = {
      id: newId('thr'),
      boardSlug: board.slug,
      authorId: author,
      title: cleanTitle,
      content: cleanContent,
      status: THREAD_STATUS.PUBLISHED,
      pinned: pinned === true,
      refType: ref.refType,
      refId: ref.refId,
      createdAt: now,
      updatedAt: now,
    };
    store.threads.push(thread);

    const ctx = contextFor(store, author);
    return {
      ...toSummary(thread, ctx),
      content: thread.content,
      boardName: board.name,
    };
  });
}

export async function createReply({ threadId, authorId, content } = {}) {
  const author = requireActor(authorId);
  const cleanContent = assertContent(content, '回复', 1, 2000);
  await ensureStore();

  return mutateStore((store) => {
    const thread = findPublishedThread(store, threadId);
    const now = nowIso();
    const reply = {
      id: newId('rep'),
      threadId: thread.id,
      authorId: author,
      content: cleanContent,
      status: THREAD_STATUS.PUBLISHED,
      createdAt: now,
    };
    store.replies.push(reply);
    thread.updatedAt = now;

    const ctx = contextFor(store, author);
    return {
      id: reply.id,
      threadId: reply.threadId,
      authorId: reply.authorId,
      authorName: authorNameOf(ctx.users, reply.authorId),
      content: reply.content,
      createdAt: reply.createdAt,
      replyCount: ctx.counts.replies.get(thread.id) || 0,
    };
  });
}

export async function toggleLike({ threadId, userId } = {}) {
  const viewer = requireActor(userId);
  await ensureStore();

  return mutateStore((store) => {
    const thread = findPublishedThread(store, threadId);
    const index = store.likes.findIndex(
      (like) => like.threadId === thread.id && like.userId === viewer
    );

    if (index >= 0) {
      store.likes.splice(index, 1);
    } else {
      store.likes.push({ threadId: thread.id, userId: viewer, createdAt: nowIso() });
    }

    const likeCount = store.likes.filter((like) => like.threadId === thread.id).length;
    return { threadId: thread.id, liked: index < 0, likeCount };
  });
}

export async function deleteThread({ threadId, userId } = {}) {
  const viewer = requireActor(userId);
  await ensureStore();

  return mutateStore((store) => {
    const thread = store.threads.find((item) => item.id === threadId);
    if (!thread || thread.status !== THREAD_STATUS.PUBLISHED) {
      throw new HttpError(404, '帖子不存在或已删除');
    }
    if (thread.authorId !== viewer) {
      throw new HttpError(403, '只有作者可以删除自己的帖子');
    }

    const now = nowIso();
    thread.status = THREAD_STATUS.DELETED;
    thread.updatedAt = now;
    // 回复同样软删除：只改 status，不物理删除记录。
    for (const reply of store.replies) {
      if (reply.threadId === thread.id) reply.status = THREAD_STATUS.DELETED;
    }

    return { threadId: thread.id, deleted: true };
  });
}

// 管理员删帖：不校验作者，其余行为与作者删帖一致（软删除，回复一并隐藏）。
export async function deleteThreadAsAdmin({ threadId } = {}) {
  await ensureStore();

  return mutateStore((store) => {
    const thread = store.threads.find((item) => item.id === threadId);
    if (!thread) throw new HttpError(404, '帖子不存在');
    if (thread.status === THREAD_STATUS.DELETED) {
      throw new HttpError(409, '帖子已经是删除状态');
    }

    const now = nowIso();
    thread.status = THREAD_STATUS.DELETED;
    thread.updatedAt = now;
    for (const reply of store.replies) {
      if (reply.threadId === thread.id) reply.status = THREAD_STATUS.DELETED;
    }

    return { threadId: thread.id, deleted: true };
  });
}
