// src/reviews/routes.mjs —— 评价与信用 HTTP 接口。
//
// 路由：
//   POST /api/orders/:id/review        提交评价 { rating, comment }
//   GET  /api/orders/:id/reviews       该订单的双方评价（公开）
//   GET  /api/users/reputation?ids=a,b 批量信用（列表页用，最多 200 个）
//   GET  /api/users/:id/reputation     单个用户信用
//   GET  /api/users/:id/reviews        该用户收到的评价（主页用，公开）
//
// 注意：这批路由必须挂在 /api/orders 的订单路由之前，
// 否则订单路由的「只读闸门」会把 POST /review 挡成 405。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { reputationOf, reputationsOf, reviewsOfOrder, reviewsOfUser, submitReview } from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'POST', pattern: new RegExp(`^/api/orders/${ID}/review$`), handle: handleSubmit },
  { method: 'GET', pattern: new RegExp(`^/api/orders/${ID}/reviews$`), handle: handleList },
  { method: 'GET', pattern: /^\/api\/users\/reputation$/, handle: handleBatch },
  { method: 'GET', pattern: new RegExp(`^/api/users/${ID}/reputation$`), handle: handleOne },
  { method: 'GET', pattern: new RegExp(`^/api/users/${ID}/reviews$`), handle: handleUserReviews },
];

async function handleSubmit(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const result = await submitReview({
    orderId: ctx.match[1],
    userId: user.id,
    rating: body.rating,
    comment: body.comment,
  });
  return sendJson(res, 201, { ok: true, ...result });
}

async function handleList(req, res, ctx) {
  const reviews = reviewsOfOrder(ctx.match[1]);
  return sendJson(res, 200, { ok: true, reviews });
}

async function handleUserReviews(req, res, ctx) {
  const result = reviewsOfUser(ctx.match[1], {
    limit: ctx.searchParams.get('limit'),
    offset: ctx.searchParams.get('offset'),
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleBatch(req, res, ctx) {
  const raw = String(ctx.searchParams.get('ids') || '');
  const ids = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return sendJson(res, 200, { ok: true, reputations: reputationsOf(ids) });
}

async function handleOne(req, res, ctx) {
  const reputation = reputationOf(ctx.match[1]);
  return sendJson(res, 200, { ok: true, reputation });
}

// 返回 true 表示请求已被评价路由接管。
export async function handleReviewRoute(req, res, pathname, searchParams = new URLSearchParams()) {
  const candidates = ROUTES.filter((route) => route.pattern.test(pathname));
  if (candidates.length === 0) return false;

  const method = String(req.method || 'GET').toUpperCase();
  const route = candidates.find((item) => item.method === method);
  if (!route) {
    sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow: candidates.map((item) => item.method).join(', ') });
    return true;
  }

  try {
    await route.handle(req, res, { match: route.pattern.exec(pathname), searchParams });
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status, { ok: false, error: error.message });
    } else if (isDataError(error)) {
      console.error('[reviews] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[reviews] 评价接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
