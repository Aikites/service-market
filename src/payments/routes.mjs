// src/payments/routes.mjs —— 保证金支付接口。
//
// 路由：
//   GET  /api/payments/summary?orderId=..&role=BUYER|PROVIDER   登录：订单要缴多少、我缴了什么
//   POST /api/payments/deposit { orderId, role, amountCents }   登录：创建/复用待支付流水
//   POST /api/payments/:id/confirm { method }                   登录：演示环境「支付完成」
//
// confirm 是整条链路的枢纽：
//   - 发单方：付完把订单从 PENDING_DEPOSIT 推到 OPEN（订单进入大厅）；
//   - 接单人：付完立刻抢单；抢单失败（被人抢先/被拉黑/额度用尽）就把这笔钱退回，
//     并把失败原因连同「保证金已退回」一起回给前端——不能让用户先扣钱再看到「已被接走」。
//
// 金额与角色校验都在 service 层；这里只负责会话、同源与错误形状。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { assertRealnameAllowed } from '../auth/realname.mjs';
import { applyBuyerDeposit, claimOrder, getOrder } from '../orders/service.mjs';
import { isDataError } from '../storage/data-error.mjs';
import {
  confirmPayment,
  createDepositPayment,
  DEPOSIT_MIN_CENTS,
  depositEnabled,
  normalizeRole,
  paymentSummary,
  settleOrderDeposits,
} from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/payments\/summary$/, handle: handleSummary },
  { method: 'POST', pattern: /^\/api\/payments\/deposit$/, handle: handleDeposit },
  { method: 'POST', pattern: new RegExp(`^/api/payments/${ID}/confirm$`), handle: handleConfirm },
];

async function handleSummary(req, res, ctx) {
  const { user } = await requireUser(req);
  const orderId = String(ctx.searchParams.get('orderId') || '').trim();
  const role = normalizeRole(ctx.searchParams.get('role'));
  const summary = await paymentSummary({ orderId, userId: user.id, role });
  return sendJson(res, 200, {
    ok: true,
    ...summary,
    minCents: DEPOSIT_MIN_CENTS,
    enabled: depositEnabled(),
  });
}

async function handleDeposit(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const role = normalizeRole(body.role);
  // 接单保证金和接单本身同一道实名门禁：先拦在这里，避免先收了钱再退。
  if (role === 'PROVIDER') assertRealnameAllowed(user.id);
  const { payment, reused } = await createDepositPayment({
    orderId: String(body.orderId || ''),
    userId: user.id,
    role,
    amountCents: body.amountCents,
  });
  return sendJson(res, reused ? 200 : 201, { ok: true, payment, reused });
}

async function handleConfirm(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  const body = contentType.startsWith('application/json') ? await readJsonBody(req) : {};
  const paymentId = ctx.match[1];

  const { payment, alreadyPaid } = await confirmPayment({
    paymentId,
    userId: user.id,
    method: body.method || 'DEMO',
  });

  if (payment.role === 'PROVIDER') {
    // 幂等：重复确认（双击 / 网络重试 / 双标签页）时，订单已经是这个人接下的，
    // 直接返回成功，不能再走一遍 claimOrder——否则会撞「已被别人接走」并把保证金误退。
    const current = await getOrder({ orderId: payment.orderId, viewerId: user.id }).catch((error) => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    });
    const alreadyMine =
      current &&
      current.providerId === user.id &&
      ['CLAIMED', 'IN_PROGRESS', 'COMPLETED'].includes(current.status);
    if (alreadyMine) {
      return sendJson(res, 200, { ok: true, payment, order: current, alreadyPaid });
    }

    try {
      const order = await claimOrder({ orderId: payment.orderId, userId: user.id });
      return sendJson(res, 200, { ok: true, payment, order, alreadyPaid });
    } catch (error) {
      // 钱已经记成 PAID，抢单却失败：演示环境按「原路退回」处理，保证用户不吃亏。
      // 只退本次这一笔流水：同一单可能还有别的接单人的 PAID 保证金，不能被连带退掉。
      try {
        await settleOrderDeposits({
          orderId: payment.orderId,
          roles: ['PROVIDER'],
          paymentId: payment.id,
          reason: '抢单失败，保证金退回',
        });
      } catch (refundError) {
        console.error('[payments] 抢单失败后保证金退回失败:', refundError && refundError.message);
      }
      if (error instanceof HttpError) {
        throw new HttpError(error.status, `${error.message}（保证金已退回）`);
      }
      throw error;
    }
  }

  const order = await applyBuyerDeposit({ orderId: payment.orderId, userId: user.id, paymentId: payment.id });
  return sendJson(res, 200, { ok: true, payment, order, alreadyPaid });
}

// 返回 true 表示请求已被支付路由接管。
export async function handlePaymentRoute(req, res, pathname, searchParams = new URLSearchParams()) {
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
      console.error('[payments] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[payments] 支付接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
