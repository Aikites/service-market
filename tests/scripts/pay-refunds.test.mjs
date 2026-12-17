// tests/scripts/pay-refunds.test.mjs —— 退款任务命令行（v42）：--once / --retry / --now / --json。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
let work;
let file;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'sm-pay-refunds-'));
  file = join(work, 'payments.json');
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function run(args, env = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'scripts', 'pay-refunds.mjs'), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      PAYMENTS_DATA_FILE: file,
      PAYMENT_SANDBOX_REFUND_MODE: 'sync',
      ...env,
    },
    encoding: 'utf8',
  });
}

function writePayments(payments) {
  writeFileSync(file, `${JSON.stringify({ version: 1, payments }, null, 2)}\n`);
}

function readPayments() {
  return JSON.parse(readFileSync(file, 'utf8')).payments;
}

function row(overrides = {}) {
  const refundNo = overrides.refundNo || 'rf_1700000000000_ab12cd34ef56';
  return {
    id: overrides.id || 'pay_refund_cli_1',
    orderId: 'order_cli_1',
    userId: 'user_cli_1',
    role: 'BUYER',
    amountCents: 1000,
    status: 'REFUNDED',
    provider: 'sandbox',
    gatewayTradeNo: 'sbx_1700000000000_ab12cd34ef56',
    checkoutUrl: null,
    notifyHash: null,
    refundNo,
    method: 'WECHAT',
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T01:00:00.000Z',
    expiresAt: null,
    paidAt: '2026-12-17T00:05:00.000Z',
    refundedAt: '2026-12-17T01:00:00.000Z',
    forfeitedAt: null,
    settleReason: '订单已完成，保证金退回',
    ...overrides,
  };
}

describe('退款任务命令行 pay-refunds.mjs', () => {
  it('--once 处理到期 PENDING 任务并输出 JSON；重跑无任务；默认文本输出摘要', () => {
    writePayments([
      row({
        refund: {
          status: 'PENDING',
          no: 'rf_1700000000000_ab12cd34ef56',
          requestedAt: '2026-12-17T01:00:00.000Z',
          succeededAt: null,
          channelRefundNo: null,
          attempts: 0,
          queries: 0,
          lastAttemptAt: null,
          nextTryAt: '2026-12-18T00:00:00.000Z',
          error: null,
          manual: false,
          notifyHash: null,
        },
      }),
    ]);

    const first = run(['--once', '--now', '2026-12-18T00:00:01.000Z', '--json']);
    expect(first.status, first.stderr).toBe(0);
    const payload = JSON.parse(first.stdout);
    expect(payload.attempted).toBe(1);
    expect(payload.results[0]).toMatchObject({
      paymentId: 'pay_refund_cli_1',
      refundNo: 'rf_1700000000000_ab12cd34ef56',
      action: 'refund',
      state: 'SUCCESS',
      manual: false,
    });
    expect(payload.summary).toEqual({ success: 1, pending: 0, retrying: 0, manual: 0 });

    const saved = readPayments()[0];
    expect(saved.status).toBe('REFUNDED');
    expect(saved.refund).toMatchObject({
      status: 'SUCCESS',
      attempts: 1,
      channelRefundNo: 'sbxrf_1700000000000_ab12cd34ef56',
      error: null,
      manual: false,
    });
    expect(saved.refund.succeededAt).toBe('2026-12-18T00:00:01.000Z');

    const again = run(['--once', '--now', '2026-12-18T00:00:02.000Z', '--json']);
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout).attempted).toBe(0);

    const text = run(['--now', '2026-12-18T00:00:03.000Z']);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain('没有到期的退款任务');
  });

  it('--retry 重置转人工任务并重推；找不到流水或 demo 流水返回 1', () => {
    writePayments([
      row({
        id: 'pay_refund_cli_2',
        refundNo: 'rf_1700000000001_ffffffffffff',
        refund: {
          status: 'FAILED',
          no: 'rf_1700000000001_ffffffffffff',
          requestedAt: '2026-12-17T01:00:00.000Z',
          succeededAt: null,
          channelRefundNo: null,
          attempts: 8,
          queries: 0,
          lastAttemptAt: '2026-12-17T02:00:00.000Z',
          nextTryAt: null,
          error: '渠道拒绝退款',
          manual: true,
          notifyHash: null,
        },
      }),
      row({
        id: 'pay_demo_cli_3',
        provider: 'demo',
        gatewayTradeNo: null,
        refundNo: null,
        method: 'DEMO',
        refund: null,
      }),
    ]);

    // 转人工的任务不会自动处理
    const skipped = run(['--once', '--now', '2026-12-18T00:00:00.000Z', '--json']);
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(JSON.parse(skipped.stdout).attempted).toBe(0);

    const retried = run(['--retry', 'pay_refund_cli_2', '--now', '2026-12-18T00:00:05.000Z', '--json']);
    expect(retried.status, retried.stderr).toBe(0);
    const payload = JSON.parse(retried.stdout);
    expect(payload.retried).toMatchObject({ paymentId: 'pay_refund_cli_2', reset: true, state: 'PENDING' });
    expect(payload.attempted).toBe(1);
    expect(payload.results[0]).toMatchObject({ paymentId: 'pay_refund_cli_2', state: 'SUCCESS' });
    const saved = readPayments().find((item) => item.id === 'pay_refund_cli_2');
    expect(saved.refund).toMatchObject({
      status: 'SUCCESS',
      attempts: 1,
      queries: 0,
      manual: false,
      error: null,
      channelRefundNo: 'sbxrf_1700000000001_ffffffffffff',
    });

    const missing = run(['--retry', 'pay_missing', '--json']);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('找不到支付流水');

    const demo = run(['--retry', 'pay_demo_cli_3', '--json']);
    expect(demo.status).toBe(1);
    expect(demo.stderr).toContain('没有渠道退款任务');

    const badNow = run(['--now', 'not-a-time']);
    expect(badNow.status).toBe(2);
    expect(badNow.stderr).toContain('--now');
  });
});
