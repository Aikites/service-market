// src/orders/status.mjs —— 打车式抢单订单状态机。
// OPEN -> CLAIMED -> IN_PROGRESS -> COMPLETED；OPEN/CLAIMED -> CANCELLED。
// 只允许这 6 条边，非法流转由 assertTransition 抛错。

export const ORDER_STATUSES = ['OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'];

export const ORDER_TRANSITIONS = Object.freeze({
  OPEN: ['CLAIMED', 'CANCELLED'],
  CLAIMED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
});

export function canTransition(from, to) {
  return Boolean(ORDER_TRANSITIONS[from] && ORDER_TRANSITIONS[from].includes(to));
}

export function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    const error = new Error(`非法订单状态流转: ${from} -> ${to}`);
    error.code = 'INVALID_TRANSITION';
    throw error;
  }
}

export function isTerminal(status) {
  return ORDER_STATUSES.includes(status) && ORDER_TRANSITIONS[status].length === 0;
}
