// src/payments/channels/sandbox.mjs —— 沙箱网关渠道（v41 支付闭环；v42 起含退款受理）。
//
// 契约见 channels/index.mjs。支付回调仍由 routes.mjs 用 gateway.mjs 的 HMAC 验签进入；
// 渠道退款在本机模拟，不产生真实资金流，用于把「退款任务 → 渠道受理/回调/补查 → 退避重试/转人工」
// 全链路跑通。模拟行为由环境变量控制（仅测试/联调用，生产不配就是 sync）：
//   PAYMENT_SANDBOX_REFUND_MODE=sync（默认）  refund() 同步返回 SUCCESS
//                             pending           refund() 返回 PENDING，等回调；queryRefund() 返回 SUCCESS（模拟丢回调）
//                             retry             前 N 次（PAYMENT_SANDBOX_RETRY_FAILS，默认 1）返回可重试 FAILED，之后 SUCCESS
//                             fatal             返回不可重试 FAILED（模拟「原交易不可退」）
// 渠道退款单号由 refundNo 确定性派生（sbxrf_*），同一退款单重复调用结果一致。

import { createHash } from 'node:crypto';
import { HttpError } from '../../auth/http.mjs';
import {
  gatewayCheckoutUrl,
  newGatewayTradeNo,
  paymentProviderConfig,
  verifyGatewaySignature,
} from '../gateway.mjs';
import { dayRange, inDay, PAID_STATUSES } from '../reconcile.mjs';
import { readStore } from '../store.mjs';

export const name = 'sandbox';
export const gateway = true;

const REFUND_MODES = ['sync', 'pending', 'retry', 'fatal'];

function refundMode() {
  const mode = String(process.env.PAYMENT_SANDBOX_REFUND_MODE || 'sync').trim().toLowerCase();
  return REFUND_MODES.includes(mode) ? mode : 'sync';
}

function channelRefundNoFor(refundNo) {
  return String(refundNo || '').replace(/^rf_/, 'sbxrf_');
}

function retryFails() {
  const parsed = Number(process.env.PAYMENT_SANDBOX_RETRY_FAILS);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 1;
}

export function issueTradeNo() {
  return newGatewayTradeNo('sbx');
}

export function checkoutUrl({ orderId, role }) {
  return gatewayCheckoutUrl({ orderId, role });
}

export async function refund({ refundNo, attempt = 1 } = {}) {
  const mode = refundMode();
  if (mode === 'pending') return { state: 'PENDING', channelRefundNo: null };
  if (mode === 'retry') {
    if (attempt <= retryFails()) {
      return { state: 'FAILED', retryable: true, error: '沙箱模拟渠道超时（可重试）' };
    }
    return { state: 'SUCCESS', channelRefundNo: channelRefundNoFor(refundNo) };
  }
  if (mode === 'fatal') {
    return { state: 'FAILED', retryable: false, error: '沙箱模拟渠道拒绝退款：原交易不可退' };
  }
  return { state: 'SUCCESS', channelRefundNo: channelRefundNoFor(refundNo) };
}

// 回调验签与归一化（v43）：routes.mjs 不再写死 sandbox 的 HMAC/JSON，而是调渠道 verifyNotify。
// 返回 { event, notifyHash, ignored:false, data }；未知事件 { event, ignored:true, data:null }。
// 签名：X-Payment-Timestamp（毫秒）+ X-Payment-Signature = hex(HMAC-SHA256(secret, `${ts}.${rawBody}`))。
export function verifyNotify({ headers = {}, rawBody, now = Date.now() } = {}) {
  const config = paymentProviderConfig();
  if (config.provider !== name) throw new HttpError(409, '当前支付渠道未启用该网关回调');
  if (!config.secret) throw new HttpError(503, '支付回调密钥未配置（PAYMENT_WEBHOOK_SECRET）');
  const lower = {};
  for (const [key, value] of Object.entries(headers || {})) lower[String(key).toLowerCase()] = value;
  const signature = String(lower['x-payment-signature'] || '').trim();
  const timestamp = String(lower['x-payment-timestamp'] || '').trim();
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
    return {
      event,
      notifyHash,
      ignored: false,
      data: {
        paymentId: payload.paymentId,
        tradeNo: payload.tradeNo,
        amountCents: payload.amountCents,
        currency: payload.currency,
        method: payload.method || 'SANDBOX',
      },
    };
  }
  if (event === 'refund.succeeded' || event === 'refund.failed') {
    return {
      event,
      notifyHash,
      ignored: false,
      data: {
        refundNo: payload.refundNo,
        state: event === 'refund.succeeded' ? 'SUCCESS' : 'FAILED',
        channelRefundNo: payload.channelRefundNo,
        amountCents: payload.amountCents,
        currency: payload.currency,
        reason: payload.reason,
        retryable: payload.retryable === true,
      },
    };
  }
  return { event, notifyHash, ignored: true, data: null };
}

// 渠道账单（v43 对账用）：沙箱没有外部账单，直接按本地流水投影出「渠道侧已结算」的 PAY / REFUND 行。
// 只用于跑通对账链路与发现本地快照漂移；真实渠道必须改为调用渠道账单下载/查询接口。
export async function fetchBill({ date } = {}) {
  const range = dayRange(date);
  const { payments = [] } = readStore();
  const rows = [];
  for (const payment of payments) {
    if ((payment.provider || 'demo') !== name) continue;
    if (PAID_STATUSES.includes(payment.status) && inDay(payment.paidAt, range)) {
      rows.push({
        type: 'PAY',
        outTradeNo: payment.gatewayTradeNo || payment.id,
        channelTradeNo: `sbxch_${String(payment.id).replace(/^pay_/, '')}`,
        amountCents: payment.amountCents,
        status: 'SUCCESS',
        channelTime: payment.paidAt,
        feeCents: 0,
      });
    }
    if (payment.refund && payment.refund.status === 'SUCCESS' && inDay(payment.refund.succeededAt, range)) {
      rows.push({
        type: 'REFUND',
        outTradeNo: payment.gatewayTradeNo || payment.id,
        refundNo: payment.refund.no,
        channelRefundNo: payment.refund.channelRefundNo || null,
        amountCents: payment.amountCents,
        status: 'SUCCESS',
        channelTime: payment.refund.succeededAt,
        feeCents: 0,
      });
    }
  }
  rows.sort(
    (a, b) => String(a.channelTime || '').localeCompare(String(b.channelTime || '')) || a.type.localeCompare(b.type) || String(a.outTradeNo).localeCompare(String(b.outTradeNo))
  );
  return rows;
}

export async function queryRefund({ refundNo } = {}) {
  const mode = refundMode();
  if (mode === 'fatal') {
    return { state: 'FAILED', retryable: false, error: '沙箱模拟渠道拒绝退款：原交易不可退' };
  }
  // 受理中的退款在沙箱里视为已到账；真实渠道以退款回调/查询接口实际状态为准。
  return { state: 'SUCCESS', channelRefundNo: channelRefundNoFor(refundNo) };
}
