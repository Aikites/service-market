// src/payments/channels/demo.mjs —— 站内演示渠道（默认）。
//
// 不接真实网关：下单不生成交易号/收银台地址，支付由 POST /api/payments/:id/confirm 直接置 PAID；
// 订单结算时同步把流水置 REFUNDED，不产生渠道退款任务（最多落一个 refundNo 兼容字段，不写 refund 子状态）。

export const name = 'demo';
export const gateway = false;
