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

import { gatewayCheckoutUrl, newGatewayTradeNo } from '../gateway.mjs';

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

export async function queryRefund({ refundNo } = {}) {
  const mode = refundMode();
  if (mode === 'fatal') {
    return { state: 'FAILED', retryable: false, error: '沙箱模拟渠道拒绝退款：原交易不可退' };
  }
  // 受理中的退款在沙箱里视为已到账；真实渠道以退款回调/查询接口实际状态为准。
  return { state: 'SUCCESS', channelRefundNo: channelRefundNoFor(refundNo) };
}
