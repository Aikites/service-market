// src/payments/service.mjs —— 保证金业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则：
//   - 发单前要缴「发布保证金」，接单前要缴「接单保证金」，两边都不得低于 10 元；
//   - 金额一律整数分，前端只能决定"多缴"，不能决定"少缴"；
//   - 演示环境没有真实支付网关：PENDING 由「支付完成」按钮直接转 PAID（method=DEMO）；
//   - 保证金在订单完成/取消/超时关闭后原路退回：demo 渠道同步置 REFUNDED；gateway 渠道（sandbox/真实）
//     在流水的 refund 子状态上生成 PENDING 任务，由 refund-worker 调渠道退款接口推进到 SUCCESS/FAILED；
//   - 责任方违约或中途跑路时，其保证金转为 FORFEITED（不退），另一方照退；
//   - 支付流水单独落在 data/payments.json，订单里只存 paymentId + 快照，避免两边各算一套。
//
// 这里不 import orders/service（否则和订单退款钩子形成环）：订单数据的只读取 orders/store。

import { HttpError } from '../auth/http.mjs';
import { readStore as readOrdersStore } from '../orders/store.mjs';
import { channelFor, getChannel } from './channels/index.mjs';
import { newRefundNo, paymentProvider } from './gateway.mjs';
import { mutateStore, newPaymentId, readStore } from './store.mjs';

// 10 元人民币。前端与文案都从这里取，避免三处各写一个数。
export const DEPOSIT_MIN_CENTS = (() => {
  const parsed = Number(process.env.DEPOSIT_MIN_CENTS);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1000;
})();
export const DEPOSIT_MAX_CENTS = 1_000_000; // 单笔保证金上限 ¥10,000
// 待支付流水 30 分钟过期：避免用户反复点「去支付」堆出一串 PENDING。
export const PAYMENT_TTL_MS = 30 * 60 * 1000;
export const ROLES = ['BUYER', 'PROVIDER'];

// 保证金开关：默认开启；测试/巡检用 DEPOSIT_REQUIRED=0 关闭，专门测老交易规则。
// 与 REALNAME_REQUIRED 同一套约定，避免两套开关语义。
export function depositEnabled() {
  const raw = process.env.DEPOSIT_REQUIRED;
  if (raw === undefined || raw === '') return true;
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

export function depositMinYuan() {
  return DEPOSIT_MIN_CENTS / 100;
}

export function normalizeRole(value) {
  const role = String(value || '').trim().toUpperCase();
  if (!ROLES.includes(role)) throw new HttpError(400, 'role 只能是 BUYER 或 PROVIDER');
  return role;
}

// 金额校验是保证金的唯一闸门：低于下限一律 400，不做"静默抬到 10 元"。
// 静默改写会让用户以为只付了 5 元，实际扣了 10 元。
export function normalizeDepositCents(value, fallback = DEPOSIT_MIN_CENTS) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = typeof value === 'string' ? Number(value.trim()) : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new HttpError(400, '保证金金额不合法');
  if (parsed < DEPOSIT_MIN_CENTS) {
    throw new HttpError(400, `保证金不得低于 ${depositMinYuan()} 元`);
  }
  if (parsed > DEPOSIT_MAX_CENTS) {
    throw new HttpError(400, `保证金最多 ${DEPOSIT_MAX_CENTS / 100} 元`);
  }
  return parsed;
}

export function publicPayment(payment) {
  if (!payment) return null;
  return {
    id: payment.id,
    orderId: payment.orderId,
    role: payment.role,
    amountCents: payment.amountCents,
    status: payment.status,
    provider: payment.provider || 'demo',
    gatewayTradeNo: payment.gatewayTradeNo || null,
    checkoutUrl: payment.checkoutUrl || null,
    refundNo: payment.refundNo || null,
    // 渠道退款子状态（仅 gateway 渠道有）：REFUNDED 是业务应退，refund.status 才是资金是否退回。
    refund: payment.refund
      ? {
          status: payment.refund.status,
          no: payment.refund.no,
          channelRefundNo: payment.refund.channelRefundNo || null,
          requestedAt: payment.refund.requestedAt || null,
          succeededAt: payment.refund.succeededAt || null,
          attempts: payment.refund.attempts || 0,
          manual: payment.refund.manual === true,
          error: payment.refund.error || null,
        }
      : null,
    notifyHash: payment.notifyHash || null,
    method: payment.method,
    createdAt: payment.createdAt,
    expiresAt: payment.expiresAt,
    paidAt: payment.paidAt,
    refundedAt: payment.refundedAt,
    forfeitedAt: payment.forfeitedAt,
    settleReason: payment.settleReason,
    userId: payment.userId,
  };
}

function nowIso() {
  return new Date().toISOString();
}

function findOrder(orderId) {
  const order = readOrdersStore().orders.find((item) => item.id === orderId);
  if (!order || order.status === 'DELETED') throw new HttpError(404, '订单不存在');
  return order;
}

function expired(payment, now = Date.now()) {
  if (!payment || payment.status !== 'PENDING') return false;
  const at = payment.expiresAt ? Date.parse(payment.expiresAt) : NaN;
  return Number.isFinite(at) && at <= now;
}

function paidSlot(order, role) {
  const key = role === 'BUYER' ? 'buyer' : 'provider';
  return order && order.deposits ? order.deposits[key] || null : null;
}

// 为某一单创建（或复用）待支付流水。
// 复用很关键：用户点两次「去支付」应该回到同一笔，而不是堆出两笔 PENDING。
export async function createDepositPayment({ orderId, userId, role, amountCents } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  if (!depositEnabled()) throw new HttpError(400, '当前环境未开启保证金');
  const cleanRole = normalizeRole(role);
  const order = findOrder(orderId);

  if (cleanRole === 'BUYER') {
    if (order.buyerId !== userId) throw new HttpError(403, '只有发单方可以缴纳发布保证金');
    if (order.status !== 'PENDING_DEPOSIT' && order.status !== 'OPEN') {
      throw new HttpError(409, '订单当前状态不需要缴纳保证金');
    }
    if (paidSlot(order, 'BUYER') && paidSlot(order, 'BUYER').status === 'PAID') {
      throw new HttpError(409, '发布保证金已缴纳，无需重复支付');
    }
  } else {
    if (order.buyerId === userId) throw new HttpError(403, '不能接自己的单');
    if (order.status !== 'OPEN') throw new HttpError(409, '订单已被接走或已关闭');
    if (paidSlot(order, 'PROVIDER') && paidSlot(order, 'PROVIDER').status === 'PAID') {
      throw new HttpError(409, '接单保证金已缴纳，无需重复支付');
    }
  }

  const fallback = cleanRole === 'BUYER' ? order.depositCents || DEPOSIT_MIN_CENTS : DEPOSIT_MIN_CENTS;
  const amount = normalizeDepositCents(amountCents, fallback);
  const provider = paymentProvider();
  const channel = getChannel(provider);
  const gatewayTradeNo = channel.gateway ? channel.issueTradeNo() : null;
  const checkoutUrl = channel.gateway ? channel.checkoutUrl({ orderId, role: cleanRole }) : null;

  return mutateStore((store) => {
    const now = nowIso();
    const existing = store.payments.find(
      (item) =>
        item.orderId === orderId &&
        item.userId === userId &&
        item.role === cleanRole &&
        item.status === 'PENDING' &&
        !expired(item) &&
        (item.provider || 'demo') === provider
    );
    if (existing) {
      existing.amountCents = amount;
      existing.updatedAt = now;
      existing.expiresAt = new Date(Date.now() + PAYMENT_TTL_MS).toISOString();
      if (channel.gateway && !existing.gatewayTradeNo) existing.gatewayTradeNo = gatewayTradeNo;
      if (channel.gateway) existing.checkoutUrl = checkoutUrl;
      return { payment: publicPayment(existing), reused: true };
    }
    // 过期的旧流水标记掉，别让它一直挂在 PENDING 里。
    for (const item of store.payments) {
      if (item.orderId === orderId && item.userId === userId && item.role === cleanRole && expired(item)) {
        item.status = 'EXPIRED';
        item.updatedAt = now;
      }
    }
    const payment = {
      id: newPaymentId(),
      orderId,
      userId,
      role: cleanRole,
      amountCents: amount,
      status: 'PENDING',
      provider,
      gatewayTradeNo,
      checkoutUrl,
      notifyHash: null,
      refund: null,
      refundNo: null,
      method: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(Date.now() + PAYMENT_TTL_MS).toISOString(),
      paidAt: null,
      refundedAt: null,
      forfeitedAt: null,
      settleReason: null,
    };
    store.payments.push(payment);
    return { payment: publicPayment(payment), reused: false };
  });
}

// 「支付完成」：演示环境直接把流水置为 PAID。
// 幂等——重复点击返回同一笔已支付流水，不会重复记账。
export async function confirmPayment({ paymentId, userId, method = 'DEMO' } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  const id = String(paymentId || '').trim();
  if (!/^pay_[A-Za-z0-9_-]{4,60}$/.test(id)) throw new HttpError(400, '支付单号不合法');

  return mutateStore((store) => {
    const payment = store.payments.find((item) => item.id === id);
    if (!payment) throw new HttpError(404, '支付单不存在');
    if (payment.userId !== userId) throw new HttpError(403, '只能支付自己的保证金');
    if ((payment.provider || 'demo') !== 'demo') {
      throw new HttpError(409, '该笔保证金需通过支付渠道收银台完成支付，不能直接确认');
    }
    if (payment.status === 'PAID') return { payment: publicPayment(payment), alreadyPaid: true };
    if (payment.status !== 'PENDING') {
      throw new HttpError(409, '这笔保证金已结束，不能再次支付');
    }
    if (expired(payment)) {
      payment.status = 'EXPIRED';
      payment.updatedAt = nowIso();
      throw new HttpError(409, '支付超时，请重新发起');
    }
    if (payment.amountCents < DEPOSIT_MIN_CENTS) {
      throw new HttpError(409, `保证金不得低于 ${depositMinYuan()} 元`);
    }
    const now = nowIso();
    payment.status = 'PAID';
    payment.method = String(method || 'DEMO').slice(0, 20);
    payment.paidAt = now;
    payment.updatedAt = now;
    return { payment: publicPayment(payment), alreadyPaid: false };
  });
}

// 网关回调落账：只接受与本地流水完全一致的渠道、交易号、金额与币种。
// 幂等——同一笔重复回调（或回调重试）直接返回已支付，不重复记账。
export async function markGatewayPaymentPaid({
  provider,
  paymentId,
  tradeNo,
  amountCents,
  currency = 'CNY',
  method = 'SANDBOX',
  notifyHash = null,
} = {}) {
  const cleanProvider = String(provider || '').trim().toLowerCase();
  const channel = channelFor(cleanProvider);
  if (!channel || !channel.gateway) throw new HttpError(404, '未知支付渠道');
  const id = String(paymentId || '').trim();
  if (!/^pay_[A-Za-z0-9_-]{4,60}$/.test(id)) throw new HttpError(400, '支付单号不合法');
  if (String(currency || '').toUpperCase() !== 'CNY') throw new HttpError(409, '回调币种与本地流水不一致');
  const paidAmount = Number(amountCents);
  if (!Number.isSafeInteger(paidAmount) || paidAmount <= 0) throw new HttpError(400, '回调金额不合法');

  return mutateStore((store) => {
    const payment = store.payments.find((item) => item.id === id);
    if (!payment) throw new HttpError(404, '支付单不存在');
    if ((payment.provider || 'demo') !== cleanProvider) throw new HttpError(409, '支付渠道与本地流水不一致');
    if (paidAmount !== payment.amountCents) throw new HttpError(409, '回调金额与本地流水不一致');
    const cleanTradeNo = String(tradeNo || '').trim();
    if (!cleanTradeNo || (payment.gatewayTradeNo && payment.gatewayTradeNo !== cleanTradeNo)) {
      throw new HttpError(409, '回调交易号与本地流水不一致');
    }
    if (payment.status === 'PAID' || payment.status === 'REFUNDED' || payment.status === 'FORFEITED') {
      return { payment: publicPayment(payment), alreadyPaid: true };
    }
    if (payment.status === 'EXPIRED') throw new HttpError(409, '支付流水已过期，不能入账');
    if (payment.status !== 'PENDING') throw new HttpError(409, '支付流水状态不允许入账');
    if (expired(payment)) {
      throw new HttpError(409, '支付流水已超过支付时限，请重新发起');
    }
    const now = nowIso();
    payment.status = 'PAID';
    payment.method = String(method || 'SANDBOX').trim().toUpperCase().slice(0, 20) || 'SANDBOX';
    payment.gatewayTradeNo = cleanTradeNo;
    payment.notifyHash = typeof notifyHash === 'string' && notifyHash ? notifyHash.slice(0, 64) : null;
    payment.paidAt = now;
    payment.updatedAt = now;
    return { payment: publicPayment(payment), alreadyPaid: false };
  });
}

// 渠道退款结果落账（回调/主动查询共用）：按 refund.no 找到流水，校验渠道、金额、币种一致才改 refund 子状态。
// 幂等：已 SUCCESS 的退款再收到任何结果都直接返回成功（不回退、不重复退）。
export async function markGatewayRefundResult({
  provider,
  refundNo,
  state,
  channelRefundNo = null,
  amountCents = null,
  currency = null,
  reason = null,
  retryable = false,
  notifyHash = null,
} = {}) {
  const channel = getChannel(provider);
  if (!channel.gateway) throw new HttpError(404, '未知支付渠道');
  const cleanState = state === 'SUCCESS' ? 'SUCCESS' : state === 'FAILED' ? 'FAILED' : null;
  if (!cleanState) throw new HttpError(400, '退款结果状态不合法');
  const no = String(refundNo || '').trim();
  if (!/^rf_[A-Za-z0-9_]{1,60}$/.test(no)) throw new HttpError(400, '退款单号不合法');
  if (currency !== null && currency !== undefined && String(currency).toUpperCase() !== 'CNY') {
    throw new HttpError(409, '回调币种与本地流水不一致');
  }
  let notifiedAmount = null;
  if (amountCents !== null && amountCents !== undefined) {
    notifiedAmount = Number(amountCents);
    if (!Number.isSafeInteger(notifiedAmount) || notifiedAmount <= 0) throw new HttpError(400, '回调金额不合法');
  }

  return mutateStore((store) => {
    const payment = store.payments.find((item) => item.refund && item.refund.no === no);
    if (!payment) throw new HttpError(404, '退款任务不存在');
    if ((payment.provider || 'demo') !== channel.name) throw new HttpError(409, '支付渠道与本地流水不一致');
    if (notifiedAmount !== null && notifiedAmount !== payment.amountCents) {
      throw new HttpError(409, '回调金额与本地流水不一致');
    }
    const refund = payment.refund;
    if (refund.status === 'SUCCESS') {
      return { payment: publicPayment(payment), already: true, refundState: refund.status };
    }
    const now = nowIso();
    const hash = typeof notifyHash === 'string' && notifyHash ? notifyHash.slice(0, 64) : null;
    if (cleanState === 'SUCCESS') {
      refund.status = 'SUCCESS';
      refund.succeededAt = now;
      refund.channelRefundNo =
        typeof channelRefundNo === 'string' && channelRefundNo
          ? channelRefundNo.slice(0, 80)
          : refund.channelRefundNo || null;
      refund.error = null;
      refund.manual = false;
      refund.nextTryAt = null;
      if (hash) refund.notifyHash = hash;
    } else {
      refund.status = 'FAILED';
      refund.error = typeof reason === 'string' && reason ? reason.slice(0, 200) : '渠道退款失败';
      const willRetry = retryable === true;
      refund.manual = !willRetry;
      refund.nextTryAt = willRetry ? now : null;
      if (hash) refund.notifyHash = hash;
    }
    payment.updatedAt = now;
    return { payment: publicPayment(payment), already: false, refundState: refund.status };
  });
}

export function findPaidDeposit({ orderId, userId, role } = {}) {
  const cleanRole = String(role || '').toUpperCase();
  const payment = readStore().payments.find(
    (item) =>
      item.orderId === orderId &&
      item.userId === userId &&
      item.role === cleanRole &&
      item.status === 'PAID'
  );
  return payment || null;
}

export function findPaymentById(paymentId) {
  return readStore().payments.find((item) => item.id === paymentId) || null;
}

// 订单侧结算：把这一单的保证金流水按角色退款或没收。
// roles 指定退给谁，forfeitRoles 指定没收谁；两边可以同时给（一方退、一方没收）。
// paymentId / userId 是可选的收窄条件：抢单失败只退「本次那一笔」，封禁释放只退「那个人那一笔」，
// 否则同一单里其他人的 PAID 流水会被连带退掉（同一单可能有多笔接单人保证金）。
// 返回更新后的流水快照，订单里只镜像状态，不重复算钱。
export async function settleOrderDeposits({
  orderId,
  roles = ['BUYER', 'PROVIDER'],
  forfeitRoles = [],
  reason = null,
  paymentId = null,
  userId = null,
} = {}) {
  const refundSet = new Set(roles);
  const forfeitSet = new Set(forfeitRoles);
  if (!refundSet.size && !forfeitSet.size) return [];

  return mutateStore((store) => {
    const now = nowIso();
    const updated = [];
    for (const payment of store.payments) {
      if (payment.orderId !== orderId) continue;
      if (paymentId && payment.id !== paymentId) continue;
      if (userId && payment.userId !== userId) continue;
      const isRefund = refundSet.has(payment.role) && payment.status === 'PAID';
      const isForfeit = forfeitSet.has(payment.role) && payment.status === 'PAID';
      if (!isRefund && !isForfeit) continue;
      payment.status = isForfeit ? 'FORFEITED' : 'REFUNDED';
      payment.settleReason = reason ? String(reason).slice(0, 120) : null;
      payment.updatedAt = now;
      if (isForfeit) payment.forfeitedAt = now;
      else {
        payment.refundedAt = now;
        // gateway 渠道（sandbox/真实）：业务上已判定应退，同时生成渠道退款任务（PENDING），
        // 由 refund-worker 调渠道退款接口推进到 SUCCESS/FAILED；本函数不再伪造退款成功。
        const channel = channelFor(payment.provider || 'demo');
        if (channel && channel.gateway && !payment.refund) {
          const no = payment.refundNo && /^rf_/.test(payment.refundNo) ? payment.refundNo : newRefundNo();
          payment.refund = {
            status: 'PENDING',
            no,
            requestedAt: now,
            succeededAt: null,
            channelRefundNo: null,
            attempts: 0,
            queries: 0,
            lastAttemptAt: null,
            nextTryAt: now,
            error: null,
            manual: false,
            notifyHash: null,
          };
          payment.refundNo = no;
        }
      }
      updated.push(publicPayment(payment));
    }
    return updated;
  });
}

// 支付页 / 订单页的汇总：订单需要缴多少、我已经缴了什么。
export async function paymentSummary({ orderId, userId, role } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  const cleanRole = normalizeRole(role);
  const order = findOrder(orderId);
  if (cleanRole === 'BUYER' && order.buyerId !== userId) {
    throw new HttpError(403, '只有发单方可以缴纳发布保证金');
  }
  if (cleanRole === 'PROVIDER' && order.buyerId === userId) {
    throw new HttpError(403, '不能接自己的单');
  }

  const mine = readStore()
    .payments.filter((item) => item.orderId === orderId && item.userId === userId && item.role === cleanRole)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const active = mine.find((item) => item.status === 'PENDING' || item.status === 'PAID') || mine[0] || null;
  const slot = paidSlot(order, cleanRole);

  return {
    minCents: DEPOSIT_MIN_CENTS,
    maxCents: DEPOSIT_MAX_CENTS,
    enabled: depositEnabled(),
    role: cleanRole,
    requiredCents: cleanRole === 'BUYER' ? order.depositCents || DEPOSIT_MIN_CENTS : DEPOSIT_MIN_CENTS,
    deposit: slot
      ? {
          amountCents: slot.amountCents,
          status: slot.status,
          paidAt: slot.paidAt || null,
          refundedAt: slot.refundedAt || null,
        }
      : null,
    payment: publicPayment(active),
    order: {
      id: order.id,
      title: order.title,
      status: order.status,
      priceCents: order.priceCents,
      buyerId: order.buyerId,
      providerId: order.providerId || null,
      createdAt: order.createdAt,
    },
  };
}
