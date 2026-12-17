// tests/scripts/pay-reconcile.test.mjs —— 渠道账单日终对账（v43，v42 第二步）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dayKeyOf, dayRange, normalizeBillRows } from '../../src/payments/reconcile.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DATE = '2026-12-18';
let work;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'sm-pay-reconcile-'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function dirFor(name) {
  const dir = join(work, name);
  spawnSync(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(dir)}, { recursive: true })`]);
  return dir;
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'scripts', 'pay-reconcile.mjs'), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      PAYMENTS_DATA_FILE: join(env.DIR, 'payments.json'),
      ORDERS_DATA_FILE: join(env.DIR, 'orders.json'),
      PAYMENT_RECONCILE_DIR: join(env.DIR, 'reports'),
      ...env,
    },
    encoding: 'utf8',
  });
}

function payment(overrides = {}) {
  return {
    id: overrides.id || 'pay_rc_1',
    orderId: overrides.orderId || 'ord_rc_1',
    userId: 'usr_buyer',
    role: overrides.role || 'BUYER',
    amountCents: overrides.amountCents ?? 1000,
    status: overrides.status || 'REFUNDED',
    provider: 'sandbox',
    gatewayTradeNo: overrides.gatewayTradeNo || 'sbx_1700000000000_aaaa1111bbbb',
    checkoutUrl: null,
    notifyHash: null,
    refundNo: overrides.refundNo || null,
    refund: overrides.refund === undefined ? null : overrides.refund,
    method: 'WECHAT',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T02:00:00.000Z',
    expiresAt: null,
    paidAt: overrides.paidAt === undefined ? '2026-12-18T00:05:00.000Z' : overrides.paidAt,
    refundedAt: overrides.refundedAt === undefined ? '2026-12-18T01:30:00.000Z' : overrides.refundedAt,
    forfeitedAt: null,
    settleReason: null,
  };
}

function refund(overrides = {}) {
  return {
    status: overrides.status || 'SUCCESS',
    no: overrides.no || 'rf_1700000000000_aaaa1111bbbb',
    requestedAt: '2026-12-18T01:00:00.000Z',
    succeededAt: overrides.succeededAt === undefined ? '2026-12-18T01:30:00.000Z' : overrides.succeededAt,
    channelRefundNo: overrides.channelRefundNo || 'sbxrf_1700000000000_aaaa1111bbbb',
    attempts: 1,
    queries: 0,
    lastAttemptAt: '2026-12-18T01:30:00.000Z',
    nextTryAt: null,
    error: null,
    manual: false,
    notifyHash: null,
  };
}

function writeFixture(dir, { payments, orders }) {
  writeFileSync(join(dir, 'payments.json'), `${JSON.stringify({ version: 1, payments }, null, 2)}\n`);
  writeFileSync(join(dir, 'orders.json'), `${JSON.stringify({ version: 1, orders }, null, 2)}\n`);
}

function readReport(dir, date = DATE) {
  const file = join(dir, 'reports', `reconcile-${date}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

describe('对账基础口径', () => {
  it('日期按北京时间自然日；账单行只接受合法分整数与 refundNo，非 SUCCESS 行忽略', () => {
    const range = dayRange(DATE);
    expect(range.startMs).toBe(Date.parse('2026-12-18T00:00:00+08:00'));
    expect(dayKeyOf('2026-12-17T16:00:00.000Z')).toBe('2026-12-18');
    expect(dayKeyOf('2026-12-17T15:59:59.000Z')).toBe('2026-12-17');
    expect(() => dayRange('2026-02-31')).toThrow();
    const rows = normalizeBillRows([
      { type: 'pay', outTradeNo: 't1', amountCents: 1000 },
      { type: 'PAY', outTradeNo: 't2', amountCents: 2000, status: 'PROCESSING' },
      { type: 'REFUND', outTradeNo: 't1', refundNo: 'rf_1_abc', amountCents: 1000 },
    ]);
    expect(rows.map((row) => `${row.type}:${row.outTradeNo}:${row.amountCents}`)).toEqual(['PAY:t1:1000', 'REFUND:t1:1000']);
    expect(() => normalizeBillRows([{ type: 'PAY', outTradeNo: 't1', amountCents: 10.5 }])).toThrow('正整数');
    expect(() => normalizeBillRows([{ type: 'REFUND', outTradeNo: 't1', amountCents: 100 }])).toThrow('refundNo');
  });
});

describe('pay-reconcile.mjs 三方对账', () => {
  it('沙箱账单投影与本地一致时平账；快照漂移可被报告并用 --fix-snapshots 修复', () => {
    const dir = dirFor('clean');
    const pay = payment({ refund: refund() });
    const order = {
      id: 'ord_rc_1',
      deposits: {
        buyer: { paymentId: 'pay_rc_1', amountCents: 1000, status: 'REFUNDED', paidAt: pay.paidAt, refundedAt: pay.refundedAt },
      },
    };
    writeFixture(dir, { payments: [pay], orders: [order] });
    const clean = run(['--date', DATE, '--provider', 'sandbox', '--json'], { DIR: dir });
    expect(clean.status, clean.stderr).toBe(0);
    const report = JSON.parse(clean.stdout);
    expect(report.ok).toBe(true);
    expect(report.summary.diffs).toBe(0);
    expect(report.providers[0]).toMatchObject({ provider: 'sandbox', billRows: 2, matched: { pay: 1, refund: 1 } });
    const written = readReport(dir);
    expect(written.ok).toBe(true);

    // 人为制造快照漂移：订单快照仍为 PAID
    writeFileSync(join(dir, 'orders.json'), `${JSON.stringify({ version: 1, orders: [{ ...order, deposits: { buyer: { ...order.deposits.buyer, status: 'PAID', refundedAt: null } } }] }, null, 2)}\n`);
    const drift = run(['--date', DATE, '--provider', 'sandbox', '--json'], { DIR: dir });
    expect(drift.status).toBe(1);
    const driftReport = JSON.parse(drift.stdout);
    expect(driftReport.ok).toBe(false);
    expect(driftReport.summary.byType.snapshot_drift).toBe(1);
    expect(driftReport.snapshot.diffs[0].message).toContain('快照状态 PAID 与流水 REFUNDED 不一致');

    const fixed = run(['--date', DATE, '--provider', 'sandbox', '--fix-snapshots', '--json'], { DIR: dir });
    expect(fixed.status, fixed.stderr).toBe(0);
    const fixedReport = JSON.parse(fixed.stdout);
    expect(fixedReport.ok).toBe(true);
    expect(fixedReport.summary.fixedSnapshots).toBe(1);
    expect(fixedReport.snapshot.fixed[0]).toMatchObject({ key: 'ord_rc_1:BUYER', after: { status: 'REFUNDED', amountCents: 1000 } });
    const orders = JSON.parse(readFileSync(join(dir, 'orders.json'), 'utf8')).orders;
    expect(orders[0].deposits.buyer).toMatchObject({ status: 'REFUNDED', amountCents: 1000 });
    expect(orders[0].deposits.buyer.refundedAt).toBeTruthy();
  });

  it('--bill-file 注入六类差异：only_channel / only_local / amount_mismatch / status_mismatch / duplicate_trade', () => {
    const dir = dirFor('diffs');
    const mk = (id, overrides = {}) => payment({ id: `pay_${id}`, orderId: `ord_${id}`, gatewayTradeNo: `sbx_${id}`, ...overrides });
    const good = mk('good', { refund: refund({ no: 'rf_1_good', succeededAt: '2026-12-18T01:30:00.000Z' }) });
    const pending = mk('pending', { status: 'PENDING', paidAt: null, refund: null, refundedAt: null });
    const onlyLocal = mk('onlylocal');
    const onlyLocal2 = mk('onlylocal2', { status: 'PAID', refund: null, refundedAt: null });
    const amountDiff = mk('amount', { amountCents: 2000, status: 'PAID', refund: null, refundedAt: null });
    const unsyncedRefund = mk('refund_pending', {
      status: 'REFUNDED',
      refund: refund({ no: 'rf_1_pending', status: 'PENDING', succeededAt: null }),
    });
    const all = [good, pending, onlyLocal, onlyLocal2, amountDiff, unsyncedRefund];
    const orders = all.map((item) => ({
      id: item.orderId,
      deposits: {
        buyer:
          item.status === 'PENDING'
            ? null
            : {
                paymentId: item.id,
                amountCents: item.amountCents,
                status: item.status,
                paidAt: item.paidAt,
                refundedAt: item.refundedAt,
              },
      },
    }));
    writeFixture(dir, { payments: all, orders });

    const billRows = [
      // 匹配 good 的 PAY / REFUND
      { type: 'PAY', outTradeNo: 'sbx_good', amountCents: 1000, channelTime: '2026-12-18T00:05:00.000Z' },
      { type: 'REFUND', outTradeNo: 'sbx_good', refundNo: 'rf_1_good', amountCents: 1000, channelTime: '2026-12-18T01:30:00.000Z' },
      // only_channel：本地没有这个交易号
      { type: 'PAY', outTradeNo: 'sbx_ghost', amountCents: 500, channelTime: '2026-12-18T02:00:00.000Z' },
      // status_mismatch：渠道已支付成功，本地仍 PENDING
      { type: 'PAY', outTradeNo: 'sbx_pending', amountCents: 1000, channelTime: '2026-12-18T02:10:00.000Z' },
      // amount_mismatch：渠道 1999 分，本地 2000 分
      { type: 'PAY', outTradeNo: 'sbx_amount', amountCents: 1999, channelTime: '2026-12-18T02:20:00.000Z' },
      // duplicate_trade：同一交易号两条 PAY
      { type: 'PAY', outTradeNo: 'sbx_onlylocal', amountCents: 1000, channelTime: '2026-12-18T02:30:00.000Z' },
      { type: 'PAY', outTradeNo: 'sbx_onlylocal', amountCents: 1000, channelTime: '2026-12-18T02:31:00.000Z' },
      // 本地有支付但账单无 PAY 记录 → only_local（sbx_onlylocal2）；同时补上 refund_pending 的 PAY
      { type: 'PAY', outTradeNo: 'sbx_refund_pending', amountCents: 1000, channelTime: '2026-12-18T00:05:00.000Z' },
      // 退款：渠道成功但本地仍 PENDING（rf_1_pending）→ status_mismatch
      { type: 'REFUND', outTradeNo: 'sbx_refund_pending', refundNo: 'rf_1_pending', amountCents: 1000, channelTime: '2026-12-18T03:00:00.000Z' },
      // 仅渠道有的退款 → only_channel
      { type: 'REFUND', outTradeNo: 'sbx_good', refundNo: 'rf_1_ghost', amountCents: 1000, channelTime: '2026-12-18T03:10:00.000Z' },
    ];
    const billFile = join(dir, 'bill.json');
    writeFileSync(billFile, JSON.stringify({ rows: billRows }));

    const res = run(['--date', DATE, '--provider', 'sandbox', '--bill-file', billFile, '--json'], { DIR: dir });
    expect(res.status, res.stderr).toBe(1);
    const report = JSON.parse(res.stdout);
    const types = report.summary.byType;
    expect(types).toMatchObject({
      only_channel: 2,
      only_local: 1,
      amount_mismatch: 1,
      status_mismatch: 2,
      duplicate_trade: 1,
      snapshot_drift: 0,
    });
    const keys = report.diffs.map((diff) => `${diff.type}:${diff.key}`);
    expect(keys).toEqual(
      expect.arrayContaining([
        'only_channel:sbx_ghost',
        'only_channel:rf_1_ghost',
        'only_local:sbx_onlylocal2',
        'amount_mismatch:sbx_amount',
        'status_mismatch:sbx_pending',
        'status_mismatch:rf_1_pending',
        'duplicate_trade:sbx_onlylocal',
      ])
    );
    expect(report.inputs.billSha256).toMatch(/^[0-9a-f]{64}$/);
    // 匹配：good(PAY+REFUND)、onlylocal(PAY)、refund_pending(PAY) = 3；只有 good 的 REFUND 匹配 = 1
    expect(report.matched).toEqual({ pay: 3, refund: 1 });
    expect(readReport(dir).summary.diffs).toBe(report.summary.diffs);

    // 账单格式错误退出 2
    const bad = join(dir, 'bad-bill.json');
    writeFileSync(bad, JSON.stringify([{ type: 'PAY', outTradeNo: 'x', amountCents: 1.5 }]));
    expect(run(['--date', DATE, '--provider', 'sandbox', '--bill-file', bad], { DIR: dir }).status).toBe(2);
    expect(run(['--date', '2026-13-40'], { DIR: dir }).status).toBe(2);
    expect(run(['--date', DATE, '--provider', 'demo'], { DIR: dir }).status).toBe(2);
  });

  it('本地无 gateway 流水时也运行：只检查快照漂移，报告为平账', () => {
    const dir = dirFor('empty');
    writeFixture(dir, { payments: [], orders: [] });
    const res = run(['--date', DATE, '--json'], { DIR: dir });
    expect(res.status, res.stderr).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.providers).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.reportFile).toContain(`reconcile-${DATE}.json`);
  });
});
