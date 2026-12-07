// src/forum/service.mjs —— 论坛业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 约束（tasks/T-003.md §4）：
//   - 公开读：板块、帖子列表、帖子详情；
//   - 登录写：发帖、回复、点赞、作者删除由 routes 层用 requireUser 把关；
//   - 只返回 status=PUBLISHED 的帖子和回复，软删除后不可见；
//   - 帖子列表 pinned desc → createdAt desc；回复 createdAt asc；
//   - 点赞按 (threadId,userId) 唯一，第二次调用取消；不能给自己点赞；
//   - 发帖/回复/点赞按用户限流（见 src/forum/ratelimit.mjs）；
//   - 帖子可由他人举报，举报落在统一的 data/reports.json；
//   - 论坛与订单互不写入：refType/refId 只是可选的展示标签，不再由订单服务自动建帖。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { assertClean } from '../moderation/sensitive.mjs';
import { notify, NOTIFY_TYPE } from '../notify/service.mjs';
import { createReport } from '../reports/service.mjs';
import { reclaimUploads } from '../uploads/reclaim.mjs';
import { imageExists } from '../uploads/service.mjs';
import { likeLimiter, postLimiter, replyLimiter } from './ratelimit.mjs';
import { THREAD_STATUS, ensureStore, mutateStore, newId, readStore } from './store.mjs';
import {
  EDIT_WINDOW_MS,
  MAX_IMAGES,
  PAGE_SIZE,
  assertBoardSlug,
  assertContent,
  assertRef,
  assertTitle,
  canEditAt,
  clampPage,
  normalizeImages,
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
    viewerId: viewerId || null,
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
    images: thread.images || [],
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    edited: (thread.editCount || 0) > 0,
    editedAt: thread.editedAt || null,
    editCount: thread.editCount || 0,
    canEdit: Boolean(ctx.viewerId) && ctx.viewerId === thread.authorId && canEditAt(thread.createdAt),
    replyCount: ctx.counts.replies.get(thread.id) || 0,
    likeCount: ctx.counts.likes.get(thread.id) || 0,
    liked: ctx.liked.has(thread.id),
  };
}

// 回复的公开形状（详情页与编辑接口共用，避免两处字段漂移）。
function toReply(reply, ctx) {
  return {
    id: reply.id,
    threadId: reply.threadId,
    authorId: reply.authorId,
    authorName: authorNameOf(ctx.users, reply.authorId),
    content: reply.content,
    status: reply.status,
    createdAt: reply.createdAt,
    edited: (reply.editCount || 0) > 0,
    editedAt: reply.editedAt || null,
    editCount: reply.editCount || 0,
    canEdit: Boolean(ctx.viewerId) && ctx.viewerId === reply.authorId && canEditAt(reply.createdAt),
  };
}

function assertEditWindow(createdAt) {
  if (canEditAt(createdAt)) return;
  if (EDIT_WINDOW_MS <= 0) throw new HttpError(409, '编辑功能已关闭');
  // 窗口可能被配成小数分钟（测试用），按秒显示，避免 Math.round 后变成「0 分钟」。
  const span =
    EDIT_WINDOW_MS < 60000
      ? `${Math.max(1, Math.round(EDIT_WINDOW_MS / 1000))} 秒`
      : `${Math.round(EDIT_WINDOW_MS / 60000)} 分钟`;
  throw new HttpError(409, `已超过 ${span}编辑窗口，无法修改`);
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
  q = '',
} = {}) {
  await ensureStore();
  const store = readStore();
  const slug = boardSlug ? assertBoardSlug(boardSlug) : null;
  if (slug && !store.boards.some((board) => board.slug === slug)) {
    throw new HttpError(404, '板块不存在');
  }
  // 关键词只在标题和正文里找，不做分词：校园站的数据量用 includes 足够，行为也可预期。
  const keyword = String(q || '').trim().slice(0, 60).toLowerCase();

  const ctx = contextFor(store, viewerId);
  const published = store.threads
    .filter((thread) => thread.status === THREAD_STATUS.PUBLISHED)
    .filter((thread) => !slug || thread.boardSlug === slug)
    .filter(
      (thread) =>
        !keyword ||
        String(thread.title || '').toLowerCase().includes(keyword) ||
        String(thread.content || '').toLowerCase().includes(keyword)
    )
    .sort(compareThreads);

  const size = parsePageSize(pageSize);
  const total = published.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = clampPage(parsePage(page), totalPages);
  const start = (current - 1) * size;

  return {
    boardSlug: slug,
    q: keyword,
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
      items: replies.slice(start, start + size).map((reply) => toReply(reply, ctx)),
    },
  };
}

// 供 routes 与 T-004 共用：创建帖子（含订单/需求关联）。
// 附图必须真实存在：只校验格式不够，否则可以伪造 /uploads/xxx.jpg 的死链。
// 引用附图时校验：必须是本站 /uploads/、文件真实存在，且属于作者本人。
// 只看存在性的话，知道 URL 就能把别人的图挂到自己帖子里；帖一删还会把别人文件回收掉。
const NOT_YOUR_IMAGE = '附图不存在或不属于当前账号，请重新上传';
function checkImages(images, userId) {
  if (images.length > 0 && !images.every((url) => imageExists(url, { forUser: userId }))) {
    throw new HttpError(400, NOT_YOUR_IMAGE);
  }
  return images;
}

export async function createThread({
  boardSlug,
  title,
  content,
  authorId,
  images,
  refType = null,
  refId = null,
  pinned = false,
} = {}) {
  const author = requireActor(authorId);
  const cleanTitle = assertTitle(title);
  const cleanContent = assertContent(content);
  assertClean(`${cleanTitle}\n${cleanContent}`, '标题或正文');
  const cleanImages = checkImages(normalizeImages(images), author);
  const ref = assertRef(refType, refId);
  // 频控放在校验之后：非法请求不占配额。
  postLimiter.assertAllowed(author);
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
      images: cleanImages,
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
  assertClean(cleanContent, '回复内容');
  replyLimiter.assertAllowed(author);
  await ensureStore();

  // 通知需要「楼主 + 标题」，在写锁内顺手取出来（避免写锁外再读一遍论坛数据）。
  let target = null;
  const reply = await mutateStore((store) => {
    const thread = findPublishedThread(store, threadId);
    const now = nowIso();
    const created = {
      id: newId('rep'),
      threadId: thread.id,
      authorId: author,
      content: cleanContent,
      status: THREAD_STATUS.PUBLISHED,
      createdAt: now,
    };
    store.replies.push(created);
    thread.updatedAt = now;
    target = { userId: thread.authorId, threadId: thread.id, title: thread.title };

    const ctx = contextFor(store, author);
    return {
      id: created.id,
      threadId: created.threadId,
      authorId: created.authorId,
      authorName: authorNameOf(ctx.users, created.authorId),
      content: created.content,
      createdAt: created.createdAt,
      replyCount: ctx.counts.replies.get(thread.id) || 0,
    };
  });

  // B1-5：自己的回复不提醒自己；mergeKey = threadId，同一帖连回多条只合并成一条并计数。
  if (target && target.userId !== author) {
    try {
      await notify({
        userId: target.userId,
        type: NOTIFY_TYPE.FORUM_REPLY,
        title: '帖子收到新回复',
        body: `${reply.authorName} 回复了「${target.title}」：${cleanContent.slice(0, 60)}`,
        link: `/forum/thread/${target.threadId}`,
        mergeKey: target.threadId,
        meta: { threadId: target.threadId, replyId: reply.id },
      });
    } catch (error) {
      console.error('[forum] 回复通知写入失败:', error && error.message ? error.message : error);
    }
  }

  return reply;
}

// B2-3 限时编辑：只有作者、只在窗口内、编辑后留痕；标题/正文都过长度与敏感词校验。
export async function editThread({ threadId, userId, title, content, images } = {}) {
  const viewer = requireActor(userId);
  await ensureStore();

  const result = await mutateStore((store) => {
    const thread = findPublishedThread(store, threadId);
    if (thread.authorId !== viewer) throw new HttpError(403, '只有作者可以编辑自己的帖子');
    assertEditWindow(thread.createdAt);
    if (title === undefined && content === undefined && images === undefined) {
      throw new HttpError(400, '没有需要修改的内容');
    }

    const nextTitle = title === undefined ? thread.title : assertTitle(title);
    const nextContent = content === undefined ? thread.content : assertContent(content);
    assertClean(`${nextTitle}\n${nextContent}`, '标题或正文');
    const nextImages =
      images === undefined ? thread.images || [] : checkImages(normalizeImages(images), viewer);
    // 换掉的图在事务外回收：先落盘新引用，再删旧文件，顺序反了会把新图误判成孤儿。
    const removedImages = (thread.images || []).filter((url) => !nextImages.includes(url));

    const now = nowIso();
    thread.title = nextTitle;
    thread.content = nextContent;
    thread.images = nextImages.slice(0, MAX_IMAGES);
    thread.updatedAt = now;
    thread.editedAt = now;
    thread.editCount = (thread.editCount || 0) + 1;

    const board = store.boards.find((item) => item.slug === thread.boardSlug) || null;
    const ctx = contextFor(store, viewer);
    return {
      ...toSummary(thread, ctx),
      content: thread.content,
      boardName: board ? board.name : thread.boardSlug,
      removedImages,
    };
  });

  if (result.removedImages.length) reclaimUploads(result.removedImages);
  delete result.removedImages;
  return result;
}

export async function editReply({ replyId, userId, content } = {}) {
  const viewer = requireActor(userId);
  if (content === undefined) throw new HttpError(400, '没有需要修改的内容');
  await ensureStore();

  return mutateStore((store) => {
    const reply = store.replies.find((item) => item.id === replyId);
    if (!reply || reply.status !== THREAD_STATUS.PUBLISHED) {
      throw new HttpError(404, '回复不存在或已删除');
    }
    if (reply.authorId !== viewer) throw new HttpError(403, '只有作者可以编辑自己的回复');
    assertEditWindow(reply.createdAt);

    const nextContent = assertContent(content, '回复', 1, 2000);
    assertClean(nextContent, '回复内容');

    const now = nowIso();
    reply.content = nextContent;
    reply.editedAt = now;
    reply.editCount = (reply.editCount || 0) + 1;

    const ctx = contextFor(store, viewer);
    return toReply(reply, ctx);
  });
}

export async function toggleLike({ threadId, userId } = {}) {
  const viewer = requireActor(userId);
  likeLimiter.assertAllowed(viewer);
  await ensureStore();

  return mutateStore((store) => {
    const thread = findPublishedThread(store, threadId);
    // 自己给自己点赞会把热度刷成噪音，直接拒绝。
    if (thread.authorId === viewer) throw new HttpError(400, '不能给自己的帖子点赞');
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

  const result = await mutateStore((store) => {
    const thread = store.threads.find((item) => item.id === threadId);
    if (!thread || thread.status !== THREAD_STATUS.PUBLISHED) {
      throw new HttpError(404, '帖子不存在或已删除');
    }
    if (thread.authorId !== viewer) {
      throw new HttpError(403, '只有作者可以删除自己的帖子');
    }

    const now = nowIso();
    // 先摘掉图片引用：软删除记录留着，图不该继续占磁盘和配额。
    const images = Array.isArray(thread.images) ? thread.images.slice() : [];
    thread.images = [];
    thread.status = THREAD_STATUS.DELETED;
    thread.updatedAt = now;
    // 回复同样软删除：只改 status，不物理删除记录。
    for (const reply of store.replies) {
      if (reply.threadId === thread.id) reply.status = THREAD_STATUS.DELETED;
    }

    return { threadId: thread.id, deleted: true, images };
  });

  if (result.images.length) reclaimUploads(result.images);
  return { threadId: result.threadId, deleted: true };
}

// 管理员删帖：不校验作者，其余行为与作者删帖一致（软删除，回复一并隐藏）。
export async function deleteThreadAsAdmin({ threadId } = {}) {
  await ensureStore();

  const result = await mutateStore((store) => {
    const thread = store.threads.find((item) => item.id === threadId);
    if (!thread) throw new HttpError(404, '帖子不存在');
    if (thread.status === THREAD_STATUS.DELETED) {
      throw new HttpError(409, '帖子已经是删除状态');
    }

    const now = nowIso();
    const images = Array.isArray(thread.images) ? thread.images.slice() : [];
    thread.images = [];
    thread.status = THREAD_STATUS.DELETED;
    thread.updatedAt = now;
    for (const reply of store.replies) {
      if (reply.threadId === thread.id) reply.status = THREAD_STATUS.DELETED;
    }

    return { threadId: thread.id, deleted: true, images };
  });

  if (result.images.length) reclaimUploads(result.images);
  return { threadId: result.threadId, deleted: true };
}

// 管理员置顶：只对仍公开的帖子生效。取消置顶后 pinned=false，排序自然回落。
// 置顶是运营位，不产生通知——作者看到的是"帖子被顶上去了"，不需要打扰。
export async function setThreadPinned({ threadId, pinned } = {}) {
  await ensureStore();

  return mutateStore((store) => {
    const thread = store.threads.find((item) => item.id === threadId);
    if (!thread) throw new HttpError(404, '帖子不存在');
    if (thread.status !== THREAD_STATUS.PUBLISHED) {
      throw new HttpError(409, '已删除的帖子不能置顶');
    }

    const next = pinned === true;
    thread.pinned = next;
    thread.updatedAt = nowIso();
    return { threadId: thread.id, pinned: next };
  });
}

// 封禁时清理存量：把该作者仍公开的帖子连同回复一起软删除。
// 只改 status，不物理删记录，解封后也能人工追溯。
export async function hideThreadsOfAuthor({ authorId } = {}) {
  const author = requireActor(authorId);
  await ensureStore();

  const result = await mutateStore((store) => {
    const now = nowIso();
    const hidden = new Set();
    const images = [];
    for (const thread of store.threads) {
      if (thread.authorId !== author || thread.status !== THREAD_STATUS.PUBLISHED) continue;
      if (Array.isArray(thread.images)) images.push(...thread.images);
      thread.images = [];
      thread.status = THREAD_STATUS.DELETED;
      thread.updatedAt = now;
      thread.hiddenByBan = true;
      hidden.add(thread.id);
    }
    let replies = 0;
    for (const reply of store.replies) {
      if (reply.status !== THREAD_STATUS.PUBLISHED) continue;
      if (!hidden.has(reply.threadId)) continue;
      reply.status = THREAD_STATUS.DELETED;
      replies += 1;
    }
    return { threads: hidden.size, replies, images };
  });

  if (result.images.length) reclaimUploads(result.images);
  return { threads: result.threads, replies: result.replies };
}

// 举报帖子：只能举报别人仍可见的帖子；同一人对同一帖只保留一条待处理举报。
export async function reportThread({ threadId, userId, reason } = {}) {
  const viewer = requireActor(userId);
  await ensureStore();

  const store = readStore();
  const thread = findPublishedThread(store, threadId);
  if (thread.authorId === viewer) throw new HttpError(400, '不能举报自己的帖子');

  return createReport({
    kind: 'THREAD',
    targetId: thread.id,
    reporterId: viewer,
    reason,
    context: { title: thread.title, boardSlug: thread.boardSlug },
  });
}
