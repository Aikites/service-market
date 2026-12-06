// src/social/routes.mjs —— 个人主页、关注与动态流接口（第二批 B2-4 / B2-5）。
//
// 路由：
//   GET  /api/users/:id/profile      公开资料（昵称、加入时间、信用、统计、最近帖子）
//   POST /api/users/:id/follow       登录后可关注/取关（切换）
//   GET  /api/users/:id/followers    粉丝列表（分页）
//   GET  /api/users/:id/following    关注列表（分页）
//   GET  /api/feed                   登录后动态流（关注 + 自己）
//
// 安全约束：公开资料不返回邮箱、IP、处罚明细；关注写接口用 requireUser 取 userId。

import { assertSameOrigin, HttpError, sendJson } from '../auth/http.mjs';
import { getSession, requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { getFeed, getProfile, listFollows, toggleFollow } from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: new RegExp(`^/api/users/${ID}/profile$`), handle: handleProfile },
  { method: 'POST', pattern: new RegExp(`^/api/users/${ID}/follow$`), handle: handleFollow },
  { method: 'GET', pattern: new RegExp(`^/api/users/${ID}/followers$`), handle: handleFollowers },
  { method: 'GET', pattern: new RegExp(`^/api/users/${ID}/following$`), handle: handleFollowing },
  { method: 'GET', pattern: /^\/api\/feed$/, handle: handleFeed },
];

async function viewerIdOf(req) {
  const session = await getSession(req);
  return session ? session.user.id : null;
}

async function handleProfile(req, res, ctx) {
  const viewerId = await viewerIdOf(req);
  const profile = getProfile({ userId: ctx.match[1], viewerId });
  return sendJson(res, 200, { ok: true, profile });
}

async function handleFollow(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const result = await toggleFollow({ followerId: user.id, followeeId: ctx.match[1] });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleFollowers(req, res, ctx) {
  const result = listFollows({
    userId: ctx.match[1],
    kind: 'followers',
    limit: ctx.searchParams.get('limit'),
    offset: ctx.searchParams.get('offset'),
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleFollowing(req, res, ctx) {
  const result = listFollows({
    userId: ctx.match[1],
    kind: 'following',
    limit: ctx.searchParams.get('limit'),
    offset: ctx.searchParams.get('offset'),
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleFeed(req, res, ctx) {
  const { user } = await requireUser(req);
  const feed = getFeed({
    viewerId: user.id,
    page: ctx.searchParams.get('page'),
    pageSize: ctx.searchParams.get('pageSize'),
  });
  return sendJson(res, 200, { ok: true, ...feed });
}

export async function handleSocialRoute(req, res, pathname, searchParams = new URLSearchParams()) {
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
      // 关注频控是 RateLimitError（429 带 retryAfter）：把建议等待时间一并返回，
      // 前端才能显示"请 8 秒后再试"而不是干巴巴一句失败。
      if (error.status === 429 && error.retryAfter) {
        sendJson(
          res,
          429,
          { ok: false, error: error.message, retryAfter: error.retryAfter },
          { 'retry-after': String(error.retryAfter) }
        );
      } else {
        sendJson(res, error.status, { ok: false, error: error.message });
      }
    } else if (isDataError(error)) {
      console.error('[social] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[social] 接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
