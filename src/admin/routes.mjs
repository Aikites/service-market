// src/admin/routes.mjs —— 运营管理接口（仅 ADMIN）。
//
// 路由：
//   GET    /api/admin/overview          站点总览（用户/帖子/订单数量）
//   GET    /api/admin/users             用户列表（含发帖数、发单数）
//   PATCH  /api/admin/users/:id         调整角色（USER / ADMIN）
//   GET    /api/admin/threads           帖子列表（可含已删除）
//   POST   /api/admin/threads/:id/pin   置顶/取消置顶 { pinned: boolean }
//   DELETE /api/admin/threads/:id       管理员软删除任意帖子
//   GET    /api/admin/orders            全部订单（不限状态）
//   GET    /api/admin/reports           举报列表（默认待处理）
//   POST   /api/admin/reports/:id/handle 处置举报 { action: RESOLVE|DISMISS, note }
//   POST   /api/admin/users/:id/ban     封禁/解封用户 { banned, reason }
//   POST   /api/admin/users/:id/purge   注销冷静期届满后匿名化清理账号
//   GET    /api/admin/orders/:id        单笔订单留档（含已删除，纠纷举证用）
//   POST   /api/admin/orders/:id/breach 判定违约 { responsibility: BUYER|PROVIDER, note }
//   GET    /api/admin/risk              风控总览（今日命中 / 待处理申诉 / 待复核标记）
//   GET    /api/admin/risk/penalties    处罚记录（?status=ACTIVE|PENDING|REVOKED|ALL）
//   POST   /api/admin/risk/penalties/:id/appeal 复核申诉 { action: ACCEPT|REJECT, note }
//   POST   /api/admin/risk/penalties/:id/revoke 直接撤销处罚 { note }
//   GET    /api/admin/risk/flags        待复核标记（刷量 / 同 IP）
//   POST   /api/admin/risk/flags/:id    处理标记 { action: CONFIRM|PASS, note }
//   GET    /api/admin/risk/allowlist    风控白名单
//   POST   /api/admin/risk/allowlist    增删白名单 { userId, note, enabled }
//   GET    /api/admin/risk/logs         风控日志
//   GET    /api/admin/realnames         实名认证申请（?status=PENDING|APPROVED|REJECTED|ALL）
//   POST   /api/admin/realnames/:id     审核实名 { action: APPROVE|REJECT, note }
//   GET    /api/admin/payments          保证金流水与渠道退款（?status&refund=PENDING|SUCCESS|FAILED|MANUAL|ALL）
//   POST   /api/admin/payments/:id/retry-refund 重置并重推移交人工/卡住的渠道退款（同一退款单号幂等）
//
// 安全约束：全部先过 requireAdmin；不返回 passwordHash；不允许改自己的角色，
// 也不允许把最后一个管理员降级/封禁（否则没人能再进后台）。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireAdmin } from '../auth/middleware.mjs';
import { listRealnames, reviewRealname } from '../auth/realname.mjs';
import { isPurgeDue, purgeAccount } from '../auth/purge.mjs';
import { revokeUserSessions } from '../auth/session.mjs';
import { mutateStore as mutateAuthStore, readStore as readAuthStore } from '../auth/store.mjs';
import { deleteThreadAsAdmin, hideThreadsOfAuthor, setThreadPinned } from '../forum/service.mjs';
import { ensureStore as ensureForumStore, readStore as readForumStore } from '../forum/store.mjs';
import { collectPaymentStats, listAdminPayments } from '../payments/admin.mjs';
import { mutateStore as mutatePaymentsStore, readStore as readPaymentsStore } from '../payments/store.mjs';
import { publicPayment } from '../payments/service.mjs';
import { runRefundBatch } from '../payments/refund-worker.mjs';
import { cancelOrdersOfUser, getOrder, listOrders, markOrderBreach } from '../orders/service.mjs';
import { readStore as readOrdersStore } from '../orders/store.mjs';
import { voidOrderReviews } from '../reviews/service.mjs';
import {
  listAllowlist,
  listFlags,
  listLogs,
  listPenalties,
  recordBuyerBreach,
  recordPenalty,
  recordProviderBreach,
  resolveAppeal,
  resolveFlag,
  revokePenalty,
  riskSummary,
  setAllowlist,
} from '../risk/service.mjs';
import { PENALTY_TYPE, SCOPE } from '../risk/rules.mjs';
import { FLAG_KIND } from '../risk/store.mjs';
import { countOpenReports, handleReport, listReports } from '../reports/service.mjs';
import { isDataError } from '../storage/data-error.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';
const ROLES = ['USER', 'ADMIN'];
const THREAD_PUBLISHED = 'PUBLISHED';

// 分页参数夹取：非法值退回默认，避免 NaN 传进 slice。
function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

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
  let paymentStats = null;
  try {
    paymentStats = collectPaymentStats(readPaymentsStore().payments);
  } catch {
    paymentStats = null;
  }
  const forum = readForumStore();
  const orderStatuses = ['OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'BUYER_BREACH', 'PROVIDER_BREACH'];
  const ordersByStatus = {};
  for (const status of orderStatuses) {
    ordersByStatus[status] = (await listOrders({ status })).length;
  }
  const deletedOrders = (await listOrders({ status: 'DELETED' })).length;

  const publishedThreads = forum.threads.filter((thread) => thread.status === THREAD_PUBLISHED);
  const deletionPending = auth.users.filter((user) => user.status !== 'DELETED' && user.deletionScheduledAt);

  return sendJson(res, 200, {
    ok: true,
    users: {
      total: auth.users.length,
      admins: auth.users.filter((user) => user.role === 'ADMIN').length,
      activeSessions: auth.sessions.length,
      deletionPending: deletionPending.length,
      deletionDue: deletionPending.filter((user) => isPurgeDue(user)).length,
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
    reports: {
      open: countOpenReports(),
    },
    payments: paymentStats,
    risk: riskSummary(),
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
      status: user.status === 'BANNED' || user.status === 'DELETED' ? user.status : 'ACTIVE',
      banReason: user.banReason || null,
      deletionRequestedAt: user.deletionRequestedAt || null,
      deletionScheduledAt: user.deletionScheduledAt || null,
      deletionCompletedAt: user.deletionCompletedAt || null,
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

async function handleThreadPin(req, res, ctx) {
  assertSameOrigin(req);
  await requireAdmin(req);
  const body = await readJsonBody(req);
  // 只认布尔值：传 "false" 字符串这种模糊输入直接 400，避免把取消置顶做成置顶。
  if (typeof body.pinned !== 'boolean') throw new HttpError(400, 'pinned 必须是布尔值');
  const result = await setThreadPinned({ threadId: ctx.match[1], pinned: body.pinned });
  return sendJson(res, 200, { ok: true, ...result });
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
  const allowed = [
    'ALL',
    'OPEN',
    'CLAIMED',
    'IN_PROGRESS',
    'COMPLETED',
    'CANCELLED',
    'BUYER_BREACH',
    'PROVIDER_BREACH',
    'DELETED',
  ];
  if (!allowed.includes(raw)) throw new HttpError(400, 'status 不合法');
  // limit 默认 50（后台一屏够看），offset 用于「加载更多」；total 始终是过滤后的全量条数。
  const all = await listOrders({ status: raw });
  const total = all.length;
  const limit = clampInt(ctx.searchParams.get('limit'), 50, 1, 200);
  const offset = clampInt(ctx.searchParams.get('offset'), 0, 0, 100000);
  const orders = all.slice(offset, offset + limit);
  return sendJson(res, 200, { ok: true, total, orders, hasMore: offset + orders.length < total });
}

async function handleReports(req, res, ctx) {
  await requireAdmin(req);
  await ensureForumStore();

  const status = String(ctx.searchParams.get('status') || 'OPEN').toUpperCase();
  const reports = listReports({ status });
  const auth = readAuthStore();
  const forum = readForumStore();
  const userNames = new Map(auth.users.map((user) => [user.id, user.name]));
  const threadTitles = new Map(forum.threads.map((thread) => [thread.id, thread.title]));

  return sendJson(res, 200, {
    ok: true,
    total: reports.length,
    reports: reports.map((report) => ({
      ...report,
      reporterName: userNames.get(report.reporterId) || '已注销用户',
      targetName:
        report.kind === 'USER'
          ? userNames.get(report.targetId) || '已注销用户'
          : threadTitles.get(report.targetId) ||
            (report.context && report.context.title) ||
            (report.kind === 'ORDER' ? '订单已删除' : '帖子已删除'),
    })),
  });
}

async function handleReportAction(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const body = await readJsonBody(req);
  const report = await handleReport({
    reportId: ctx.match[1],
    adminId: user.id,
    action: body.action,
    note: body.note,
  });
  return sendJson(res, 200, { ok: true, report });
}

async function handleUserBan(req, res, ctx) {
  assertSameOrigin(req);
  const { user: me } = await requireAdmin(req);

  const targetId = ctx.match[1];
  const body = await readJsonBody(req);
  const banned = body.banned !== false;
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';

  if (targetId === me.id) throw new HttpError(400, '不能封禁自己');

  const updated = await mutateAuthStore((data) => {
    const user = data.users.find((item) => item.id === targetId);
    if (!user) throw new HttpError(404, '用户不存在');

    if (banned && user.role === 'ADMIN') {
      const activeAdmins = data.users.filter((item) => item.role === 'ADMIN' && item.status !== 'BANNED');
      if (activeAdmins.length <= 1) throw new HttpError(400, '至少要保留一个可用管理员');
    }

    const now = new Date().toISOString();
    user.status = banned ? 'BANNED' : 'ACTIVE';
    user.bannedAt = banned ? now : null;
    user.bannedBy = banned ? me.id : null;
    user.banReason = banned ? reason || null : null;
    user.updatedAt = now;
    return user;
  });

  // 封禁立即踢下线，避免旧会话继续操作。
  if (banned) await revokeUserSessions(targetId);

  // 清理存量：帖子下架、订单关闭或释放。否则被封的人还能继续占着大厅和帖子。
  let cleanup = null;
  if (banned) {
    const [forum, orders] = await Promise.all([
      hideThreadsOfAuthor({ authorId: targetId }),
      cancelOrdersOfUser({ userId: targetId, reason: reason || undefined }),
    ]);
    cleanup = { threads: forum.threads, replies: forum.replies, orders };
  }

  return sendJson(res, 200, {
    ok: true,
    user: { id: updated.id, name: updated.name, status: updated.status },
    cleanup,
  });
}

async function handleOrderArchive(req, res, ctx) {
  await requireAdmin(req);
  // includeDeleted：已删除订单也要能读到（§0.3 全部留档、可举证）。
  const order = await getOrder({ orderId: ctx.match[1], includeDeleted: true });
  return sendJson(res, 200, { ok: true, order });
}

async function handleOrderBreach(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const body = await readJsonBody(req);

  const result = await markOrderBreach({
    orderId: ctx.match[1],
    responsibility: body.responsibility,
    adminId: user.id,
    note: body.note,
  });

  // 责任方记账：发单方 → 限发单；接单方 → 限抢单（§4.5 / §4.6）。
  const payload = {
    userId: result.targetUserId,
    orderId: result.order.id,
    note: typeof body.note === 'string' ? body.note : null,
    adminId: user.id,
  };
  const risk =
    result.responsibility === 'BUYER'
      ? await recordBuyerBreach(payload)
      : await recordProviderBreach(payload);

  return sendJson(res, 200, {
    ok: true,
    order: result.order,
    responsibility: result.responsibility,
    risk: { dayCount: risk.dayCount, until: risk.until, repeat: risk.repeat === true },
  });
}

async function handleRiskOverview(req, res) {
  await requireAdmin(req);
  return sendJson(res, 200, { ok: true, summary: riskSummary() });
}

async function handleRiskPenalties(req, res, ctx) {
  await requireAdmin(req);
  const status = String(ctx.searchParams.get('status') || 'ALL').toUpperCase();
  const auth = readAuthStore();
  const names = new Map(auth.users.map((user) => [user.id, user.name]));
  const penalties = listPenalties({ status }).map((penalty) => ({
    ...penalty,
    userName: names.get(penalty.userId) || '已注销用户',
  }));
  return sendJson(res, 200, { ok: true, total: penalties.length, penalties });
}

async function handlePenaltyAppeal(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const body = await readJsonBody(req);
  const penalty = await resolveAppeal({
    penaltyId: ctx.match[1],
    adminId: user.id,
    action: body.action,
    note: body.note,
  });
  return sendJson(res, 200, { ok: true, penalty });
}

async function handlePenaltyRevoke(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const body = await readJsonBody(req);
  const penalty = await revokePenalty({ penaltyId: ctx.match[1], adminId: user.id, note: body.note });
  return sendJson(res, 200, { ok: true, penalty });
}

async function handleRiskFlags(req, res, ctx) {
  await requireAdmin(req);
  const status = String(ctx.searchParams.get('status') || 'PENDING').toUpperCase();
  const auth = readAuthStore();
  const names = new Map(auth.users.map((user) => [user.id, user.name]));
  const all = listFlags({ status });
  const total = all.length;
  const limit = clampInt(ctx.searchParams.get('limit'), 100, 1, 500);
  const offset = clampInt(ctx.searchParams.get('offset'), 0, 0, 100000);
  const flags = all.slice(offset, offset + limit).map((flag) => ({
    ...flag,
    userName: flag.userId ? names.get(flag.userId) || '已注销用户' : null,
    peerName: flag.peerId ? names.get(flag.peerId) || '已注销用户' : null,
  }));
  // total 是「过滤后的总数」，不是当前页长度——分页后前端要据此判断还有没有下一页。
  return sendJson(res, 200, { ok: true, total, flags, hasMore: offset + flags.length < total });
}

async function handleRiskFlagAction(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const body = await readJsonBody(req);
  const action = String(body.action || '').toUpperCase();

  const flag = await resolveFlag({
    flagId: ctx.match[1],
    adminId: user.id,
    action,
    note: body.note,
  });

  // 刷量成立：作废该单评价（不再计分）并给接单人记一条信用处置。
  let voided = null;
  if (action === 'CONFIRM' && flag.kind === FLAG_KIND.SUSPECT_FAST && flag.orderId) {
    voided = await voidOrderReviews({
      orderId: flag.orderId,
      adminId: user.id,
      reason: '后台判定刷单',
    });
    if (flag.userId) {
      await recordPenalty({
        userId: flag.userId,
        type: PENALTY_TYPE.FAKE_REVIEW,
        scope: SCOPE.CREDIT,
        orderId: flag.orderId,
        source: 'ADMIN',
        note: `订单 ${flag.orderId} 判定刷单，评价作废`,
        detail: { by: user.id },
      });
    }
  }

  return sendJson(res, 200, { ok: true, flag, voided });
}

async function handleAllowlistList(req, res) {
  await requireAdmin(req);
  const auth = readAuthStore();
  const names = new Map(auth.users.map((user) => [user.id, user.name]));
  const allowlist = listAllowlist().map((item) => ({
    ...item,
    userName: names.get(item.userId) || '已注销用户',
  }));
  return sendJson(res, 200, { ok: true, allowlist });
}

async function handleAllowlistSet(req, res) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const body = await readJsonBody(req);
  const result = await setAllowlist({
    userId: body.userId,
    note: body.note,
    enabled: body.enabled !== false,
    adminId: user.id,
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleRealnameList(req, res, ctx) {
  await requireAdmin(req);
  const status = String(ctx.searchParams.get('status') || 'PENDING').toUpperCase();
  const limit = clampInt(ctx.searchParams.get('limit'), 100, 1, 300);
  const offset = clampInt(ctx.searchParams.get('offset'), 0, 0, 100000);
  const result = listRealnames({ status, limit, offset });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleUserPurge(req, res, ctx) {
  assertSameOrigin(req);
  const { user: me } = await requireAdmin(req);
  const result = await purgeAccount({ userId: ctx.match[1], actorId: me.id });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleRealnameReview(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const body = await readJsonBody(req);
  const result = await reviewRealname({
    userId: ctx.match[1],
    adminId: user.id,
    action: body.action,
    note: body.note,
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handleRiskLogs(req, res, ctx) {
  await requireAdmin(req);
  const auth = readAuthStore();
  const names = new Map(auth.users.map((user) => [user.id, user.name]));
  const logs = listLogs({ limit: ctx.searchParams.get('limit') }).map((log) => ({
    ...log,
    userName: names.get(log.userId) || log.userId,
  }));
  return sendJson(res, 200, { ok: true, total: logs.length, logs });
}

async function handlePayments(req, res, ctx) {
  await requireAdmin(req);
  const auth = readAuthStore();
  let orders = [];
  try {
    orders = readOrdersStore().orders;
  } catch {
    orders = [];
  }
  const result = listAdminPayments({
    payments: readPaymentsStore().payments,
    users: auth.users,
    orders,
    status: ctx.searchParams.get('status') || 'ALL',
    refund: ctx.searchParams.get('refund') || 'ALL',
    limit: clampInt(ctx.searchParams.get('limit'), 100, 1, 300),
    offset: clampInt(ctx.searchParams.get('offset'), 0, 0, 100000),
  });
  return sendJson(res, 200, { ok: true, ...result });
}

async function handlePaymentRetryRefund(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireAdmin(req);
  const paymentId = ctx.match[1];
  const reset = await mutatePaymentsStore((store) => {
    const payment = store.payments.find((item) => item.id === paymentId);
    if (!payment) throw new HttpError(404, '支付流水不存在');
    if (!payment.refund) throw new HttpError(409, '该流水没有渠道退款任务（demo 渠道或尚未发生退款）');
    if (payment.refund.status === 'SUCCESS') throw new HttpError(409, '该笔退款已成功，无需重推');
    const now = new Date().toISOString();
    payment.refund.status = 'PENDING';
    payment.refund.attempts = 0;
    payment.refund.queries = 0;
    payment.refund.manual = false;
    payment.refund.nextTryAt = now;
    payment.refund.lastAttemptAt = null;
    payment.refund.error = null;
    payment.updatedAt = now;
    return { paymentId, refundNo: payment.refund.no };
  });
  // 立即跑一轮退款批次（单进程内与定时 worker 互斥），让管理台马上看到结果；
  // 失败也会由定时 worker 按退避继续处理。
  const batch = await runRefundBatch({ limit: 20 });
  const after = readPaymentsStore().payments.find((item) => item.id === paymentId);
  console.log(`[admin] ${user.id} 重推退款 ${paymentId}（${reset.refundNo}）`);
  return sendJson(res, 200, {
    ok: true,
    retried: reset,
    batch: { attempted: batch.attempted, skipped: Boolean(batch.skipped) },
    payment: after ? publicPayment(after) : null,
  });
}

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/admin\/overview$/, handle: handleOverview },
  { method: 'GET', pattern: /^\/api\/admin\/users$/, handle: handleUsers },
  { method: 'PATCH', pattern: new RegExp(`^/api/admin/users/${ID}$`), handle: handleUserRole },
  { method: 'GET', pattern: /^\/api\/admin\/threads$/, handle: handleThreads },
  { method: 'POST', pattern: new RegExp(`^/api/admin/threads/${ID}/pin$`), handle: handleThreadPin },
  { method: 'DELETE', pattern: new RegExp(`^/api/admin/threads/${ID}$`), handle: handleThreadDelete },
  { method: 'GET', pattern: /^\/api\/admin\/orders$/, handle: handleOrders },
  { method: 'GET', pattern: /^\/api\/admin\/reports$/, handle: handleReports },
  { method: 'POST', pattern: new RegExp(`^/api/admin/reports/${ID}/handle$`), handle: handleReportAction },
  { method: 'POST', pattern: new RegExp(`^/api/admin/users/${ID}/ban$`), handle: handleUserBan },
  { method: 'POST', pattern: new RegExp(`^/api/admin/users/${ID}/purge$`), handle: handleUserPurge },
  { method: 'GET', pattern: new RegExp(`^/api/admin/orders/${ID}$`), handle: handleOrderArchive },
  { method: 'POST', pattern: new RegExp(`^/api/admin/orders/${ID}/breach$`), handle: handleOrderBreach },
  { method: 'GET', pattern: /^\/api\/admin\/risk$/, handle: handleRiskOverview },
  { method: 'GET', pattern: /^\/api\/admin\/risk\/penalties$/, handle: handleRiskPenalties },
  { method: 'POST', pattern: new RegExp(`^/api/admin/risk/penalties/${ID}/appeal$`), handle: handlePenaltyAppeal },
  { method: 'POST', pattern: new RegExp(`^/api/admin/risk/penalties/${ID}/revoke$`), handle: handlePenaltyRevoke },
  { method: 'GET', pattern: /^\/api\/admin\/risk\/flags$/, handle: handleRiskFlags },
  { method: 'POST', pattern: new RegExp(`^/api/admin/risk/flags/${ID}$`), handle: handleRiskFlagAction },
  { method: 'GET', pattern: /^\/api\/admin\/risk\/allowlist$/, handle: handleAllowlistList },
  { method: 'POST', pattern: /^\/api\/admin\/risk\/allowlist$/, handle: handleAllowlistSet },
  { method: 'GET', pattern: /^\/api\/admin\/risk\/logs$/, handle: handleRiskLogs },
  { method: 'GET', pattern: /^\/api\/admin\/realnames$/, handle: handleRealnameList },
  { method: 'POST', pattern: new RegExp(`^/api/admin/realnames/${ID}$`), handle: handleRealnameReview },
  { method: 'GET', pattern: /^\/api\/admin\/payments$/, handle: handlePayments },
  { method: 'POST', pattern: new RegExp(`^/api/admin/payments/${ID}/retry-refund$`), handle: handlePaymentRetryRefund },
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
    } else if (isDataError(error)) {
      console.error('[admin] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[admin] 管理接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
