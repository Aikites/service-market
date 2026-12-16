// src/orders/status.mjs —— 打车式抢单订单状态机。
// 正常流转：PENDING_DEPOSIT -> OPEN -> CLAIMED -> IN_PROGRESS -> COMPLETED；
// OPEN/CLAIMED/IN_PROGRESS -> CANCELLED。
// 违约冻结：OPEN/CLAIMED/IN_PROGRESS -> BUYER_BREACH | PROVIDER_BREACH（后台判定，冻结流转）。
// 非法流转由 assertTransition 抛错。
//
// PENDING_DEPOSIT 是「已填单、还没缴发布保证金」的前置状态：
// 只有缴完保证金才会进入 OPEN 出现在大厅；不缴就没人看得到，也不会占接单额度。
// 保证金关闭（DEPOSIT_REQUIRED=0）时发单直接落 OPEN，这个状态不会被写入。
//
// IN_PROGRESS -> CANCELLED 用于「接单人中途退出」与「发单方带原因取消」，
// 是止血死锁的受控出口，其它路径仍必须先取消再删除。
//
// DELETED 是软删除标记：不参与正常流转，只由发单方「删除」写入，列表默认过滤掉。
// 违约与删除都只改状态，不物理移除数据（docs/risk-control.md §0.3）。

export const ORDER_STATUSES = [
  'PENDING_DEPOSIT',
  'OPEN',
  'CLAIMED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
  'BUYER_BREACH',
  'PROVIDER_BREACH',
  'DELETED',
];

// 违约状态：冻结流转，禁止编辑/删除/评价，作为纠纷举证凭证长期保留。
export const BREACH_STATUSES = ['BUYER_BREACH', 'PROVIDER_BREACH'];

export const ORDER_TRANSITIONS = Object.freeze({
  PENDING_DEPOSIT: ['OPEN', 'CANCELLED'],
  OPEN: ['CLAIMED', 'CANCELLED', 'BUYER_BREACH', 'PROVIDER_BREACH'],
  CLAIMED: ['IN_PROGRESS', 'CANCELLED', 'BUYER_BREACH', 'PROVIDER_BREACH'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED', 'BUYER_BREACH', 'PROVIDER_BREACH'],
  COMPLETED: [],
  CANCELLED: [],
  BUYER_BREACH: [],
  PROVIDER_BREACH: [],
  DELETED: [],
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

export function isBreach(status) {
  return BREACH_STATUSES.includes(status);
}
