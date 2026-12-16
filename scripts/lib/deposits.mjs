// scripts/lib/deposits.mjs —— 种子脚本共用的「把保证金缴掉」小工具。
//
// 演示数据必须走和真实用户一样的链路：发单 -> 缴发布保证金 -> 进大厅 -> 缴接单保证金 -> 接单。
// 种子脚本如果直接把订单状态写成 OPEN，演示页上就会出现「待缴保证金 0 元」的假单，
// 后面接单还会被 402 拦住。所以这里把缴款动作封装成幂等的两步。
//
// 幂等：订单已经不在 PENDING_DEPOSIT / 已缴过的，直接返回最新订单，不重复下单。

import { readStore as readOrders } from '../../src/orders/store.mjs';
import { applyBuyerDeposit, claimOrder } from '../../src/orders/service.mjs';
import {
  confirmPayment,
  createDepositPayment,
  depositEnabled,
  findPaidDeposit,
} from '../../src/payments/service.mjs';

function latestOrder(orderId) {
  return readOrders().orders.find((order) => order.id === orderId) || null;
}

function isConflict(error) {
  return error && error.status === 409;
}

// 发单方：PENDING_DEPOSIT -> OPEN。已缴过就跳过。
export async function ensureBuyerDeposit({ orderId, userId }) {
  if (!depositEnabled()) return latestOrder(orderId);
  const order = latestOrder(orderId);
  if (!order) return null;
  if (order.status !== 'PENDING_DEPOSIT') return order;
  if (order.deposits && order.deposits.buyer && order.deposits.buyer.status === 'PAID') return order;

  try {
    const { payment } = await createDepositPayment({
      orderId,
      userId,
      role: 'BUYER',
      amountCents: order.depositCents,
    });
    const paid = await confirmPayment({ paymentId: payment.id, userId });
    return await applyBuyerDeposit({ orderId, userId, paymentId: paid.payment.id });
  } catch (error) {
    if (isConflict(error)) return latestOrder(orderId);
    throw error;
  }
}

// 接单方：先缴接单保证金，再抢单。已缴过则只补抢单。
export async function ensureProviderDeposit({ orderId, userId }) {
  if (!depositEnabled()) return latestOrder(orderId);
  const order = latestOrder(orderId);
  if (!order) return null;
  if (order.status !== 'OPEN') return order;

  if (!findPaidDeposit({ orderId, userId, role: 'PROVIDER' })) {
    try {
      const { payment } = await createDepositPayment({ orderId, userId, role: 'PROVIDER' });
      await confirmPayment({ paymentId: payment.id, userId });
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }
  return latestOrder(orderId);
}

// 一步到位：缴接单保证金 + 抢单。抢单失败（被别人抢先）直接抛出，让种子脚本决定怎么记。
export async function claimWithDeposit({ orderId, userId }) {
  await ensureProviderDeposit({ orderId, userId });
  return claimOrder({ orderId, userId });
}
