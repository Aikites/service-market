// src/favorites/service.mjs —— 收藏业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则：
//   - kind 只支持 ORDER（订单）与 THREAD（帖子）；
//   - 同一用户对同一目标只有一条，重复收藏按幂等处理（不报错，也不会写第二条）；
//   - 每人最多 MAX_PER_USER 条，超了返回 409，让用户先清理 —— 不做静默淘汰，
//     否则「收藏了什么」会无声变化，比报错更让人困惑；
//   - 目标被删/被隐藏时，列表里仍然保留这条收藏并标记 missing，
//     用户能看到「它没了」并自己移除，而不是某天发现收藏莫名少了一条。
//
// 列表只回轻量摘要（标题/状态/链接），不复用订单与帖子的完整出参：
// 收藏页不需要凭证、正文、评价等细节，少一层依赖也少一处隐私泄露面。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuth } from '../auth/store.mjs';
import { readStore as readForum } from '../forum/store.mjs';
import { readStore as readOrders } from '../orders/store.mjs';
import { mutateStore, newId, readStore } from './store.mjs';

export const FAVORITE_KINDS = ['ORDER', 'THREAD'];
export const MAX_PER_USER = 200;

const ORDER_STATUS_TEXT = {
  OPEN: '待接单',
  CLAIMED: '已接单',
  IN_PROGRESS: '进行中',
  COMPLETED: '已完成',
  CANCELLED: '已取消',
  BUYER_BREACH: '发单方违约',
  PROVIDER_BREACH: '接单人违约',
  DELETED: '已删除',
};

function nowIso() {
  return new Date().toISOString();
}

function assertId(value, label) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, `${label}不合法`);
  return id;
}

function assertKind(value) {
  const kind = String(value || '').trim().toUpperCase();
  if (!FAVORITE_KINDS.includes(kind)) throw new HttpError(400, '收藏类型不合法');
  return kind;
}

function displayName(users, id) {
  const user = id ? users.get(id) : null;
  return user && user.name ? user.name : '用户';
}

export function publicFavorite(item) {
  return {
    id: item.id,
    kind: item.kind,
    targetId: item.targetId,
    createdAt: item.createdAt,
  };
}

// 把收藏和订单/帖子拼成可展示的摘要。
function summarize(items) {
  const orders = new Map(readOrders().orders.map((order) => [order.id, order]));
  const forum = readForum();
  const threads = new Map(forum.threads.map((thread) => [thread.id, thread]));
  const boards = new Map((forum.boards || []).map((board) => [board.slug, board.name]));
  const users = new Map(readAuth().users.map((user) => [user.id, user]));

  return items.map((item) => {
    const base = publicFavorite(item);
    if (item.kind === 'ORDER') {
      const order = orders.get(item.targetId);
      const gone = !order || order.status === 'DELETED';
      return {
        ...base,
        title: gone ? '订单已删除' : order.title,
        subtitle: gone
          ? '这条收藏对应的订单已经不在了，可以移除'
          : `¥${(Number(order.priceCents || 0) / 100).toFixed(2)} · ${ORDER_STATUS_TEXT[order.status] || order.status} · ${order.location || ''}`,
        url: `/orders/${encodeURIComponent(item.targetId)}`,
        status: gone ? 'DELETED' : order.status,
        missing: gone,
      };
    }
    const thread = threads.get(item.targetId);
    const gone = !thread || thread.status === 'DELETED';
    return {
      ...base,
      title: gone ? '帖子已删除' : thread.title,
      subtitle: gone
        ? '这条收藏对应的帖子已经不在了，可以移除'
        : `${boards.get(thread.boardSlug) || '论坛'} · ${displayName(users, thread.authorId)}`,
      url: `/forum/thread/${encodeURIComponent(item.targetId)}`,
      status: gone ? 'DELETED' : 'PUBLISHED',
      missing: gone,
    };
  });
}

export function listFavorites({ userId, kind = null } = {}) {
  const owner = assertId(userId, '用户');
  const wanted = kind ? assertKind(kind) : null;
  const mine = readStore()
    .items.filter((item) => item.userId === owner && (!wanted || item.kind === wanted))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { items: summarize(mine), total: mine.length };
}

// 页面只需要「哪些 id 已收藏」时用这个，省掉摘要拼装。
export function favoriteIds({ userId, kind = null } = {}) {
  const owner = assertId(userId, '用户');
  const wanted = kind ? assertKind(kind) : null;
  return readStore()
    .items.filter((item) => item.userId === owner && (!wanted || item.kind === wanted))
    .map((item) => item.targetId);
}

function assertTargetExists(kind, targetId) {
  if (kind === 'ORDER') {
    const order = readOrders().orders.find((item) => item.id === targetId);
    if (!order || order.status === 'DELETED') throw new HttpError(404, '订单不存在或已删除');
    return;
  }
  const thread = readForum().threads.find((item) => item.id === targetId);
  if (!thread || thread.status === 'DELETED') throw new HttpError(404, '帖子不存在或已删除');
}

export async function addFavorite({ userId, kind, targetId } = {}) {
  const owner = assertId(userId, '用户');
  const cleanKind = assertKind(kind);
  const target = assertId(targetId, '收藏对象');
  assertTargetExists(cleanKind, target);

  const result = await mutateStore((store) => {
    const existing = store.items.find(
      (item) => item.userId === owner && item.kind === cleanKind && item.targetId === target
    );
    if (existing) return { created: false, item: existing, total: countOf(store, owner) };
    if (countOf(store, owner) >= MAX_PER_USER) {
      throw new HttpError(409, `收藏最多 ${MAX_PER_USER} 条，请先移除一些再收藏`);
    }
    const created = {
      id: newId('fav'),
      userId: owner,
      kind: cleanKind,
      targetId: target,
      createdAt: nowIso(),
    };
    store.items.push(created);
    return { created: true, item: created, total: countOf(store, owner) };
  });

  return { ...result, favorite: publicFavorite(result.item) };
}

export async function removeFavorite({ userId, kind, targetId } = {}) {
  const owner = assertId(userId, '用户');
  const cleanKind = assertKind(kind);
  const target = assertId(targetId, '收藏对象');
  const result = await mutateStore((store) => {
    const before = store.items.length;
    store.items = store.items.filter(
      (item) => !(item.userId === owner && item.kind === cleanKind && item.targetId === target)
    );
    return { removed: before !== store.items.length, total: countOf(store, owner) };
  });
  return result;
}

function countOf(store, userId) {
  return store.items.filter((item) => item.userId === userId).length;
}
