// src/notify/routes.mjs —— 通知中心 HTTP 接口。
//
//   GET  /api/notifications?limit=20&before=<ISO>   我的通知（倒序 + 游标翻页）
//   POST /api/notifications/read  { ids?: string[], all?: boolean }
//
// 两个接口都要登录；写接口要同源校验。响应只给自己名下的通知。

import { assertSameOrigin, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { listNotifications, markRead } from './service.mjs';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/notifications$/, handle: handleList },
  { method: 'POST', pattern: /^\/api\/notifications\/read$/, handle: handleRead },
];

async function handleList(req, res, ctx) {
  const { user } = await requireUser(req);
  const limit = ctx.searchParams.get('limit');
  const before = ctx.searchParams.get('before');
  const result = listNotifications({ userId: user.id, limit, before });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleRead(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const result = await markRead({ userId: user.id, ids: body.ids, all: body.all === true });
  return sendJson(res, 200, { ok: true, ...result });
}

export async function handleNotifyRoute(req, res, pathname, searchParams = new URLSearchParams()) {
  const candidates = ROUTES.filter((route) => route.pattern.test(pathname));
  if (candidates.length === 0) return false;

  const method = String(req.method || 'GET').toUpperCase();
  const route = candidates.find((item) => item.method === method);
  if (!route) {
    sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow: candidates.map((item) => item.method).join(', ') });
    return true;
  }

  try {
    await route.handle(req, res, { searchParams });
  } catch (error) {
    if (error && typeof error.status === 'number') {
      sendJson(res, error.status, { ok: false, error: error.message });
    } else if (isDataError(error)) {
      console.error('[notify] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[notify] 接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
