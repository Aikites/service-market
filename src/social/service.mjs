// src/social/service.mjs —— 个人主页、关注与动态流（第二批 B2-4 / B2-5）。
//
// 口径：
//   - 关注是单向的，重复关注幂等，再调一次取关；
//   - 不能关注自己、不能关注不存在的账号、被封禁账号不可被关注；
//   - 个人主页公开：昵称、签名、装扮、加入时间、信用档位、统计、最近帖子；**不返回邮箱、IP、处罚明细**；
//   - 动态流 = 关注的人 + 自己的帖子，按时间倒序；没有关注时回全站热门并标 fallback；
//   - 关注数与频率都有闸：social.json 每次关注整份重写，不限制就是写放大入口。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { THREAD_STATUS, readStore as readForumStore } from '../forum/store.mjs';
import { createRateLimiter } from '../messages/ratelimit.mjs';
import { publicAppearanceOf } from '../profile/service.mjs';
import { reputationOf } from '../reviews/service.mjs';
import { creditTier } from '../risk/service.mjs';
import { mutateStore, readStore } from './store.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FEED_PAGE_SIZE = 10;
const MAX_FEED_PAGE_SIZE = 20;
const MAX_LIST = 50;
const RECENT_THREADS = 5;

// 关注上限：文件存储下每一次关注都要重写整份 social.json，
// 无上限时一个脚本就能把文件灌到十几 MB，之后每次读写都变慢。500 对小站足够。
const MAX_FOLLOWING = (() => {
  const parsed = Number(process.env.MAX_FOLLOWING);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 500;
})();

// 频控：正常用户不会 10 秒内关注十几个人；脚本刷关注会先撞到这里。
// 按用户计（跨会话），进程内窗口，重启清零，与文件存储的单实例边界一致。
const followLimiter = createRateLimiter({
  burstWindowMs: 10_000,
  burstLimit: 10,
  sustainedWindowMs: 60_000,
  sustainedLimit: 30,
  label: '关注',
});

// 仅供测试使用：清空关注频控计数。
export function resetFollowRateLimit() {
  followLimiter.reset();
}

function nowIso() {
  return new Date().toISOString();
}

function assertId(value, label) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!ID_RE.test(id)) throw new HttpError(400, `${label}不合法`);
  return id;
}

function usersOf() {
  try {
    return readAuthStore().users || [];
  } catch {
    return [];
  }
}

function findUser(users, userId) {
  return users.find((user) => user.id === userId) || null;
}

function nameOf(users, userId) {
  const user = findUser(users, userId);
  return user && typeof user.name === 'string' && user.name ? user.name : '已注销用户';
}

function threadIndex(threads) {
  const replyCounts = new Map();
  const likeCounts = new Map();
  const forum = readForumStore();
  for (const reply of forum.replies) {
    if (reply.status !== THREAD_STATUS.PUBLISHED) continue;
    replyCounts.set(reply.threadId, (replyCounts.get(reply.threadId) || 0) + 1);
  }
  for (const like of forum.likes) {
    likeCounts.set(like.threadId, (likeCounts.get(like.threadId) || 0) + 1);
  }
  return { replyCounts, likeCounts, threads: forum.threads, likes: forum.likes, replies: forum.replies };
}

function excerptOf(content, max = 100) {
  const flat = String(content || '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : flat;
}

function isFollowing(followerId, followeeId) {
  if (!followerId || !followeeId) return false;
  return readStore().follows.some(
    (follow) => follow.followerId === followerId && follow.followeeId === followeeId
  );
}

export function followState({ followerId, followeeId }) {
  const store = readStore();
  const following = store.follows.some(
    (follow) => follow.followerId === followerId && follow.followeeId === followeeId
  );
  return {
    following,
    followerCount: store.follows.filter((follow) => follow.followeeId === followeeId).length,
    followingCount: store.follows.filter((follow) => follow.followerId === followerId).length,
  };
}

export async function toggleFollow({ followerId, followeeId } = {}) {
  const me = assertId(followerId, '当前用户 id');
  // 频控在读盘前：被限的请求不该先做一次全量读，否则刷得越猛 IO 越大。
  followLimiter.assertAllowed(me);
  const target = assertId(followeeId, '目标用户 id');
  if (me === target) throw new HttpError(400, '不能关注自己');

  const users = usersOf();
  const user = findUser(users, target);
  if (!user) throw new HttpError(404, '用户不存在');
  if (user.status === 'BANNED') throw new HttpError(403, '该账号已被封禁');

  const result = await mutateStore((store) => {
    const index = store.follows.findIndex(
      (follow) => follow.followerId === me && follow.followeeId === target
    );
    if (index >= 0) {
      store.follows.splice(index, 1);
      return { following: false };
    }
    // 上限在写锁内判：并发关注也数得准，不会两个请求同时看到「499 人」都放过去。
    const following = store.follows.filter((follow) => follow.followerId === me).length;
    if (following >= MAX_FOLLOWING) {
      throw new HttpError(409, `最多关注 ${MAX_FOLLOWING} 人，请先取消一些关注`);
    }
    store.follows.push({ followerId: me, followeeId: target, createdAt: nowIso() });
    return { following: true };
  });

  const counts = followState({ followerId: me, followeeId: target });
  return { following: result.following, followerCount: counts.followerCount, followingCount: counts.followingCount };
}

export function listFollows({ userId, kind = 'followers', limit = 20, offset = 0 } = {}) {
  const id = assertId(userId, '用户 id');
  const direction = kind === 'following' ? 'following' : 'followers';
  const parsedLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), MAX_LIST);
  const parsedOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);

  const store = readStore();
  const rows =
    direction === 'following'
      ? store.follows.filter((follow) => follow.followerId === id)
      : store.follows.filter((follow) => follow.followeeId === id);

  const users = usersOf();
  const items = rows
    .slice()
    .sort((a, b) => {
      const diff = String(b.createdAt).localeCompare(String(a.createdAt));
      return diff !== 0 ? diff : String(a.followerId).localeCompare(String(b.followerId));
    })
    .slice(parsedOffset, parsedOffset + parsedLimit)
    .map((follow) => {
      const peerId = direction === 'following' ? follow.followeeId : follow.followerId;
      return {
        id: peerId,
        name: nameOf(users, peerId),
        at: follow.createdAt,
      };
    });

  return {
    kind: direction,
    total: rows.length,
    offset: parsedOffset,
    limit: parsedLimit,
    hasMore: parsedOffset + items.length < rows.length,
    items,
  };
}

export function getProfile({ userId, viewerId = null } = {}) {
  const id = assertId(userId, '用户 id');
  const users = usersOf();
  const user = findUser(users, id);
  if (!user) throw new HttpError(404, '用户不存在');

  const index = threadIndex();
  const mine = index.threads.filter(
    (thread) => thread.authorId === id && thread.status === THREAD_STATUS.PUBLISHED
  );
  const myThreadIds = new Set(mine.map((thread) => thread.id));
  const likesReceived = index.likes.filter((like) => myThreadIds.has(like.threadId)).length;
  const replyCount = index.replies.filter(
    (reply) => reply.authorId === id && reply.status === THREAD_STATUS.PUBLISHED
  ).length;

  const counts = followState({ followerId: viewerId || '', followeeId: id });
  const reputation = reputationOf(id);
  // 装扮是公开信息（别人打开你的主页也要看到同一张封面），但只有本人能改。
  const appearance = publicAppearanceOf(id);

  // 不下发 role：公开资料页对匿名访客也开放，管理员账号的 role 等于
  // 把「谁是站内权限最高的人」标出来。本人的角色仍可从 /api/auth/me 拿到。
  return {
    id: user.id,
    name: nameOf(users, id),
    joinedAt: user.createdAt || null,
    status: user.status === 'BANNED' ? 'BANNED' : 'ACTIVE',
    // 实名只公开「是否通过」这一位：身份证与姓名都在服务端留着，公页放出去就是泄露。
    realnameVerified: Boolean(user.realname && user.realname.status === 'APPROVED'),
    // 个性签名与主页装扮：前端据此渲染封面、强调色与头像。
    bio: appearance.bio,
    appearance,
    creditTier: creditTier(id),
    reputation,
    stats: {
      threadCount: mine.length,
      replyCount,
      likeReceived: likesReceived,
      followerCount: counts.followerCount,
      followingCount: readStore().follows.filter((follow) => follow.followerId === id).length,
    },
    following: viewerId ? counts.following : false,
    isSelf: Boolean(viewerId && viewerId === id),
    recentThreads: mine
      .slice()
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, RECENT_THREADS)
      .map((thread) => ({
        id: thread.id,
        title: thread.title,
        excerpt: excerptOf(thread.content),
        createdAt: thread.createdAt,
        replyCount: index.replyCounts.get(thread.id) || 0,
        likeCount: index.likeCounts.get(thread.id) || 0,
      })),
  };
}

export function getFeed({ viewerId, page = 1, pageSize = FEED_PAGE_SIZE } = {}) {
  const id = assertId(viewerId, '当前用户 id');
  const parsedSize = Math.min(Math.max(Number.parseInt(pageSize, 10) || FEED_PAGE_SIZE, 1), MAX_FEED_PAGE_SIZE);
  const parsedPage = Math.max(Number.parseInt(page, 10) || 1, 1);

  const store = readStore();
  const followeeIds = new Set(
    store.follows.filter((follow) => follow.followerId === id).map((follow) => follow.followeeId)
  );
  const index = threadIndex();
  const users = usersOf();
  const published = index.threads.filter((thread) => thread.status === THREAD_STATUS.PUBLISHED);

  const fallback = followeeIds.size === 0;
  const visible = fallback
    ? published.slice().sort((a, b) => {
        const likeDiff = (index.likeCounts.get(b.id) || 0) - (index.likeCounts.get(a.id) || 0);
        return likeDiff !== 0 ? likeDiff : String(b.createdAt).localeCompare(String(a.createdAt));
      })
    : published
        .filter((thread) => followeeIds.has(thread.authorId) || thread.authorId === id)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  const total = visible.length;
  const totalPages = Math.max(1, Math.ceil(total / parsedSize));
  const current = Math.min(parsedPage, totalPages);
  const start = (current - 1) * parsedSize;

  return {
    fallback,
    followingCount: followeeIds.size,
    page: current,
    pageSize: parsedSize,
    total,
    totalPages,
    items: visible.slice(start, start + parsedSize).map((thread) => ({
      id: thread.id,
      title: thread.title,
      excerpt: excerptOf(thread.content),
      boardSlug: thread.boardSlug,
      authorId: thread.authorId,
      authorName: nameOf(users, thread.authorId),
      createdAt: thread.createdAt,
      replyCount: index.replyCounts.get(thread.id) || 0,
      likeCount: index.likeCounts.get(thread.id) || 0,
    })),
  };
}
