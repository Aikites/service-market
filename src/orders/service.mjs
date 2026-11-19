// src/orders/service.mjs —— 打车式抢单业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则（tasks/T-004.md §4/§5）：
//   - 发单方创建 OPEN 订单，价格固定，不做报价/评分；
//   - 服务商先到先得：条件检查 + JSON store 串行队列，保证只有一个 provider；
//   - 发单方不能接自己的单；未登录由 routes 层拦截；
//   - 状态机 OPEN -> CLAIMED -> IN_PROGRESS -> COMPLETED，OPEN/CLAIMED -> CANCELLED；
//   - 创建订单时调用 T-003 createThread 生成 demand 板块讨论帖。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { createThread } from '../forum/service.mjs';
import { assertTransition } from './status.mjs';
import { mutateStore, newOrderId, readStore } from './store.mjs';
import { assertOrderId, validateCreateOrder } from './validation.mjs';

function nowIso() {
  return new Date().toISOString();
}

function userDirectory() {
  const directory = new Map();
  try {
    const store = readAuthStore();
    for (const user of store.users || []) directory.set(user.id, user);
  } catch {
    /* 认证文件读失败时只影响昵称显示，不影响订单逻辑 */
  }
  return directory;
}

function displayName(users, userId) {
  if (!userId) return null;
  const user = users.get(userId);
  return user && typeof user.name === 'string' && user.name ? user.name : '用户';
}

function publicOrder(order, users) {
  return {
    id: order.id,
    buyerId: order.buyerId,
    buyerName: displayName(users, order.buyerId),
    providerId: order.providerId || null,
    providerName: displayName(users, order.providerId),
    title: order.title,
    description: order.description,
    location: order.location,
    priceCents: order.priceCents,
    scheduledAt: order.scheduledAt || null,
    status: order.status,
    threadId: order.threadId || null,
    createdAt: order.createdAt,
    claimedAt: order.claimedAt || null,
    startedAt: order.startedAt || null,
    completedAt: order.completedAt || null,
    cancelledAt: order.cancelledAt || null,
    cancelReason: order.cancelReason || null,
  };
}

function findOrder(store, orderId) {
  const order = store.orders.find((item) => item.id === orderId);
  if (!order) throw new HttpError(404, '订单不存在');
  return order;
}

export async function listOrders({ status = 'OPEN' } = {}) {
  const wanted = status || 'OPEN';
  const users = userDirectory();
  return readStore()
    .orders.filter((order) => !wanted || order.status === wanted)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((order) => publicOrder(order, users));
}

export async function getOrder({ orderId }) {
  const id = assertOrderId(orderId);
  const order = findOrder(readStore(), id);
  return publicOrder(order, userDirectory());
}

export async function createOrder({ buyerId, body }) {
  if (typeof buyerId !== 'string' || !buyerId) throw new HttpError(401, '未登录');
  const data = validateCreateOrder(body);
  const id = newOrderId();
  const now = nowIso();

  // 先建讨论帖：refId 用订单 id，T-003 的 createThread 会校验标题/正文。
  const discussionTitle = `订单讨论：${Array.from(data.title).slice(0, 60).join('')}`;
  const thread = await createThread({
    boardSlug: 'demand',
    title: discussionTitle,
    content: `${data.description}\n地点：${data.location}\n预算：¥${(data.priceCents / 100).toFixed(2)}`,
    authorId: buyerId,
    refType: 'ORDER',
    refId: id,
  });

  const order = {
    id,
    buyerId,
    providerId: null,
    title: data.title,
    description: data.description,
    location: data.location,
    priceCents: data.priceCents,
    scheduledAt: data.scheduledAt,
    status: 'OPEN',
    threadId: thread.id,
    createdAt: now,
    claimedAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    cancelReason: null,
  };

  return mutateStore((store) => {
    store.orders.push(order);
    return publicOrder(order, userDirectory());
  });
}

export async function claimOrder({ orderId, userId }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.buyerId === userId) throw new HttpError(403, '不能接自己的单');
    if (order.status !== 'OPEN' || order.providerId) {
      throw new HttpError(409, '订单已被别人接走');
    }
    order.providerId = userId;
    order.status = 'CLAIMED';
    order.claimedAt = nowIso();
    return order;
  });

  return publicOrder(updated, userDirectory());
}

async function transition({ orderId, userId, from, to, actor, action }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.status !== from) throw new HttpError(409, `订单当前状态不能${action}`);
    if (actor === 'provider' && order.providerId !== userId) {
      throw new HttpError(403, '只有接单服务商可以操作');
    }
    if (actor === 'buyer' && order.buyerId !== userId) {
      throw new HttpError(403, '只有发单方可以操作');
    }
    assertTransition(order.status, to);
    order.status = to;
    if (to === 'IN_PROGRESS') order.startedAt = nowIso();
    if (to === 'COMPLETED') order.completedAt = nowIso();
    if (to === 'CANCELLED') order.cancelledAt = nowIso();
    return order;
  });

  return publicOrder(updated, userDirectory());
}

export function startOrder({ orderId, userId }) {
  return transition({
    orderId,
    userId,
    from: 'CLAIMED',
    to: 'IN_PROGRESS',
    actor: 'provider',
    action: '开始服务',
  });
}

export function completeOrder({ orderId, userId }) {
  return transition({
    orderId,
    userId,
    from: 'IN_PROGRESS',
    to: 'COMPLETED',
    actor: 'buyer',
    action: '确认完成',
  });
}

export async function cancelOrder({ orderId, userId, reason }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.buyerId !== userId) throw new HttpError(403, '只有发单方可以取消');
    if (order.status !== 'OPEN' && order.status !== 'CLAIMED') {
      throw new HttpError(409, '订单当前状态不能取消');
    }
    assertTransition(order.status, 'CANCELLED');
    order.status = 'CANCELLED';
    order.cancelledAt = nowIso();
    order.cancelReason = typeof reason === 'string' ? reason.trim().slice(0, 200) || null : null;
    return order;
  });

  return publicOrder(updated, userDirectory());
}
