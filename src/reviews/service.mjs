// src/reviews/service.mjs —— 评价与信用业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则：
//   - 只有 COMPLETED 的订单能评价，未完成/已取消一律拒绝；
//   - 只有该订单的发单方与接单方能评价，且各自最多一条（orderId + fromId 唯一）；
//   - 评分是 1–5 的整数；评论可空，最多 200 字；
//   - 信用分 = 该用户收到的「计入信用」的评价平均分（保留 1 位小数），条数一并返回；
//   - §2.1 同一对用户 7 天内互相评价最多 1 组计入信用分：
//       同组（同一订单、或首组 7 天内）内的评价 counted=false —— 照常展示、可作纠纷参考，但不计分；
//   - 被后台判定刷单（voidedAt）的评价一律不计分；
//   - 没有评价的新用户返回 count=0，前端显示「暂无评价」而不是 0 分；
//   - §5 拉黑：拉黑之后新建的订单，被拉黑方不能评价（拉黑前的订单照常）。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { assertClean } from '../moderation/sensitive.mjs';
import { notify, NOTIFY_TYPE } from '../notify/service.mjs';
import { readStore as readOrderStore } from '../orders/store.mjs';
import { flagSameIpPair, reviewBlockedBy } from '../risk/service.mjs';
import { REVIEW_GROUP_MS } from '../risk/rules.mjs';
import { mutateStore, newId, readStore } from './store.mjs';

export const REVIEW_MAX_CHARS = 200;
export const RATING_MIN = 1;
export const RATING_MAX = 5;

// 信用等级阈值，页面与接口共用；改这里就是唯一口径。
const LEVELS = [
  { min: 4.5, level: 'EXCELLENT', label: '优秀' },
  { min: 4.0, level: 'GOOD', label: '良好' },
  { min: 3.0, level: 'FAIR', label: '一般' },
  { min: 0, level: 'POOR', label: '待改进' },
];

function nowIso() {
  return new Date().toISOString();
}

function charLength(value) {
  return Array.from(value).length;
}

function userDirectory() {
  const directory = new Map();
  try {
    const store = readAuthStore();
    for (const user of store.users || []) directory.set(user.id, user);
  } catch {
    /* 认证文件读失败时只影响昵称显示 */
  }
  return directory;
}

function displayName(users, userId) {
  const user = users.get(userId);
  return user && typeof user.name === 'string' && user.name ? user.name : '已注销用户';
}

function assertUserId(value, label = '用户 id') {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, `${label}不合法`);
  return id;
}

export function publicReview(review, users) {
  return {
    id: review.id,
    orderId: review.orderId,
    fromId: review.fromId,
    fromName: users ? displayName(users, review.fromId) : null,
    toId: review.toId,
    role: review.role,
    rating: review.rating,
    comment: review.comment,
    createdAt: review.createdAt,
    // counted=false 表示「同一对用户 7 天内重复评价」，展示但不计信用分。
    counted: review.counted !== false,
    voided: Boolean(review.voidedAt),
    voidedReason: review.voidedReason || null,
  };
}

// 计入信用的评价：排除重复组与被判刷单的。
function countable(reviews) {
  return reviews.filter((review) => review.counted !== false && !review.voidedAt);
}

function pairKeyOf(a, b) {
  return [a, b].sort().join('|');
}

// 把一组评价压成信用摘要：条数为 0 时 average 为 null，代表「还没有人评过」。
export function summarize(reviews) {
  const count = reviews.length;
  if (count === 0) {
    return { count: 0, average: null, level: 'NEW', label: '暂无评价' };
  }
  const total = reviews.reduce((sum, review) => sum + review.rating, 0);
  const average = Math.round((total / count) * 10) / 10;
  const hit = LEVELS.find((item) => average >= item.min) || LEVELS[LEVELS.length - 1];
  return { count, average, level: hit.level, label: hit.label };
}

export function reputationOf(userId) {
  const id = assertUserId(userId);
  const store = readStore();
  return { userId: id, ...summarize(countable(store.reviews.filter((review) => review.toId === id))) };
}

// 某个用户收到的评价（主页「评价」页签）。只列对外可见的：刷单被作废的不展示。
export function reviewsOfUser(userId, { limit = 20, offset = 0 } = {}) {
  const id = assertUserId(userId);
  const parsedLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 50);
  const parsedOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);

  const store = readStore();
  const received = store.reviews
    .filter((review) => review.toId === id && !review.voidedAt)
    .sort((a, b) => {
      const diff = String(b.createdAt).localeCompare(String(a.createdAt));
      return diff !== 0 ? diff : String(b.id).localeCompare(String(a.id));
    });

  const users = userDirectory();
  const page = received.slice(parsedOffset, parsedOffset + parsedLimit);
  return {
    total: received.length,
    offset: parsedOffset,
    limit: parsedLimit,
    hasMore: parsedOffset + page.length < received.length,
    summary: summarize(countable(received)),
    items: page.map((review) => publicReview(review, users)),
  };
}

// 列表页批量取信用：一次读盘算出多个人的结果，避免每个订单发一次请求。
export function reputationsOf(userIds = []) {
  const wanted = Array.from(new Set((Array.isArray(userIds) ? userIds : []).filter((id) => typeof id === 'string' && id))).slice(0, 200);
  const store = readStore();
  const byUser = new Map();
  for (const review of store.reviews) {
    if (!wanted.includes(review.toId)) continue;
    if (review.counted === false || review.voidedAt) continue;
    const list = byUser.get(review.toId) || [];
    list.push(review);
    byUser.set(review.toId, list);
  }
  const result = {};
  for (const id of wanted) result[id] = summarize(byUser.get(id) || []);
  return result;
}

export function reviewsOfOrder(orderId) {
  const users = userDirectory();
  return readStore()
    .reviews.filter((review) => review.orderId === orderId)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((review) => publicReview(review, users));
}

// 订单详情页需要的评价状态：能不能评、我评过没有、对方是谁。
// order 由调用方传进来（orders 模块已经读过一次盘，避免重复读）。
export function reviewStateFor(order, userId) {
  const users = userDirectory();
  const reviews = readStore().reviews.filter((review) => review.orderId === order.id);
  const buyerReview = reviews.find((review) => review.fromId === order.buyerId) || null;
  const providerReview = order.providerId
    ? reviews.find((review) => review.fromId === order.providerId) || null
    : null;

  const isBuyer = Boolean(userId) && userId === order.buyerId;
  const isProvider = Boolean(userId) && Boolean(order.providerId) && userId === order.providerId;
  const mine = userId ? reviews.find((review) => review.fromId === userId) || null : null;

  return {
    canReview: Boolean((isBuyer || isProvider) && order.status === 'COMPLETED' && order.providerId && !mine),
    role: isBuyer ? 'buyer' : isProvider ? 'provider' : null,
    targetId: isBuyer ? order.providerId || null : isProvider ? order.buyerId : null,
    targetName: isBuyer ? displayName(users, order.providerId) : isProvider ? displayName(users, order.buyerId) : null,
    myReview: mine ? publicReview(mine, users) : null,
    buyerReviewed: Boolean(buyerReview),
    providerReviewed: Boolean(providerReview),
    reviews: reviews
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((review) => publicReview(review, users)),
  };
}

export async function submitReview({ orderId, userId, rating, comment } = {}) {
  const id = assertUserId(orderId, '订单 id');
  const me = assertUserId(userId, '当前用户 id');

  const order = readOrderStore().orders.find((item) => item.id === id);
  if (!order || order.status === 'DELETED') throw new HttpError(404, '订单不存在');
  if (me !== order.buyerId && me !== order.providerId) {
    throw new HttpError(403, '只有这笔订单的双方可以评价');
  }
  if (order.status !== 'COMPLETED') throw new HttpError(409, '订单完成后才能评价');
  if (!order.providerId) throw new HttpError(409, '这笔订单还没有接单人，无法评价');

  const score = Number(rating);
  if (!Number.isInteger(score) || score < RATING_MIN || score > RATING_MAX) {
    throw new HttpError(400, `评分必须是 ${RATING_MIN}–${RATING_MAX} 的整数`);
  }

  const text = typeof comment === 'string' ? comment.trim() : '';
  if (charLength(text) > REVIEW_MAX_CHARS) {
    throw new HttpError(400, `评价内容不能超过 ${REVIEW_MAX_CHARS} 个字符`);
  }
  if (text) assertClean(text, '评价内容');

  const isBuyer = me === order.buyerId;
  const targetId = isBuyer ? order.providerId : order.buyerId;

  // §5 拉黑联动：被拉黑方不能评价拉黑方「拉黑之后新建的单」，拉黑前的老单照常。
  if (reviewBlockedBy({ order, reviewerId: me })) {
    throw new HttpError(403, '对方已将你拉黑，无法评价这笔订单');
  }

  const review = await mutateStore((store) => {
    if (store.reviews.some((item) => item.orderId === id && item.fromId === me)) {
      throw new HttpError(409, '你已经评价过这笔订单了');
    }

    // §2.1 同一对用户 7 天内最多 1 组计入信用分：
    //   同一订单的双方评价属于同组（都计分）；首组之后 7 天内的新评价 counted=false。
    const at = nowIso();
    const key = pairKeyOf(me, targetId);
    const priorCounted = store.reviews.filter(
      (item) =>
        item.counted !== false &&
        !item.voidedAt &&
        pairKeyOf(item.fromId, item.toId) === key
    );
    const sameOrder = priorCounted.find((item) => item.orderId === id);
    let counted = true;
    let groupAt = at;
    let groupOrderId = id;

    if (!sameOrder && priorCounted.length > 0) {
      const first = priorCounted.reduce((min, item) =>
        Date.parse(item.groupAt || item.createdAt) < Date.parse(min.groupAt || min.createdAt) ? item : min
      );
      groupAt = first.groupAt || first.createdAt;
      groupOrderId = first.orderId;
      counted = Date.now() - Date.parse(groupAt) >= REVIEW_GROUP_MS;
      if (counted) {
        groupAt = at;
        groupOrderId = id;
      }
    } else if (sameOrder) {
      groupAt = sameOrder.groupAt || sameOrder.createdAt;
      groupOrderId = sameOrder.orderId;
    }

    const created = {
      id: newId('rev'),
      orderId: id,
      fromId: me,
      toId: targetId,
      role: isBuyer ? 'buyer' : 'provider',
      rating: score,
      comment: text,
      createdAt: at,
      counted,
      groupAt,
      groupOrderId,
      voidedAt: null,
      voidedBy: null,
      voidedReason: null,
    };
    store.reviews.push(created);
    return created;
  });

  // §2.3 团伙识别：双方登录 IP 相同则标记待复核（不自动处罚）。
  try {
    const directory = userDirectory();
    const mine = directory.get(me);
    const peer = directory.get(targetId);
    const ip = mine && mine.lastIp;
    if (ip && peer && peer.lastIp && peer.lastIp === ip) {
      await flagSameIpPair({ reviewerId: me, targetId, orderId: id, ip });
    }
  } catch (error) {
    console.error('[reviews] 同 IP 标记失败:', error && error.message ? error.message : error);
  }

  const users = userDirectory();
  const reviewerName = (users.get(me) && users.get(me).name) || '对方';

  // B1-5：收到评价。mergeKey = orderId，同一单只提醒一次（双方各评一次也不会重复两条）。
  try {
    await notify({
      userId: targetId,
      type: NOTIFY_TYPE.REVIEW_RECEIVED,
      title: '收到新评价',
      body: `${reviewerName} 给了你 ${score} 星评价${text ? `：${text.slice(0, 60)}` : ''}`,
      link: `/orders/${id}`,
      mergeKey: id,
      meta: { orderId: id, rating: score },
    });
  } catch (error) {
    console.error('[reviews] 评价通知写入失败:', error && error.message ? error.message : error);
  }

  return {
    review: publicReview(review, users),
    counted: review.counted,
    toReputation: reputationOf(review.toId),
  };
}

// 后台判定刷单成立：作废该订单下的全部评价（不计分），记录作废人与理由。
export async function voidOrderReviews({ orderId, adminId = null, reason = '后台判定刷单' }) {
  const id = assertUserId(orderId, '订单 id');
  return mutateStore((store) => {
    const at = nowIso();
    let count = 0;
    for (const review of store.reviews) {
      if (review.orderId !== id || review.voidedAt) continue;
      review.voidedAt = at;
      review.voidedBy = adminId;
      review.voidedReason = reason;
      count += 1;
    }
    return { orderId: id, voided: count, at };
  });
}
