// src/payments/admin.mjs —— 管理台保证金/退款流水视图（v43）。
//
// 只读整理与统计；重推动作在 admin/routes.mjs（重置退款任务后立即跑一轮 refund-worker）。
// 不返回任何会话/口令信息；用户只给昵称，订单只给标题。

import { publicPayment } from './service.mjs';

export const ADMIN_PAYMENT_STATUSES = ['PENDING', 'PAID', 'REFUNDED', 'FORFEITED', 'EXPIRED'];
export const ADMIN_REFUND_FILTERS = ['ALL', 'PENDING', 'SUCCESS', 'FAILED', 'MANUAL'];

export function collectPaymentStats(payments = []) {
  const stats = {
    total: payments.length,
    pending: 0,
    paid: 0,
    refunded: 0,
    forfeited: 0,
    expired: 0,
    refundPending: 0,
    refundSuccess: 0,
    refundFailed: 0,
    refundManual: 0,
  };
  for (const payment of payments) {
    const key = String(payment && payment.status ? payment.status : '').toLowerCase();
    if (key in stats) stats[key] += 1;
    const refund = payment && payment.refund;
    if (refund) {
      if (refund.status === 'PENDING') stats.refundPending += 1;
      else if (refund.status === 'SUCCESS') stats.refundSuccess += 1;
      else if (refund.status === 'FAILED') stats.refundFailed += 1;
      if (refund.manual === true && refund.status !== 'SUCCESS') stats.refundManual += 1;
    }
  }
  return stats;
}

export function listAdminPayments({
  payments = [],
  users = [],
  orders = [],
  status = 'ALL',
  refund = 'ALL',
  limit = 100,
  offset = 0,
} = {}) {
  const cleanStatus = String(status || 'ALL').trim().toUpperCase();
  const cleanRefund = String(refund || 'ALL').trim().toUpperCase();
  const statusFilter = ADMIN_PAYMENT_STATUSES.includes(cleanStatus) ? cleanStatus : 'ALL';
  const refundFilter = ADMIN_REFUND_FILTERS.includes(cleanRefund) ? cleanRefund : 'ALL';

  let filtered = payments.filter((payment) => {
    if (statusFilter !== 'ALL' && payment.status !== statusFilter) return false;
    if (refundFilter === 'ALL') return true;
    const item = payment.refund;
    if (!item) return false;
    if (refundFilter === 'MANUAL') return item.manual === true && item.status !== 'SUCCESS';
    return item.status === refundFilter;
  });
  filtered = filtered.sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
  );

  const names = new Map(users.map((user) => [user.id, user.name || user.email || user.id]));
  const titles = new Map(orders.map((order) => [order.id, order.title || null]));
  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit).map((payment) => {
    const base = publicPayment(payment);
    return {
      ...base,
      orderTitle: titles.get(payment.orderId) || null,
      userName: names.get(payment.userId) || null,
      refund: payment.refund
        ? {
            ...base.refund,
            queries: payment.refund.queries || 0,
            nextTryAt: payment.refund.nextTryAt || null,
            lastAttemptAt: payment.refund.lastAttemptAt || null,
          }
        : null,
    };
  });
  return {
    total,
    items: page,
    hasMore: offset + page.length < total,
    stats: collectPaymentStats(payments),
    status: statusFilter,
    refund: refundFilter,
  };
}
