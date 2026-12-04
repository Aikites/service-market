// src/messages/routes.mjs —— 私信 HTTP 接口。
//
// 路由：
//   GET  /api/messages/conversations      我的会话列表（含未读数）
//   GET  /api/messages/unread             我的未读总数（导航徽标用）
//   GET  /api/messages/users?q=           找人发起私信（只有 id + 昵称）
//   GET  /api/messages/with/:peerId       与某人的消息（读即标记已读）
//   POST /api/messages/with/:peerId       发消息 { body }
//
// 发送人一律取自服务端会话，不信任 body 里的 fromId。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { getThread, listConversations, searchUsers, sendMessage, totalUnread } from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/messages\/conversations$/, handle: handleConversations },
  { method: 'GET', pattern: /^\/api\/messages\/unread$/, handle: handleUnread },
  { method: 'GET', pattern: /^\/api\/messages\/users$/, handle: handleUsers },
  { method: 'GET', pattern: new RegExp(`^/api/messages/with/${ID}$`), handle: handleThread },
  { method: 'POST', pattern: new RegExp(`^/api/messages/with/${ID}$`), handle: handleSend },
];

async function handleConversations(req, res) {
  const { user } = await requireUser(req);
  const conversations = await listConversations({ userId: user.id });
  return sendJson(res, 200, { ok: true, conversations });
}

async function handleUnread(req, res) {
  const { user } = await requireUser(req);
  const unread = await totalUnread({ userId: user.id });
  return sendJson(res, 200, { ok: true, unread });
}

async function handleUsers(req, res, ctx) {
  const { user } = await requireUser(req);
  const q = String(ctx.searchParams.get('q') || '');
  const users = await searchUsers({ userId: user.id, query: q });
  return sendJson(res, 200, { ok: true, users });
}

async function handleThread(req, res, ctx) {
  const { user } = await requireUser(req);
  const thread = await getThread({ userId: user.id, peerId: ctx.match[1], markRead: true });
  return sendJson(res, 200, { ok: true, ...thread });
}

async function handleSend(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const result = await sendMessage({ userId: user.id, peerId: ctx.match[1], body: body.body });
  return sendJson(res, 201, { ok: true, ...result });
}

// 返回 true 表示请求已被私信路由接管。
export async function handleMessageRoute(req, res, pathname, searchParams = new URLSearchParams()) {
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
    } else if (!res.headersSent) {
      console.error('[messages] 私信接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
