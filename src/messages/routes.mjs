// src/messages/routes.mjs —— 私信 HTTP 接口。
//
// 路由：
//   GET  /api/messages/conversations      我的会话列表（含未读数）
//   GET  /api/messages/unread             我的未读总数（导航徽标用）
//   GET  /api/messages/users?q=           找人发起私信（只有 id + 昵称）
//   GET  /api/messages/with/:peerId       与某人的消息（读即标记已读）
//   POST /api/messages/with/:peerId       发消息 { body, orderId? }（orderId 附上自己发布的订单）
//   GET  /api/messages/blocks             我拉黑的名单
//   POST /api/messages/block/:peerId      拉黑（双向静默）
//   DELETE /api/messages/block/:peerId    取消拉黑
//   POST /api/messages/report/:peerId     举报用户 { reason }
//
// 发送人一律取自服务端会话，不信任 body 里的 fromId。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import {
  blockUser,
  getThread,
  listBlocked,
  listConversations,
  reportUser,
  searchUsers,
  sendMessage,
  totalUnread,
  unblockUser,
} from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/messages\/conversations$/, handle: handleConversations },
  { method: 'GET', pattern: /^\/api\/messages\/unread$/, handle: handleUnread },
  { method: 'GET', pattern: /^\/api\/messages\/users$/, handle: handleUsers },
  { method: 'GET', pattern: /^\/api\/messages\/blocks$/, handle: handleBlocks },
  { method: 'POST', pattern: new RegExp(`^/api/messages/block/${ID}$`), handle: handleBlock },
  { method: 'DELETE', pattern: new RegExp(`^/api/messages/block/${ID}$`), handle: handleUnblock },
  { method: 'POST', pattern: new RegExp(`^/api/messages/report/${ID}$`), handle: handleReport },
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

async function handleBlocks(req, res) {
  const { user } = await requireUser(req);
  const users = await listBlocked({ userId: user.id });
  return sendJson(res, 200, { ok: true, users });
}

async function handleBlock(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const result = await blockUser({ userId: user.id, peerId: ctx.match[1] });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleUnblock(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const result = await unblockUser({ userId: user.id, peerId: ctx.match[1] });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleReport(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const report = await reportUser({ userId: user.id, peerId: ctx.match[1], reason: body.reason });
  return sendJson(res, 201, { ok: true, report });
}

async function handleThread(req, res, ctx) {
  const { user } = await requireUser(req);
  // limit 由 service 夹到 1–200；带 before 表示"往前翻历史"，此时不标记已读。
  const limit = Number(ctx.searchParams.get('limit'));
  const before = ctx.searchParams.get('before');
  const thread = await getThread({
    userId: user.id,
    peerId: ctx.match[1],
    markRead: !before,
    limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
    before: before || null,
  });
  return sendJson(res, 200, { ok: true, ...thread });
}

async function handleSend(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const result = await sendMessage({
    userId: user.id,
    peerId: ctx.match[1],
    body: body.body,
    orderId: body.orderId || null,
  });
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
      // 限流错误带 Retry-After，前端可据此提示用户等待。
      if (error.status === 429 && error.retryAfter) {
        sendJson(
          res,
          error.status,
          { ok: false, error: error.message, retryAfter: error.retryAfter },
          { 'retry-after': String(error.retryAfter) }
        );
      } else {
        sendJson(res, error.status, { ok: false, error: error.message });
      }
    } else if (isDataError(error)) {
      console.error('[messages] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[messages] 私信接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
