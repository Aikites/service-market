// src/payments/gateway.mjs —— 支付渠道适配与回调验签（v41）。
//
// 两种渠道：
//   - demo（默认）：站内演示流程，POST /api/payments/:id/confirm 直接置 PAID，method=DEMO/所选方式；
//   - sandbox：沙箱网关闭环，下单生成 gatewayTradeNo，支付必须经回调（HMAC-SHA256 验签）才置 PAID；
//     沙箱收银台由 POST /api/payments/:id/sandbox/pay 模拟网关发回调，真实网关接入时由外部
//     POST /api/payments/notify/:provider 按同一验签/幂等口径进入（见 docs/payment-gateway-plan.md）。
//
// 回调签名口径：X-Payment-Timestamp（毫秒）+ X-Payment-Signature = hex(HMAC-SHA256(secret, `${ts}.${rawBody}`))。
// 时间戳容忍 5 分钟，防重放；密钥只放环境变量（PAYMENT_WEBHOOK_SECRET），不进仓库与日志。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../auth/http.mjs';

export const PAYMENT_PROVIDERS = ['demo', 'sandbox'];
export const GATEWAY_SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

export function paymentProviderConfig(env = process.env) {
  const raw = typeof env.PAYMENT_PROVIDER === 'string' ? env.PAYMENT_PROVIDER.trim().toLowerCase() : '';
  const provider = raw || 'demo';
  if (!PAYMENT_PROVIDERS.includes(provider)) {
    throw new HttpError(503, `支付渠道配置不支持：${provider}（可选 demo / sandbox）`);
  }
  const secret =
    typeof env.PAYMENT_WEBHOOK_SECRET === 'string' && env.PAYMENT_WEBHOOK_SECRET.trim()
      ? env.PAYMENT_WEBHOOK_SECRET.trim()
      : provider === 'sandbox' && env.NODE_ENV !== 'production'
        ? 'sandbox-dev-secret'
        : '';
  return { provider, secret };
}

export function paymentProvider() {
  return paymentProviderConfig().provider;
}

export function gatewaySecretOrThrow(env = process.env) {
  const config = paymentProviderConfig(env);
  if (!config.secret) throw new HttpError(503, '支付回调密钥未配置（PAYMENT_WEBHOOK_SECRET）');
  return config.secret;
}

export function newGatewayTradeNo(prefix = 'sbx') {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

// 退款单号（v42）：我方生成的 out_refund_no，同时是渠道退款的幂等键。
// 退款任务首次生成后不再变化，重试/补查都复用同一个号。
export function newRefundNo() {
  return `rf_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

export function gatewayCheckoutUrl({ orderId, role }) {
  return `/pay?order=${encodeURIComponent(orderId)}&role=${encodeURIComponent(role)}&gateway=sandbox`;
}

export function signGatewayNotification(rawBody, timestamp, secret) {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export function verifyGatewaySignature({
  rawBody,
  signature,
  timestamp,
  secret,
  now = Date.now(),
  toleranceMs = GATEWAY_SIGNATURE_TOLERANCE_MS,
} = {}) {
  if (typeof secret !== 'string' || !secret) return false;
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > toleranceMs) return false;
  const expected = signGatewayNotification(String(rawBody), String(timestamp), secret);
  const left = Buffer.from(signature, 'hex');
  const right = Buffer.from(expected, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}
