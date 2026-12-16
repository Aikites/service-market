// src/favorites/routes.mjs —— 收藏 HTTP 接口。
//
// 路由：
//   GET    /api/favorites?kind=ORDER|THREAD   登录：我的收藏（含摘要）
//   GET    /api/favorites/ids?kind=...        登录：只回 id 数组，列表页打标用
//   POST   /api/favorites                     { kind, targetId }，幂等
//   DELETE /api/favorites/:kind/:targetId     取消收藏
//
// 收藏人一律取自服务端会话，不信任 body 里的 userId。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { addFavorite, favoriteIds, listFavorites, removeFavorite } from './service.mjs';

const KIND = '(ORDER|THREAD)';
const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/favorites$/, handle: handleList },
  { method: 'GET', pattern: /^\/api\/favorites\/ids$/, handle: handleIds },
  { method: 'POST', pattern: /^\/api\/favorites$/, handle: handleAdd },
  { method: 'DELETE', pattern: new RegExp(`^/api/favorites/${KIND}/${ID}$`), handle: handleRemove },
];

async function handleList(req, res, ctx) {
  const { user } = await requireUser(req);
  const kind = ctx.searchParams.get('kind') || null;
  const result = listFavorites({ userId: user.id, kind });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleIds(req, res, ctx) {
  const { user } = await requireUser(req);
  const kind = ctx.searchParams.get('kind') || null;
  return sendJson(res, 200, { ok: true, ids: favoriteIds({ userId: user.id, kind }) });
}

async function handleAdd(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const result = await addFavorite({ userId: user.id, kind: body.kind, targetId: body.targetId });
  return sendJson(res, result.created ? 201 : 200, {
    ok: true,
    created: result.created,
    favorite: result.favorite,
    total: result.total,
  });
}

async function handleRemove(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const result = await removeFavorite({ userId: user.id, kind: ctx.match[1], targetId: ctx.match[2] });
  return sendJson(res, 200, { ok: true, ...result });
}

export async function handleFavoriteRoute(req, res, pathname, searchParams = new URLSearchParams()) {
  const candidates = ROUTES.filter((route) => route.pattern.test(pathname));
  if (candidates.length === 0) return false;

  const method = String(req.method || 'GET').toUpperCase();
  const route = candidates.find((item) => item.method === method);
  if (!route) {
    const allow = candidates.map((item) => item.method).join(', ');
    sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow });
    return true;
  }

  try {
    await route.handle(req, res, { match: route.pattern.exec(pathname), searchParams });
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status, { ok: false, error: error.message });
    } else if (isDataError(error)) {
      // 数据文件损坏与 /api/health 同口径：提示去修文件，而不是重启进程。
      console.error('[favorites] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '收藏数据暂时不可用，请稍后再试' });
    } else if (!res.headersSent) {
      console.error('[favorites] 接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
