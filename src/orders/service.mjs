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
import { createThread, deleteThread } from '../forum/service.mjs';
import { CATEGORIES, categoryHint, categoryLabel, inferCategory } from './categories.mjs';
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

// 「可否修改」的唯一判定口径，服务端与页面共用这一个结果。
// 发单方只有在自己发布的、还没被任何人接走的 OPEN 订单上才有编辑权；
// 一旦被接单（providerId 落库或状态离开 OPEN），发单方就不能再单方面
// 改标题/描述/地点/预算/期望时间——否则等于给接单人换了个活儿。
function editLockReason(order) {
  if (order.status === 'DELETED') return '订单已删除，不能再修改';
  if (order.status === 'CANCELLED') return '订单已取消，不能再修改';
  if (order.status === 'COMPLETED') return '订单已完成，不能再修改';
  if (order.providerId || order.status === 'CLAIMED' || order.status === 'IN_PROGRESS') {
    return '已被接单，不能再修改';
  }
  return null;
}

// 写接口专用的守卫：越权 403、状态不符 409，提示里带上接单人昵称。
function assertOrderEditable(order, users, userId) {
  if (order.status === 'DELETED') throw new HttpError(404, '订单不存在');
  if (order.buyerId !== userId) throw new HttpError(403, '只能修改自己发布的订单');

  const lock = editLockReason(order);
  if (!lock) return;

  if (order.providerId) {
    const claimer = displayName(users, order.providerId);
    const who = claimer && claimer !== '用户' ? `「${claimer}」` : '其他用户';
    throw new HttpError(409, `订单已被${who}接单，不能再修改`);
  }
  throw new HttpError(409, lock);
}

function publicOrder(order, users) {
  const lockReason = editLockReason(order);
  // 老订单没有 category 字段，按标题+描述推断，保证列表里每条都能落进某个分类。
  const category = order.category || inferCategory(order.title, order.description, order.location);
  return {
    id: order.id,
    // 前端不要自己再推状态，直接看这两个字段。
    editable: lockReason === null,
    lockReason,
    category,
    categoryLabel: categoryLabel(category),
    categoryHint: categoryHint(category),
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
    updatedAt: order.updatedAt || null,
    deletedAt: order.deletedAt || null,
  };
}

function findOrder(store, orderId) {
  const order = store.orders.find((item) => item.id === orderId);
  if (!order) throw new HttpError(404, '订单不存在');
  return order;
}

const SORT_IDS = ['latest', 'price_desc', 'price_asc', 'soon'];
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;

export function isSortId(value) {
  return SORT_IDS.includes(value);
}

// 关键词搜索：标题、描述、地点、发单方昵称、分类名都能命中，
// 这样一个「打印机」既能搜到标题里写了打印机的单，也能搜到分类是「打印文印」的单。
function matchQuery(order, buyerName, needle) {
  if (!needle) return true;
  const haystack = [
    order.title,
    order.description,
    order.location,
    buyerName || '',
    categoryLabel(order.category || inferCategory(order.title, order.description, order.location)),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function timeValue(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortOrders(orders, sort) {
  const list = orders.slice();
  if (sort === 'price_asc') {
    list.sort((a, b) => a.priceCents - b.priceCents || timeValue(b.createdAt) - timeValue(a.createdAt));
    return list;
  }
  if (sort === 'price_desc') {
    list.sort((a, b) => b.priceCents - a.priceCents || timeValue(b.createdAt) - timeValue(a.createdAt));
    return list;
  }
  if (sort === 'soon') {
    // 期望时间最早的排前面；「时间灵活」（没有期望时间）一律沉底，否则会挤满第一屏。
    list.sort((a, b) => {
      const left = a.scheduledAt ? timeValue(a.scheduledAt) : Number.POSITIVE_INFINITY;
      const right = b.scheduledAt ? timeValue(b.scheduledAt) : Number.POSITIVE_INFINITY;
      if (left !== right) return left - right;
      return timeValue(b.createdAt) - timeValue(a.createdAt);
    });
    return list;
  }
  list.sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt));
  return list;
}

function scopeOrders({ status = 'OPEN', buyerId = null, providerId = null }) {
  // 'ALL' 供管理后台取全量（含已删除）；其余按状态过滤。
  const wanted = status === 'ALL' ? null : status || 'OPEN';
  return readStore()
    .orders.filter((order) => (wanted ? order.status === wanted : true))
    .filter((order) => (buyerId ? order.buyerId === buyerId : true))
    .filter((order) => (providerId ? order.providerId === providerId : true));
}

export async function listOrders({ status = 'OPEN', buyerId = null, providerId = null } = {}) {
  const users = userDirectory();
  return sortOrders(scopeOrders({ status, buyerId, providerId }), 'latest').map((order) =>
    publicOrder(order, users)
  );
}

// 分页 + 分类 + 关键词搜索。返回 total/hasMore 供前端做「加载更多」。
// facets 是分类计数，按「已应用关键词、未应用分类」的集合统计——
// 这是筛选器的标准行为：点某个分类之前就能看到每个分类有多少单。
export async function searchOrders({
  status = 'OPEN',
  buyerId = null,
  providerId = null,
  category = null,
  q = '',
  sort = 'latest',
  limit = DEFAULT_LIMIT,
  offset = 0,
} = {}) {
  const users = userDirectory();
  const needle = String(q || '').trim().slice(0, 60).toLowerCase();

  const scoped = scopeOrders({ status, buyerId, providerId });
  const searched = scoped.filter((order) => matchQuery(order, displayName(users, order.buyerId), needle));

  const facetMap = new Map(CATEGORIES.map((item) => [item.id, 0]));
  for (const order of searched) {
    const id = order.category || inferCategory(order.title, order.description, order.location);
    facetMap.set(id, (facetMap.get(id) || 0) + 1);
  }

  const matched = category ? searched.filter((order) => (order.category || inferCategory(order.title, order.description, order.location)) === category) : searched;

  const sorted = sortOrders(matched, sort);
  const safeLimit = Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const page = sorted.slice(safeOffset, safeOffset + safeLimit);

  return {
    orders: page.map((order) => publicOrder(order, users)),
    total: sorted.length,
    limit: safeLimit,
    offset: safeOffset,
    hasMore: safeOffset + page.length < sorted.length,
    facets: CATEGORIES.map((item) => ({
      id: item.id,
      label: item.label,
      count: facetMap.get(item.id) || 0,
    })),
  };
}

// 「我的订单」：按身份只取自己相关的单，已删除的一律不返回。
// role = 'buyer'（我发布的）/ 'provider'（我接的）。
export async function listMyOrders({ userId, role = 'buyer' } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  const users = userDirectory();
  return readStore()
    .orders.filter((order) => order.status !== 'DELETED')
    .filter((order) => (role === 'provider' ? order.providerId === userId : order.buyerId === userId))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((order) => publicOrder(order, users));
}

export async function getOrder({ orderId }) {
  const id = assertOrderId(orderId);
  const order = findOrder(readStore(), id);
  if (order.status === 'DELETED') throw new HttpError(404, '订单不存在');
  return publicOrder(order, userDirectory());
}

export async function createOrder({ buyerId, body }) {
  if (typeof buyerId !== 'string' || !buyerId) throw new HttpError(401, '未登录');
  const data = validateCreateOrder(body);
  // 没选分类就按标题/描述推断，保证每条订单都能被分类筛选到。
  const category = data.category || inferCategory(data.title, data.description, data.location);
  const id = newOrderId();
  const now = nowIso();

  // 先建讨论帖：refId 用订单 id，T-003 的 createThread 会校验标题/正文。
  const discussionTitle = `订单讨论：${Array.from(data.title).slice(0, 60).join('')}`;
  const thread = await createThread({
    boardSlug: 'demand',
    title: discussionTitle,
    content: `${data.description}\n分类：${categoryLabel(category)}\n地点：${data.location}\n预算：¥${(data.priceCents / 100).toFixed(2)}`,
    authorId: buyerId,
    refType: 'ORDER',
    refId: id,
  });

  const order = {
    id,
    buyerId,
    providerId: null,
    category,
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
    order.updatedAt = order.cancelledAt;
    return order;
  });

  return publicOrder(updated, userDirectory());
}

// 编辑订单：只有发单方本人、且订单还没被接走（OPEN 且无 providerId）时才能改。
// 被接单后一律 409，连价格改 1 分都不行。
export async function updateOrder({ orderId, userId, body }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  const source = body && typeof body === 'object' ? body : {};

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    assertOrderEditable(order, userDirectory(), userId);

    const data = validateCreateOrder({
      title: source.title === undefined ? order.title : source.title,
      description: source.description === undefined ? order.description : source.description,
      location: source.location === undefined ? order.location : source.location,
      // 编辑时没传分类就保留原分类；老订单没有分类字段时传空，下面由推断兜底。
      category: source.category === undefined ? order.category || '' : source.category,
      priceCents: source.priceCents === undefined ? order.priceCents : source.priceCents,
      // 只有显式传了期望时间才重新校验，避免旧单的时间过期后连标题都改不了。
      scheduledAt: source.scheduledAt === undefined ? '' : source.scheduledAt,
    });

    order.title = data.title;
    order.description = data.description;
    order.location = data.location;
    // category 为空（用户清空了选择）时不落库，交给 publicOrder 按文本推断。
    if (data.category) order.category = data.category;
    order.priceCents = data.priceCents;
    if (source.scheduledAt !== undefined) order.scheduledAt = data.scheduledAt;
    order.updatedAt = nowIso();
    return order;
  });

  return publicOrder(updated, userDirectory());
}

// 删除订单：只有发单方本人，且只能删 OPEN / 已取消的单。
// 进行中或待服务的单必须先取消，避免单方面把对方正在做的事删掉。
export async function deleteOrder({ orderId, userId }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.status === 'DELETED') throw new HttpError(404, '订单不存在');
    if (order.buyerId !== userId) throw new HttpError(403, '只能删除自己发布的订单');
    if (order.status !== 'OPEN' && order.status !== 'CANCELLED') {
      throw new HttpError(409, '该订单当前不能删除，请先取消');
    }

    const now = nowIso();
    order.status = 'DELETED';
    order.deletedAt = now;
    order.updatedAt = now;
    return order;
  });

  // 顺带把订单讨论帖一起软删除（作者就是发单方），避免订单删了帖子还挂着内容。
  if (updated.threadId) {
    try {
      await deleteThread({ threadId: updated.threadId, userId });
    } catch {
      /* 帖子已被删或不存在时不影响订单删除结果 */
    }
  }

  return { orderId: updated.id, deleted: true };
}
