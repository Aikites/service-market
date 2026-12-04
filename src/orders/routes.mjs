// src/orders/routes.mjs —— 打车式抢单 HTTP 接口。
//
// 路由（tasks/T-004.md §5）：
//   GET    /api/orders?status=OPEN          公开：待接单列表
//           &category=ERRAND&q=快递&sort=latest&limit=20&offset=0
//   GET    /api/orders/categories           公开：分类字典（前端下拉/筛选条用）
//   GET    /api/orders?scope=mine|taken     登录：我发布的 / 我接的单
//   POST   /api/orders
//   GET    /api/orders/:id
//   PATCH  /api/orders/:id                  仅发单方、仅 OPEN
//   DELETE /api/orders/:id                  仅发单方、仅 OPEN/已取消
//   POST   /api/orders/:id/claim | /start | /complete | /cancel
//
// 写接口从服务端会话取 user，不信任 body 里的 userId/providerId/status。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { currentUser, requireUser } from '../auth/middleware.mjs';
import { reviewStateFor } from '../reviews/service.mjs';
import { CATEGORIES } from './categories.mjs';
import {
  cancelOrder,
  claimOrder,
  completeOrder,
  createOrder,
  DEFAULT_LIMIT,
  deleteOrder,
  getOrder,
  isSortId,
  listMyOrders,
  MAX_LIMIT,
  searchOrders,
  startOrder,
  updateOrder,
} from './service.mjs';
import { normalizeCategory } from './validation.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/orders$/, handle: handleList },
  { method: 'POST', pattern: /^\/api\/orders$/, handle: handleCreate },
  // 必须排在 /api/orders/:id 前面，否则 "categories" 会被当成订单 id。
  { method: 'GET', pattern: /^\/api\/orders\/categories$/, handle: handleCategories },
  { method: 'GET', pattern: new RegExp(`^/api/orders/${ID}$`), handle: handleGet },
  { method: 'PATCH', pattern: new RegExp(`^/api/orders/${ID}$`), handle: handleUpdate },
  { method: 'DELETE', pattern: new RegExp(`^/api/orders/${ID}$`), handle: handleDelete },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/claim$`), handle: handleClaim },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/start$`), handle: handleStart },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/complete$`), handle: handleComplete },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/cancel$`), handle: handleCancel },
];

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

async function handleList(req, res, ctx) {
  // scope=mine/taken 必须登录：只返回与当前账号相关的单，别人的单一律不出现。
  const scope = String(ctx.searchParams.get('scope') || '').toLowerCase();
  if (scope) {
    if (scope !== 'mine' && scope !== 'taken') throw new HttpError(400, 'scope 只能是 mine 或 taken');
    const { user } = await requireUser(req);
    const orders = await listMyOrders({ userId: user.id, role: scope === 'taken' ? 'provider' : 'buyer' });
    return sendJson(res, 200, { ok: true, scope, orders });
  }

  const status = String(ctx.searchParams.get('status') || 'OPEN').toUpperCase();
  if (!['OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(status)) {
    throw new HttpError(400, 'status 不合法');
  }

  // category=ALL 或空 = 不筛分类；传了非法分类由 normalizeCategory 抛 400。
  const rawCategory = String(ctx.searchParams.get('category') || '').toUpperCase();
  const category = rawCategory && rawCategory !== 'ALL' ? normalizeCategory(rawCategory) : null;

  const rawSort = String(ctx.searchParams.get('sort') || 'latest').toLowerCase();
  if (!isSortId(rawSort)) throw new HttpError(400, 'sort 只能是 latest / price_desc / price_asc / soon');

  const q = String(ctx.searchParams.get('q') || '').trim().slice(0, 60);
  const limit = clampInt(ctx.searchParams.get('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = clampInt(ctx.searchParams.get('offset'), 0, 0, 100000);

  const result = await searchOrders({ status, category, q, sort: rawSort, limit, offset });
  return sendJson(res, 200, {
    ok: true,
    ...result,
    query: { status, category: category || 'ALL', q, sort: rawSort },
  });
}

function handleCategories(req, res) {
  return sendJson(res, 200, {
    ok: true,
    categories: CATEGORIES.map((item) => ({ id: item.id, label: item.label, hint: item.hint })),
  });
}

async function handleCreate(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const order = await createOrder({ buyerId: user.id, body });
  return sendJson(res, 201, { ok: true, order }, { location: `/orders/${order.id}` });
}

async function handleGet(req, res, ctx) {
  const order = await getOrder({ orderId: ctx.match[1] });
  // 评价状态依赖「当前登录人是谁」，未登录也能看订单，只是 role/canReview 都是 false。
  const user = await currentUser(req);
  const reviewState = reviewStateFor(order, user ? user.id : null);
  return sendJson(res, 200, { ok: true, order, reviewState });
}

async function handleUpdate(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const order = await updateOrder({ orderId: ctx.match[1], userId: user.id, body });
  return sendJson(res, 200, { ok: true, order });
}

async function handleDelete(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const result = await deleteOrder({ orderId: ctx.match[1], userId: user.id });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleClaim(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const order = await claimOrder({ orderId: ctx.match[1], userId: user.id });
  return sendJson(res, 200, { ok: true, order });
}

async function handleStart(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const order = await startOrder({ orderId: ctx.match[1], userId: user.id });
  return sendJson(res, 200, { ok: true, order });
}

async function handleComplete(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const order = await completeOrder({ orderId: ctx.match[1], userId: user.id });
  return sendJson(res, 200, { ok: true, order });
}

async function handleCancel(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  let reason = null;
  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  if (contentType.startsWith('application/json')) {
    const body = await readJsonBody(req);
    reason = body.reason;
  }
  const order = await cancelOrder({ orderId: ctx.match[1], userId: user.id, reason });
  return sendJson(res, 200, { ok: true, order });
}

// 返回 true 表示请求已被订单路由接管。
export async function handleOrderRoute(req, res, pathname, searchParams = new URLSearchParams()) {
  const candidates = ROUTES.filter((route) => route.pattern.test(pathname));
  if (candidates.length === 0) return false;

  const method = String(req.method || 'GET').toUpperCase();
  const route = candidates.find((item) => item.method === method);
  if (!route) {
    sendJson(
      res,
      405,
      { ok: false, error: '方法不允许' },
      { allow: candidates.map((item) => item.method).join(', ') }
    );
    return true;
  }

  try {
    await route.handle(req, res, { match: route.pattern.exec(pathname), searchParams });
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status, { ok: false, error: error.message });
    } else if (!res.headersSent) {
      console.error('[orders] 订单接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
