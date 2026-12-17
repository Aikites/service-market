// src/payments/channels/index.mjs —— 支付渠道注册表（v42）。
//
// 每个渠道模块导出统一契约：
//   name                     渠道名（与 PAYMENT_PROVIDER / notify/:provider 一致）
//   gateway                  true = 真实/沙箱网关渠道：下单要交易号与收银台，退款走渠道 API、日终要对账
//   issueTradeNo()           仅 gateway：生成我方交易号
//   checkoutUrl({orderId, role})  仅 gateway：收银台/二维码跳转地址
//   refund({ payment, refundNo, attempt, now })   仅 gateway：发起原路退款
//        → { state: 'SUCCESS' | 'PENDING' | 'FAILED', channelRefundNo?, retryable?, error? }
//   queryRefund({ payment, refundNo, now })       仅 gateway：主动查询退款结果（丢回调补偿）
//        → 同上
//   verifyNotify({ headers, rawBody, now })       仅 gateway（v43）：渠道回调验签 + 归一化事件
//        → { event, notifyHash, ignored, data }
//          event=payment.paid      data={ paymentId, tradeNo, amountCents, currency, method }
//          event=refund.succeeded  data={ refundNo, state:'SUCCESS', channelRefundNo?, amountCents, currency }
//          event=refund.failed     data={ refundNo, state:'FAILED', channelRefundNo?, amountCents, currency, reason?, retryable? }
//          未知事件 → { event, ignored:true, data:null }
//   fetchBill({ date })                           仅 gateway（v43）：拉取渠道某日已结算账单行
//        → [{ type:'PAY'|'REFUND', outTradeNo, refundNo?, channelTradeNo?, channelRefundNo?, amountCents(分), status:'SUCCESS', channelTime, feeCents? }]
// 以后接微信支付 V3 / 支付宝：新增 channels/wechat.mjs、channels/alipay.mjs 并在 CHANNELS 注册即可，
// 业务层（service / refund-worker / routes / reconcile）不感知渠道差异。

import { HttpError } from '../../auth/http.mjs';
import * as demo from './demo.mjs';
import * as sandbox from './sandbox.mjs';

export const CHANNELS = { demo, sandbox };

// 取渠道；老流水缺省 provider 或未知值一律回落 demo（不把历史数据当真实渠道去退款）。
export function channelFor(provider) {
  const key = String(provider || 'demo').trim().toLowerCase();
  return CHANNELS[key] || null;
}

export function getChannel(provider) {
  const channel = channelFor(provider);
  if (!channel) throw new HttpError(404, `未知支付渠道：${provider}`);
  return channel;
}

export function isGatewayProvider(provider) {
  const channel = channelFor(provider);
  return Boolean(channel && channel.gateway);
}
