// src/admin/routes.mjs —— 运营管理接口（仅 ADMIN）。
//
// 路由：
//   GET    /api/admin/overview          站点总览（用户/帖子/订单数量）
//   GET    /api/admin/users             用户列表（含发帖数、发单数）
//   PATCH  /api/admin/users/:id         调整角色（USER / ADMIN）
//   GET    /api/admin/threads           帖子列表（可含已删除）
//   DELETE /api/admin/threads/:id       管理员软删除任意帖子
//   GET    /api/admin/orders            全部订单（不限状态）
//
// 安全约束：全部先过 requireAdmin；不返回 passwordHash；不允许改自己的角色，
// 也不允许把最后一个管理员降级（否则没人能再进后台）。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireAdmin } from '../auth/middleware.mjs';
import { mutateStore as mutateAuthStore, readStore as readAuthStore } from '../auth/store.mjs';
import { deleteThreadAsAdmin } from '../forum/service.mjs';
import { ensureStore as ensureForumStore, readStore as readForumStore } from '../forum/store.mjs';
import { listOrders } from '../orders/service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';
const ROLES = ['USER', 'ADMIN'];
const THREAD_DELETED = 'DELETED';
const THREAD_PUBLISHED = 'PUBLISHED';

function countBy(items, key) {
  const map = new Map();
  for (const item of items) {
    const value = item[key];
    if (value == null) continue;
    map.set(value, (map.get(value) || 0) + 1);
  }
  return map;
}

async function handleOverview(req, res) {
  await requireAdmin(req);
  await ensureForumStore();

  const auth = readAuthStore();
  const forum = readForumStore();
  const orderStatuses = ['OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'];
  const ordersByStatus = {};
  for (const status of orderStatuses) {
    ordersByStatus[status] = (await listOrders({ status })).length;
  }
  const deletedOrders = (await listOrders({ status: 'DELETED' })).length;

  const publishedThreads = forum.threads.filter((thread) => thread.status === THREAD_PUBLISHED);

  return sendJson(res, 200, {
    ok: true,
    users: {
      total: auth.users.length,
      admins: auth.users.filter((user) => user.role === 'ADMIN').length,
      activeSessions: auth.sessions.length,
    },
    forum: {
      boards: forum.boards.length,
      threads: publishedThreads.length,
      deletedThreads: forum.threads.length - publishedThreads.length,
      replies: forum.replies.filter((reply) => reply.status === THREAD_PUBLISHED).length,
      likes: forum.likes.length,
    },
    orders: {
      total: Object.values(ordersByStatus).reduce((sum, count) => sum + count, 0),
      byStatus: ordersByStatus,
      deleted: deletedOrders,
    },
  });
}

async function handleUsers(req, res) {
  await requireAdmin(req);
  await ensureForumStore();

  const auth = readAuthStore();
  const forum = readForumStore();
  const threadCounts = countBy(
    forum.threads.filter((thread) => thread.status === THREAD_PUBLISHED),
    'authorId'
  );
  const orderCounts = countBy(
    (await listOrders({ status: 'ALL' })).map((order) => order),
    'buyerId'
  );

  return sendJson(res, 200, {
    ok: true,
    users: auth.users.map((user) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      createdAt: user.createdAt,
      threadCount: threadCounts.get(user.id) || 0,
      orderCount: orderCounts.get(user.id) || 0,
    })),
  });
}

async function handleUserRole(req, res, ctx) {
  assertSameOrigin(req);
  const { user: me } = await requireAdmin(req);

  const targetId = ctx.match[1];
  const body = await readJsonBody(req);
  const role = String(body.role == null ? '' : body.role).toUpperCase();

  if (!ROLES.includes(role)) throw new HttpError(400, '角色只能是 USER 或 ADMIN');
  if (targetId === me.id) throw new HttpError(400, '不能修改自己的角色');

  const updated = await mutateAuthStore((data) => {
    const user = data.users.find((item) => item.id === targetId);
    if (!user) throw new HttpError(404, '用户不存在');

    if (user.role === 'ADMIN' && role !== 'ADMIN') {
      const admins = data.users.filter((item) => item.role === 'ADMIN');
      if (admins.length <= 1) throw new HttpError(400, '至少要保留一个管理员');
    }

    user.role = role;
    user.updatedAt = new Date().toISOString();
    return user;
  });

  return sendJson(res, 200, {
    ok: true,
    user: { id: updated.id, email: updated.email, name: updated.name, role: updated.role },
  });
}

async function handleThreads(req, res, ctx) {
  await requireAdmin(req);
  await ensureForumStore();

  const auth = readAuthStore();
  const forum = readForumStore();
  const nameOf = new Map(auth.users.map((user) => [user.id, user.name]));

  const boardFilter = ctx.searchParams.get('board');
  const withDeleted = ctx.searchParams.get('deleted') === '1';
  const keyword = String(ctx.searchParams.get('q') || '').trim().toLowerCase();

  let list = forum.threads.slice();
  if (!withDeleted) list = list.filter((thread) => thread.status === THREAD_PUBLISHED);
  if (boardFilter) list = list.filter((thread) => thread.boardSlug === boardFilter);
  if (keyword) {
    list = list.filter(
      (thread) =>
        thread.title.toLowerCase().includes(keyword) ||
        thread.content.toLowerCase().includes(keyword)
    );
  }
  list = list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  const replyCounts = countBy(
    forum.replies.filter((reply) => reply.status === THREAD_PUBLISHED),
    'threadId'
  );

  return sendJson(res, 200, {
    ok: true,
    total: list.length,
    threads: list.slice(0, 200).map((thread) => ({
      id: thread.id,
      boardSlug: thread.boardSlug,
      title: thread.title,
      authorId: thread.authorId,
      authorName: nameOf.get(thread.authorId) || '已注销用户',
      status: thread.status,
      pinned: thread.pinned,
      replyCount: replyCounts.get(thread.id) || 0,
      createdAt: thread.createdAt,
    })),
  });
}

async function handleThreadDelete(req, res, ctx) {
  assertSameOrigin(req);
  await requireAdmin(req);
  const result = await deleteThreadAsAdmin({ threadId: ctx.match[1] });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleOrders(req, res, ctx) {
  await requireAdmin(req);
  const raw = String(ctx.searchParams.get('status') || 'ALL').toUpperCase();
  const allowed = ['ALL', 'OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'DELETED'];
  if (!allowed.includes(raw)) throw new HttpError(400, 'status 不合法');
  const orders = await listOrders({ status: raw });
  return sendJson(res, 200, { ok: true, total: orders.length, orders });
}

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/admin\/overview$/, handle: handleOverview },
  { method: 'GET', pattern: /^\/api\/admin\/users$/, handle: handleUsers },
  { method: 'PATCH', pattern: new RegExp(`^/api/admin/users/${ID}$`), handle: handleUserRole },
  { method: 'GET', pattern: /^\/api\/admin\/threads$/, handle: handleThreads },
  { method: 'DELETE', pattern: new RegExp(`^/api/admin/threads/${ID}$`), handle: handleThreadDelete },
  { method: 'GET', pattern: /^\/api\/admin\/orders$/, handle: handleOrders },
];

// 返回 true 表示请求已被管理接口接管。
export async function handleAdminRoute(req, res, pathname, searchParams = new URLSearchParams()) {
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
      console.error('[admin] 管理接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
