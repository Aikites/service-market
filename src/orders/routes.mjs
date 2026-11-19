// src/orders/routes.mjs —— 打车式抢单 HTTP 接口。
//
// 路由（tasks/T-004.md §5）：
//   GET  /api/orders?status=OPEN
//   POST /api/orders
//   GET  /api/orders/:id
//   POST /api/orders/:id/claim | /start | /complete | /cancel
//
// 写接口从服务端会话取 user，不信任 body 里的 userId/providerId/status。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import {
  cancelOrder,
  claimOrder,
  completeOrder,
  createOrder,
  getOrder,
  listOrders,
  startOrder,
} from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/orders$/, handle: handleList },
  { method: 'POST', pattern: /^\/api\/orders$/, handle: handleCreate },
  { method: 'GET', pattern: new RegExp(`^/api/orders/${ID}$`), handle: handleGet },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/claim$`), handle: handleClaim },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/start$`), handle: handleStart },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/complete$`), handle: handleComplete },
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/cancel$`), handle: handleCancel },
];

async function handleList(req, res, ctx) {
  const status = String(ctx.searchParams.get('status') || 'OPEN').toUpperCase();
  if (!['OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(status)) {
    throw new HttpError(400, 'status 不合法');
  }
  const orders = await listOrders({ status });
  return sendJson(res, 200, { ok: true, orders });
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
  return sendJson(res, 200, { ok: true, order });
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
