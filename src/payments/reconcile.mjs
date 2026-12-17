// src/payments/reconcile.mjs —— 渠道账单日终对账（v43，v42 第二步）。
//
// 三方比对（金额一律整数分）：
//   1. 渠道账单（channels/<provider>.fetchBill 或 --bill-file）→ 只取 status=SUCCESS 的 PAY / REFUND 行；
//   2. 本地支付流水 data/payments.json（渠道/金额/状态/入账日期）；
//   3. 订单保证金快照 data/orders.json 的 deposits.buyer/provider（paymentId/状态/金额）。
//
// 差异分类：
//   - only_channel     渠道有、本地无（长款/漏回调/掉单）
//   - only_local       本地有、渠道无（短款/本地口径与渠道账单不一致）
//   - amount_mismatch  同一交易号或退款单号的金额（分）不一致
//   - status_mismatch  渠道已成功但本地状态不是已入账，或成功/入账日期（北京时间自然日）不一致
//   - duplicate_trade  渠道账单里同一交易号/退款单号出现多条
//   - snapshot_drift   订单保证金快照与本地流水不一致（只有 paymentId 对得上时可用 --fix-snapshots 修复）
//
// 日期口径：--date YYYY-MM-DD 按北京时间（UTC+8）自然日 [00:00, 次日 00:00)。本模块纯函数，不读写文件。

export const DAY_OFFSET_MS = 8 * 3600 * 1000;
export const PAID_STATUSES = ['PAID', 'REFUNDED', 'FORFEITED'];
export const DIFF_TYPES = ['only_channel', 'only_local', 'amount_mismatch', 'status_mismatch', 'duplicate_trade', 'snapshot_drift'];

export function dayRange(date) {
  const text = String(date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`日期不合法：${date}（应为 YYYY-MM-DD）`);
  const startMs = Date.parse(`${text}T00:00:00+08:00`);
  if (!Number.isFinite(startMs) || new Date(startMs + DAY_OFFSET_MS).toISOString().slice(0, 10) !== text) {
    throw new Error(`日期不合法：${date}（应为 YYYY-MM-DD）`);
  }
  return { date: text, startMs, endMs: startMs + 24 * 3600 * 1000 };
}

export function dayKeyOf(iso) {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + DAY_OFFSET_MS).toISOString().slice(0, 10);
}

export function inDay(iso, range) {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) && ms >= range.startMs && ms < range.endMs;
}

function cleanText(value, max = 120) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

// 归一化渠道账单行。格式错误直接抛（CLI 退出码 2）；非 SUCCESS 的受理中/失败行不参与已结算对账。
export function normalizeBillRows(rawRows) {
  if (!Array.isArray(rawRows)) throw new Error('渠道账单格式应为行数组（[{ type, outTradeNo, ... }]）');
  const rows = [];
  rawRows.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`账单第 ${index + 1} 行必须是对象`);
    const type = String(raw.type || '').trim().toUpperCase();
    if (type !== 'PAY' && type !== 'REFUND') throw new Error(`账单第 ${index + 1} 行 type 只能是 PAY 或 REFUND`);
    const status = String(raw.status || 'SUCCESS').trim().toUpperCase();
    if (status !== 'SUCCESS') return;
    const outTradeNo = cleanText(raw.outTradeNo, 80);
    if (!outTradeNo) throw new Error(`账单第 ${index + 1} 行缺少 outTradeNo`);
    const amountCents = Number(raw.amountCents);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new Error(`账单第 ${index + 1} 行 amountCents 必须是正整数（单位：分）`);
    }
    const refundNo = type === 'REFUND' ? cleanText(raw.refundNo, 80) : null;
    if (type === 'REFUND' && (!refundNo || !/^rf_[A-Za-z0-9_]{1,60}$/.test(refundNo))) {
      throw new Error(`账单第 ${index + 1} 行（REFUND）缺少合法 refundNo`);
    }
    rows.push({
      type,
      outTradeNo,
      refundNo,
      channelTradeNo: cleanText(raw.channelTradeNo, 80),
      channelRefundNo: cleanText(raw.channelRefundNo, 80),
      amountCents,
      currency: String(raw.currency || 'CNY').trim().toUpperCase() || 'CNY',
      status: 'SUCCESS',
      channelTime: typeof raw.channelTime === 'string' ? raw.channelTime : null,
      feeCents: Number.isSafeInteger(Number(raw.feeCents)) ? Number(raw.feeCents) : 0,
    });
  });
  return rows;
}

function groupRows(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!Array.isArray(groups.get(key))) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

// 渠道账单 ↔ 本地流水（单渠道）。
export function reconcileProvider({ provider, payments = [], billRows = [], date }) {
  const range = dayRange(date);
  const rows = normalizeBillRows(billRows);
  const diffs = [];
  const matched = { pay: 0, refund: 0 };
  const consumedPayments = new Set();
  const consumedRefunds = new Set();

  const local = payments.filter((payment) => (payment.provider || 'demo') === provider);
  const byTradeNo = new Map();
  const byRefundNo = new Map();
  for (const payment of local) {
    if (payment.gatewayTradeNo) {
      if (!Array.isArray(byTradeNo.get(payment.gatewayTradeNo))) byTradeNo.set(payment.gatewayTradeNo, []);
      byTradeNo.get(payment.gatewayTradeNo).push(payment);
    }
    if (payment.refund && payment.refund.no) byRefundNo.set(payment.refund.no, payment);
  }

  const payRows = rows.filter((row) => row.type === 'PAY');
  const refundRows = rows.filter((row) => row.type === 'REFUND');

  for (const [key, group] of groupRows(payRows, (row) => row.outTradeNo)) {
    if (group.length > 1) {
      diffs.push({
        type: 'duplicate_trade',
        provider,
        key,
        side: 'channel',
        message: `渠道账单里交易号 ${key} 出现 ${group.length} 条 PAY 记录`,
        count: group.length,
      });
    }
    const row = group[0];
    const locals = byTradeNo.get(key) || [];
    if (locals.length > 1) {
      diffs.push({
        type: 'duplicate_trade',
        provider,
        key,
        side: 'local',
        message: `本地流水里交易号 ${key} 对应 ${locals.length} 笔支付`,
        count: locals.length,
      });
    }
    const payment = locals[0];
    if (!payment) {
      diffs.push({
        type: 'only_channel',
        provider,
        key,
        side: 'channel',
        message: `渠道账单有支付成功记录 ${key}（${row.amountCents} 分），本地没有对应流水`,
        channel: { amountCents: row.amountCents, channelTime: row.channelTime },
      });
      continue;
    }
    consumedPayments.add(payment.id);
    if (!PAID_STATUSES.includes(payment.status)) {
      diffs.push({
        type: 'status_mismatch',
        provider,
        key,
        side: 'channel',
        message: `渠道已支付成功（${key}），本地流水 ${payment.id} 状态为 ${payment.status}`,
        local: { paymentId: payment.id, status: payment.status },
        channel: { status: 'SUCCESS', amountCents: row.amountCents },
      });
      continue;
    }
    if (payment.amountCents !== row.amountCents) {
      diffs.push({
        type: 'amount_mismatch',
        provider,
        key,
        side: 'channel',
        message: `支付 ${key} 金额不一致：渠道 ${row.amountCents} 分，本地 ${payment.amountCents} 分`,
        local: { paymentId: payment.id, amountCents: payment.amountCents },
        channel: { amountCents: row.amountCents },
      });
      continue;
    }
    if (dayKeyOf(payment.paidAt) !== range.date) {
      diffs.push({
        type: 'status_mismatch',
        provider,
        key,
        side: 'channel',
        message: `支付 ${key} 渠道账单日期 ${range.date} 与本地入账日期 ${dayKeyOf(payment.paidAt) || '(无)'} 不一致`,
        local: { paymentId: payment.id, paidAt: payment.paidAt || null },
        channel: { channelTime: row.channelTime || null },
      });
      continue;
    }
    matched.pay += 1;
  }

  for (const [key, group] of groupRows(refundRows, (row) => row.refundNo)) {
    if (group.length > 1) {
      diffs.push({
        type: 'duplicate_trade',
        provider,
        key,
        side: 'channel',
        message: `渠道账单里退款单号 ${key} 出现 ${group.length} 条 REFUND 记录`,
        count: group.length,
      });
    }
    const row = group[0];
    const payment = byRefundNo.get(key);
    if (!payment) {
      diffs.push({
        type: 'only_channel',
        provider,
        key,
        side: 'channel',
        message: `渠道账单有退款成功记录 ${key}（${row.amountCents} 分），本地没有对应退款任务`,
        channel: { amountCents: row.amountCents, channelTime: row.channelTime },
      });
      continue;
    }
    consumedRefunds.add(key);
    const refund = payment.refund;
    if (refund.status !== 'SUCCESS') {
      diffs.push({
        type: 'status_mismatch',
        provider,
        key,
        side: 'channel',
        message: `渠道退款已成功（${key}），本地退款状态为 ${refund.status}`,
        local: { paymentId: payment.id, status: refund.status },
        channel: { status: 'SUCCESS', amountCents: row.amountCents },
      });
      continue;
    }
    if (payment.amountCents !== row.amountCents) {
      diffs.push({
        type: 'amount_mismatch',
        provider,
        key,
        side: 'channel',
        message: `退款 ${key} 金额不一致：渠道 ${row.amountCents} 分，本地 ${payment.amountCents} 分`,
        local: { paymentId: payment.id, amountCents: payment.amountCents },
        channel: { amountCents: row.amountCents },
      });
      continue;
    }
    if (dayKeyOf(refund.succeededAt) !== range.date) {
      diffs.push({
        type: 'status_mismatch',
        provider,
        key,
        side: 'channel',
        message: `退款 ${key} 渠道账单日期 ${range.date} 与本地成功日期 ${dayKeyOf(refund.succeededAt) || '(无)'} 不一致`,
        local: { paymentId: payment.id, succeededAt: refund.succeededAt || null },
        channel: { channelTime: row.channelTime || null },
      });
      continue;
    }
    matched.refund += 1;
  }

  for (const payment of local) {
    if (PAID_STATUSES.includes(payment.status) && inDay(payment.paidAt, range)) {
      if (!payment.gatewayTradeNo || !consumedPayments.has(payment.id)) {
        const key = payment.gatewayTradeNo || payment.id;
        diffs.push({
          type: 'only_local',
          provider,
          key,
          side: 'local',
          message: `本地流水 ${payment.id}（${key}）在 ${range.date} 已入账 ${payment.amountCents} 分，渠道账单没有对应 PAY 记录`,
          local: { paymentId: payment.id, amountCents: payment.amountCents, status: payment.status },
        });
      }
    }
  }
  for (const payment of local) {
    const refund = payment.refund;
    if (refund && refund.status === 'SUCCESS' && inDay(refund.succeededAt, range) && !consumedRefunds.has(refund.no)) {
      diffs.push({
        type: 'only_local',
        provider,
        key: refund.no,
        side: 'local',
        message: `本地退款 ${refund.no}（流水 ${payment.id}）在 ${range.date} 已成功退回 ${payment.amountCents} 分，渠道账单没有对应 REFUND 记录`,
        local: { paymentId: payment.id, amountCents: payment.amountCents, status: refund.status },
      });
    }
  }

  return {
    provider,
    date: range.date,
    billRows: rows.length,
    matched,
    diffs,
  };
}

// 订单保证金快照 ↔ 本地流水（与 scripts/restore-drill.mjs 的保守判据一致）。
export function reconcileSnapshots({ payments = [], orders = [] } = {}) {
  const diffs = [];
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
  let checked = 0;
  for (const order of orders) {
    const deposits = order.deposits && typeof order.deposits === 'object' ? order.deposits : null;
    if (!deposits) continue;
    for (const [roleKey, roleName] of [
      ['buyer', 'BUYER'],
      ['provider', 'PROVIDER'],
    ]) {
      const slot = deposits[roleKey];
      if (!slot || typeof slot !== 'object' || !slot.paymentId) continue;
      checked += 1;
      const key = `${order.id}:${roleName}`;
      const payment = paymentById.get(slot.paymentId);
      if (!payment) {
        diffs.push({
          type: 'snapshot_drift',
          key,
          side: 'local',
          fixable: false,
          message: `订单 ${order.id} 的 ${roleName} 保证金快照指向不存在的流水 ${slot.paymentId}`,
          orderId: order.id,
          role: roleName,
        });
        continue;
      }
      const problems = [];
      if (payment.orderId !== order.id) problems.push(`快照引用了别单流水 ${payment.id}（${payment.orderId}）`);
      if (payment.status !== slot.status) problems.push(`快照状态 ${slot.status} 与流水 ${payment.status} 不一致`);
      if (Number.isSafeInteger(slot.amountCents) && slot.amountCents !== payment.amountCents) {
        problems.push(`快照金额 ${slot.amountCents} 与流水 ${payment.amountCents} 不一致`);
      }
      if (problems.length) {
        diffs.push({
          type: 'snapshot_drift',
          key,
          side: 'local',
          fixable: payment.orderId === order.id,
          message: `订单 ${order.id} 的 ${roleName} 保证金快照与流水 ${payment.id} 不一致：${problems.join('；')}`,
          orderId: order.id,
          role: roleName,
          paymentId: payment.id,
          local: { slotStatus: slot.status, slotAmountCents: slot.amountCents ?? null },
          payment: { status: payment.status, amountCents: payment.amountCents },
        });
      }
    }
  }
  return { checked, diffs };
}

// 把订单快照按流水镜像修复（只修状态/金额/时间，不修指向别单或缺失流水的快照）。
export function applySnapshotFixes({ payments = [], orders = [] } = {}) {
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
  const fixed = [];
  for (const order of orders) {
    const deposits = order.deposits && typeof order.deposits === 'object' ? order.deposits : null;
    if (!deposits) continue;
    for (const roleKey of ['buyer', 'provider']) {
      const slot = deposits[roleKey];
      if (!slot || typeof slot !== 'object' || !slot.paymentId) continue;
      const payment = paymentById.get(slot.paymentId);
      if (!payment || payment.orderId !== order.id) continue;
      const before = { status: slot.status, amountCents: slot.amountCents ?? null };
      let changed = false;
      if (slot.status !== payment.status) {
        slot.status = payment.status;
        changed = true;
      }
      if (Number.isSafeInteger(slot.amountCents) && slot.amountCents !== payment.amountCents) {
        slot.amountCents = payment.amountCents;
        changed = true;
      }
      if (slot.refundedAt !== (payment.refundedAt || null)) {
        slot.refundedAt = payment.refundedAt || null;
        changed = true;
      }
      if (slot.forfeitedAt !== (payment.forfeitedAt || null)) {
        slot.forfeitedAt = payment.forfeitedAt || null;
        changed = true;
      }
      if (changed) {
        fixed.push({
          key: `${order.id}:${roleKey === 'buyer' ? 'BUYER' : 'PROVIDER'}`,
          orderId: order.id,
          role: roleKey === 'buyer' ? 'BUYER' : 'PROVIDER',
          paymentId: payment.id,
          before,
          after: { status: payment.status, amountCents: payment.amountCents },
        });
      }
    }
  }
  return fixed;
}

export function summarizeDiffs(diffs = []) {
  const byType = Object.fromEntries(DIFF_TYPES.map((type) => [type, 0]));
  for (const diff of diffs) byType[diff.type] = (byType[diff.type] || 0) + 1;
  return { total: diffs.length, byType };
}
