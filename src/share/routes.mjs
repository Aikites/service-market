// src/share/routes.mjs —— 转发接口（v26）。
//
// 路由：
//   POST /api/orders/:id/share          单子转发 { channel: LINK|COPY|NATIVE }
//   POST /api/forum/threads/:id/share   帖子转发 { channel }
//   GET  /api/share/counts?type=ORDER&ids=a,b,c
//
// 转发不要求登录（游客也会把链接发给朋友），登录后按账号去重，匿名按 IP 去重。
// 这些路径与订单/论坛路由同前缀，必须在它们之前挂载，否则会被前者接走。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { getSession } from '../auth/middleware.mjs';
import { clientIp } from '../net/client-ip.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { recordShare, shareCounts } from './service.mjs';

const PATH_RE = /^\/api\/(orders|forum\/threads)\/([A-Za-z0-9_-]{1,64})\/share$/;

async function handleShare(req, res, ctx) {
  assertSameOrigin(req);
  // 登录是可选的：拿不到会话就当游客，用 IP 做去重键。
  const found = await getSession(req);
  const body = await readJsonBody(req);
  const result = await recordShare({
    targetType: ctx.kind === 'orders' ? 'ORDER' : 'THREAD',
    targetId: ctx.id,
    userId: found ? found.user.id : null,
    ip: clientIp(req),
    channel: body && body.channel,
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleCounts(req, res, searchParams) {
  const targetType = searchParams.get('type') || '';
  const raw = searchParams.get('ids') || '';
  const ids = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!ids.length) throw new HttpError(400, 'ids 不能为空');
  return sendJson(res, 200, { ok: true, type: targetType, counts: shareCounts({ targetType, targetIds: ids }) });
}

export async function handleShareRoute(req, res, pathname, searchParams = new URLSearchParams()) {
  const method = String(req.method || 'GET').toUpperCase();

  if (pathname === '/api/share/counts') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow: 'GET' });
      return true;
    }
    try {
      await handleCounts(req, res, searchParams);
    } catch (error) {
      if (error instanceof HttpError) sendJson(res, error.status, { ok: false, error: error.message });
      else if (isDataError(error)) sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
      else if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
      else res.end();
    }
    return true;
  }

  const match = PATH_RE.exec(pathname);
  if (!match) return false;
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow: 'POST' });
    return true;
  }

  try {
    await handleShare(req, res, { kind: match[1], id: match[2] });
  } catch (error) {
    if (error instanceof HttpError) sendJson(res, error.status, { ok: false, error: error.message });
    else if (isDataError(error)) sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    else if (!res.headersSent) {
      console.error('[share] 内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else res.end();
  }
  return true;
}
