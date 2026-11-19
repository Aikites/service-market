// src/forum/routes.mjs —— 论坛 HTTP 接口。
//
// 路由（tasks/T-003.md §4）：
//   GET    /api/forum/boards                     公开板块列表
//   GET    /api/forum/threads?board=&page=       公开帖子列表（置顶优先，每页 20）
//   POST   /api/forum/threads                    登录发帖
//   GET    /api/forum/threads/:id?page=          公开详情 + 回复
//   POST   /api/forum/threads/:id/replies        登录回复
//   POST   /api/forum/threads/:id/like           登录点赞（切换）
//   DELETE /api/forum/threads/:id                作者软删除
//
// 安全约束：写接口用 requireUser(req) 从服务端会话取 userId，不信任 body；
// 失败统一 { ok:false, error }，不返回堆栈。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { getSession, requireUser } from '../auth/middleware.mjs';
import {
  createReply,
  createThread,
  deleteThread,
  getThread,
  listBoards,
  listThreads,
  toggleLike,
} from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/forum\/boards$/, handle: handleBoards },
  { method: 'GET', pattern: /^\/api\/forum\/threads$/, handle: handleListThreads },
  { method: 'POST', pattern: /^\/api\/forum\/threads$/, handle: createThreadHandler },
  { method: 'GET', pattern: new RegExp(`^/api/forum/threads/${ID}$`), handle: handleThreadDetail },
  { method: 'DELETE', pattern: new RegExp(`^/api/forum/threads/${ID}$`), handle: handleDeleteThread },
  {
    method: 'POST',
    pattern: new RegExp(`^/api/forum/threads/${ID}/replies$`),
    handle: handleCreateReply,
  },
  { method: 'POST', pattern: new RegExp(`^/api/forum/threads/${ID}/like$`), handle: handleLike },
];

// 只读接口允许匿名：有会话就带上 viewerId，用于 liked 标记。
async function viewerIdOf(req) {
  const session = await getSession(req);
  return session ? session.user.id : null;
}

async function handleBoards(req, res) {
  const boards = await listBoards();
  return sendJson(res, 200, { ok: true, boards });
}

async function handleListThreads(req, res, ctx) {
  const viewerId = await viewerIdOf(req);
  const result = await listThreads({
    boardSlug: ctx.searchParams.get('board'),
    page: ctx.searchParams.get('page'),
    viewerId,
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function createThreadHandler(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const thread = await createThread({
    boardSlug: body.boardSlug,
    title: body.title,
    content: body.content,
    authorId: user.id,
    refType: body.refType,
    refId: body.refId,
  });
  return sendJson(res, 201, { ok: true, thread }, { location: `/forum/thread/${thread.id}` });
}

async function handleThreadDetail(req, res, ctx) {
  const viewerId = await viewerIdOf(req);
  const result = await getThread({
    threadId: ctx.match[1],
    page: ctx.searchParams.get('page'),
    viewerId,
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleCreateReply(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const reply = await createReply({
    threadId: ctx.match[1],
    authorId: user.id,
    content: body.content,
  });
  return sendJson(res, 201, { ok: true, reply });
}

async function handleLike(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const result = await toggleLike({ threadId: ctx.match[1], userId: user.id });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleDeleteThread(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const result = await deleteThread({ threadId: ctx.match[1], userId: user.id });
  return sendJson(res, 200, { ok: true, ...result });
}

// 返回 true 表示该请求已被论坛路由接管，false 表示交给 server.js 继续匹配。
export async function handleForumRoute(req, res, pathname, searchParams = new URLSearchParams()) {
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
      console.error('[forum] 论坛接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
