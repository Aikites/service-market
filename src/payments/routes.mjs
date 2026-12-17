// src/payments/routes.mjs —— 保证金支付接口（demo + sandbox 网关）。
//
// 路由：
//   GET  /api/payments/summary?orderId=..&role=BUYER|PROVIDER   登录：订单要缴多少、我缴了什么
//   POST /api/payments/deposit { orderId, role, amountCents }   登录：创建/复用待支付流水
//   POST /api/payments/:id/confirm { method }                   登录：demo 渠道「支付完成」（sandbox 会 409）
//   POST /api/payments/:id/sandbox/pay { method }               登录：沙箱收银台模拟支付，走同一条验签回调
//   POST /api/payments/notify/:provider                         网关回调（无会话/无 CSRF；HMAC 验签 + 幂等）
//       事件：payment.paid（入账并推进订单）/ refund.succeeded / refund.failed（推进 refund 子状态，幂等）
//
// 订单侧推进统一收口在 finalizePaidPayment：只有流水 PAID 后才允许把订单推到 OPEN 或 CLAIMED；
// 抢单失败按原路退回本次这一笔（paymentId 收窄），不连带同一单其它接单人的保证金。
//
// 金额与角色校验都在 service 层；这里只负责会话、同源、原始体读取与错误形状。

import { createHash } from 'node:crypto';
import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { assertRealnameAllowed } from '../auth/realname.mjs';
import { applyBuyerDeposit, claimOrder, getOrder } from '../orders/service.mjs';
import { isDataError } from '../storage/data-error.mjs';
import {
  gatewaySecretOrThrow,
  paymentProvider,
  paymentProviderConfig,
  signGatewayNotification,
  verifyGatewaySignature,
} from './gateway.mjs';
import {
  confirmPayment,
  createDepositPayment,
  DEPOSIT_MIN_CENTS,
  depositEnabled,
  findPaymentById,
  markGatewayPaymentPaid,
  markGatewayRefundResult,
  normalizeRole,
  paymentSummary,
  settleOrderDeposits,
} from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/payments\/summary$/, handle: handleSummary, public: false },
  { method: 'POST', pattern: /^\/api\/payments\/deposit$/, handle: handleDeposit, public: false },
  { method: 'POST', pattern: /^\/api\/payments\/notify\/([a-z]+)$/, handle: handleNotify, public: true },
  { method: 'POST', pattern: new RegExp(`^/api/payments/${ID}/confirm$`), handle: handleConfirm, public: false },
  { method: 'POST', pattern: new RegExp(`^/api/payments/${ID}/sandbox/pay$`), handle: handleSandboxPay, public: false },
];

async function readRawBody(req, limit = 64 * 1024) {
  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  if (!contentType.startsWith('application/json')) throw new HttpError(415, '请求必须为 application/json');
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, '请求体过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handleSummary(req, res, ctx) {
  const { user } = await requireUser(req);
  const orderId = String(ctx.searchParams.get('orderId') || '').trim();
  const role = normalizeRole(ctx.searchParams.get('role'));
  const summary = await paymentSummary({ orderId, userId: user.id, role });
  return sendJson(res, 200, {
    ok: true,
    ...summary,
    provider: paymentProvider(),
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

// 流水 PAID 之后的订单推进（demo 确认与沙箱/真实回调共用）。
async function finalizePaidPayment({ payment, alreadyPaid }) {
  if (payment.role === 'PROVIDER') {
    // 幂等：重复回调/双击/网络重试时，订单已经是这个人接下的，或保证金快照已挂上这笔流水，
    // 直接返回当前订单，不能再走一遍 claimOrder——否则会撞「已被别人接走」并把保证金误退。
    const current = await getOrder({ orderId: payment.orderId, viewerId: payment.userId }).catch((error) => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    });
    const alreadyMine =
      current &&
      current.providerId === payment.userId &&
      ['CLAIMED', 'IN_PROGRESS', 'COMPLETED'].includes(current.status);
    const slotApplied = Boolean(
      current &&
        current.providerDeposit &&
        current.providerDeposit.paymentId === payment.id &&
        current.providerDeposit.status !== 'UNPAID'
    );
    if (alreadyMine || slotApplied) {
      return { payment, order: current, alreadyPaid };
    }

    try {
      const order = await claimOrder({ orderId: payment.orderId, userId: payment.userId });
      return { payment, order, alreadyPaid };
    } catch (error) {
      // 钱已经记成 PAID，抢单却失败：按「原路退回」处理，保证用户不吃亏。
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

  try {
    const order = await applyBuyerDeposit({ orderId: payment.orderId, userId: payment.userId, paymentId: payment.id });
    return { payment, order, alreadyPaid };
  } catch (error) {
    // 重复回调：订单已走出 PENDING_DEPOSIT（甚至已完成/取消），但保证金快照确认是这笔流水，视为已处理。
    const current = await getOrder({ orderId: payment.orderId, viewerId: payment.userId }).catch(() => null);
    const slot = current && current.buyerDeposit;
    if (slot && slot.paymentId === payment.id && slot.status !== 'UNPAID') {
      return { payment, order: current, alreadyPaid: true };
    }
    throw error;
  }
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
  const finalized = await finalizePaidPayment({ payment, alreadyPaid });
  return sendJson(res, 200, { ok: true, payment: finalized.payment, order: finalized.order, alreadyPaid: finalized.alreadyPaid });
}

// 沙箱/真实回调共用入口：先验签、再解析，再按事件分发（支付入账 / 退款结果），全部幂等。
async function processGatewayNotification(provider, { rawBody, signature, timestamp, now = Date.now() }) {
  const config = paymentProviderConfig();
  if (provider !== 'sandbox') throw new HttpError(404, '未知支付渠道');
  if (config.provider !== provider) throw new HttpError(409, '当前支付渠道未启用该网关回调');
  if (!config.secret) throw new HttpError(503, '支付回调密钥未配置（PAYMENT_WEBHOOK_SECRET）');
  if (!verifyGatewaySignature({ rawBody, signature, timestamp, secret: config.secret, now })) {
    throw new HttpError(401, '回调验签失败或时间戳过期');
  }
  if (!rawBody || rawBody.length > 64 * 1024) throw new HttpError(413, '回调报文过大');
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new HttpError(400, '回调报文不是合法 JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HttpError(400, '回调报文必须是 JSON 对象');
  }
  const event = typeof payload.event === 'string' ? payload.event : '';
  const notifyHash = createHash('sha256').update(rawBody).digest('hex');

  if (event === 'payment.paid') {
    const marked = await markGatewayPaymentPaid({
      provider,
      paymentId: payload.paymentId,
      tradeNo: payload.tradeNo,
      amountCents: payload.amountCents,
      currency: payload.currency,
      method: payload.method || 'SANDBOX',
      notifyHash,
    });
    const finalized = await finalizePaidPayment({ payment: marked.payment, alreadyPaid: marked.alreadyPaid });
    return {
      ignored: false,
      event,
      payment: finalized.payment,
      order: finalized.order,
      alreadyPaid: marked.alreadyPaid,
      refund: null,
    };
  }

  // v42：渠道退款结果回调（refund.succeeded / refund.failed）。金额、币种、渠道与退款单号必须与本地一致。
  if (event === 'refund.succeeded' || event === 'refund.failed') {
    const marked = await markGatewayRefundResult({
      provider,
      refundNo: payload.refundNo,
      state: event === 'refund.succeeded' ? 'SUCCESS' : 'FAILED',
      channelRefundNo: payload.channelRefundNo,
      amountCents: payload.amountCents,
      currency: payload.currency,
      reason: payload.reason,
      retryable: payload.retryable === true,
      notifyHash,
    });
    return {
      ignored: false,
      event,
      payment: marked.payment,
      order: null,
      alreadyPaid: false,
      refund: marked.payment.refund || null,
      already: marked.already,
    };
  }

  return { ignored: true, event, payment: null, order: null, alreadyPaid: false, refund: null };
}

async function handleNotify(req, res, ctx) {
  const provider = ctx.match[1];
  const rawBody = await readRawBody(req);
  const signature = String((req.headers && req.headers['x-payment-signature']) || '').trim();
  const timestamp = String((req.headers && req.headers['x-payment-timestamp']) || '').trim();
  const result = await processGatewayNotification(provider, { rawBody, signature, timestamp });
  return sendJson(res, 200, {
    ok: true,
    code: 'SUCCESS',
    event: result.event || null,
    ignored: result.ignored,
    alreadyPaid: Boolean(result.alreadyPaid),
    already: Boolean(result.already),
    payment: result.payment,
    order: result.order,
    refund: result.refund || null,
  });
}

// 沙箱收银台：仅登录本人、仅 sandbox 渠道，服务端用自己的密钥签发一条与外部回调同格式的报文，
// 再交给 processGatewayNotification 走完整的验签、金额核对、幂等与订单推进（不是绕过回调直接改状态）。
async function handleSandboxPay(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const paymentId = ctx.match[1];
  const config = paymentProviderConfig();
  if (config.provider !== 'sandbox') throw new HttpError(409, '当前支付渠道不是沙箱网关');
  const secret = gatewaySecretOrThrow();
  const payment = findPaymentById(paymentId);
  if (!payment) throw new HttpError(404, '支付单不存在');
  if (payment.userId !== user.id) throw new HttpError(403, '只能支付自己的保证金');
  if ((payment.provider || 'demo') !== 'sandbox') throw new HttpError(409, '这笔支付不是沙箱网关流水');

  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  const body = contentType.startsWith('application/json') ? await readJsonBody(req) : {};
  const rawBody = JSON.stringify({
    event: 'payment.paid',
    paymentId: payment.id,
    tradeNo: payment.gatewayTradeNo,
    amountCents: payment.amountCents,
    currency: 'CNY',
    method: String(body.method || 'WECHAT').toUpperCase().slice(0, 20),
  });
  const timestamp = String(Date.now());
  const signature = signGatewayNotification(rawBody, timestamp, secret);
  const result = await processGatewayNotification('sandbox', { rawBody, signature, timestamp });
  return sendJson(res, 200, {
    ok: true,
    payment: result.payment,
    order: result.order,
    alreadyPaid: Boolean(result.alreadyPaid),
  });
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
