// scripts/migrate-deposits.mjs —— 给「保证金功能上线前」创建的老订单补一份保证金流水。
//
// 背景：v32 起发单/接单都要缴保证金，但库里已有的订单是旧版本建的，没有 deposits 字段。
// 不补的话，演示时老订单会显示「待缴保证金」——可它们明明早就在大厅里跑着，
// 而且已经完成的单子永远等不到那笔退款。
//
// 补的口径（只补历史，不改业务判断）：
//   - 发单方：按订单的 depositCents（没有就按 10 元）补一笔 PAID，paidAt = 订单创建时间；
//   - 接单方：有 providerId 时同样补一笔 PAID（金额 10 元），paidAt = 接单时间；
//   - 订单已完成/已取消：两条流水都补成 REFUNDED（钱早该退了）；
//   - 违约单：责任方 FORFEITED，另一方 REFUNDED；
//   - 已经是 PENDING_DEPOSIT 的单不补——它还没缴，本来就该显示待缴。
//
// 幂等：已有 deposits 的订单直接跳过，可以反复执行。
//
// 用法：
//   node scripts/migrate-deposits.mjs           # 只打印计划，不写
//   node scripts/migrate-deposits.mjs --yes     # 真正写入
//   node scripts/migrate-deposits.mjs --yes --data-dir DIR

import { isAbsolute, join, resolve } from 'node:path';
import { mutateStore as mutateOrders, readStore as readOrders } from '../src/orders/store.mjs';
import { mutateStore as mutatePayments, newPaymentId } from '../src/payments/store.mjs';

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const option = (name, fallback = null) => {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
};

if (hasFlag('--help') || hasFlag('-h')) {
  console.log('用法: node scripts/migrate-deposits.mjs [--yes] [--data-dir <dir>]');
  process.exit(0);
}

const dataDir = option('--data-dir');
if (dataDir) {
  const dir = isAbsolute(dataDir) ? dataDir : resolve(process.cwd(), dataDir);
  for (const [key, file] of [
    ['ORDERS_DATA_FILE', 'orders.json'],
    ['PAYMENTS_DATA_FILE', 'payments.json'],
  ]) {
    process.env[key] = join(dir, file);
  }
}

const MIN_CENTS = 1000;
const SKIP_STATUSES = new Set(['PENDING_DEPOSIT', 'DELETED']);

function timeText(value, fallback) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? value
    : fallback || new Date(0).toISOString();
}

function settleStatus(order, role) {
  if (order.status === 'BUYER_BREACH') return role === 'BUYER' ? 'FORFEITED' : 'REFUNDED';
  if (order.status === 'PROVIDER_BREACH') return role === 'PROVIDER' ? 'FORFEITED' : 'REFUNDED';
  if (order.status === 'CANCELLED') {
    // 中途跑路 → 接单人没收；其余取消（含发单方取消、超时关闭）双方都退。
    if (role === 'PROVIDER' && order.providerAbandoned) return 'FORFEITED';
    return 'REFUNDED';
  }
  if (order.status === 'COMPLETED') return 'REFUNDED';
  return 'PAID';
}

function planFor(order) {
  const at = timeText(order.createdAt);
  const entries = [];

  const buyerAmount = Number(order.depositCents) || MIN_CENTS;
  const buyerStatus = settleStatus(order, 'BUYER');
  entries.push({
    role: 'BUYER',
    amountCents: buyerAmount,
    status: buyerStatus,
    paidAt: at,
    userId: order.buyerId,
  });

  if (order.providerId) {
    const providerStatus = settleStatus(order, 'PROVIDER');
    entries.push({
      role: 'PROVIDER',
      amountCents: MIN_CENTS,
      status: providerStatus,
      paidAt: timeText(order.claimedAt, at),
      userId: order.providerId,
    });
  }
  return entries;
}

const confirmed = hasFlag('--yes');
const orders = readOrders().orders.filter((order) => !SKIP_STATUSES.has(order.status));
const targets = orders.filter((order) => !order.deposits || (!order.deposits.buyer && !order.deposits.provider));

if (!targets.length) {
  console.log('没有需要补保证金流水的老订单。');
  process.exit(0);
}

console.log(`将补 ${targets.length} 张老订单的保证金流水：`);
for (const order of targets.slice(0, 10)) {
  const entries = planFor(order).map((item) => `${item.role}:${item.status}`).join(' / ');
  console.log(`  ${order.id}  ${order.status.padEnd(14)}  ${entries}  ${order.title}`);
}
if (targets.length > 10) console.log(`  … 其余 ${targets.length - 10} 张省略`);

if (!confirmed) {
  console.log('未写入任何文件。确认执行请加 --yes。');
  process.exit(0);
}

const created = [];
for (const order of targets) {
  const entries = planFor(order);
  for (const entry of entries) {
    const paidAt = entry.paidAt;
    const payment = {
      id: newPaymentId(),
      orderId: order.id,
      userId: entry.userId,
      role: entry.role,
      amountCents: entry.amountCents,
      status: entry.status,
      method: 'MIGRATED',
      createdAt: paidAt,
      updatedAt: paidAt,
      expiresAt: null,
      paidAt,
      refundedAt: entry.status === 'REFUNDED' ? paidAt : null,
      forfeitedAt: entry.status === 'FORFEITED' ? paidAt : null,
      settleReason: entry.status === 'PAID' ? null : '历史订单补录',
    };
    created.push(payment);
    order.deposits = order.deposits && typeof order.deposits === 'object' ? order.deposits : {};
    order.deposits[entry.role === 'BUYER' ? 'buyer' : 'provider'] = {
      amountCents: payment.amountCents,
      paymentId: payment.id,
      status: payment.status,
      paidAt: payment.paidAt,
      refundedAt: payment.refundedAt,
      forfeitedAt: payment.forfeitedAt,
    };
  }
  if (entries.length) order.updatedAt = timeText(order.updatedAt, order.createdAt);
}

await mutatePayments((store) => {
  const existing = new Set(store.payments.map((item) => item.id));
  for (const payment of created) {
    if (!existing.has(payment.id)) store.payments.push(payment);
  }
  return created.length;
});

await mutateOrders((store) => {
  const byId = new Map(store.orders.map((order) => [order.id, order]));
  for (const order of targets) {
    const target = byId.get(order.id);
    if (!target) continue;
    target.deposits = order.deposits;
    target.updatedAt = order.updatedAt;
  }
  return targets.length;
});

const byStatus = created.reduce((map, payment) => {
  map[payment.status] = (map[payment.status] || 0) + 1;
  return map;
}, {});
console.log(
  `已补录 ${targets.length} 张订单、${created.length} 笔流水（` +
    Object.entries(byStatus)
      .map(([status, count]) => `${status} ${count}`)
      .join('、') +
    '）。'
);
