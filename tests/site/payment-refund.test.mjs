// tests/site/payment-refund.test.mjs —— 渠道退款任务闭环（v42 第一步）。
//
// 覆盖：订单结算只生成 refund=PENDING 任务（不再伪造退款成功）；worker 同步成功且幂等；
// 渠道受理 PENDING 后丢回调 → 到期主动查询补齐；refund.succeeded/failed 回调验签与金额核对、幂等；
// 可重试失败按 30s 退避重试、8 次后转人工；不可重试失败直接转人工。
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runRefundBatch } from '../../src/payments/refund-worker.mjs';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

const SECRET = 'refund-test-secret-7';
let server;

function orderBody(title) {
  return {
    title,
    description: '这是一段足够长的订单描述，用于验证渠道退款任务与回调幂等的完整流程。',
    location: '上海浦东',
    priceCents: 2000,
  };
}

function sign(raw, timestamp, secret = SECRET) {
  return createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
}

async function sendNotify(payload, { signature, timestamp = String(Date.now()), raw = JSON.stringify(payload) } = {}) {
  const response = await fetch(`${server.base}/api/payments/notify/sandbox`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment-timestamp': timestamp,
      'x-payment-signature': signature ?? sign(raw, timestamp),
    },
    body: raw,
  });
  return { response, payload: await response.json().catch(() => ({})) };
}

function readPayments() {
  return JSON.parse(readFileSync(join(server.dir, 'payments.json'), 'utf8'));
}

function paymentRow(id) {
  return readPayments().payments.find((item) => item.id === id);
}

// 用例直接 import worker 在本进程跑（子进程里已关定时器），按需切换沙箱模拟模式；跑完还原环境变量。
const ENV_KEYS = ['PAYMENTS_DATA_FILE', 'PAYMENT_SANDBOX_REFUND_MODE', 'PAYMENT_SANDBOX_RETRY_FAILS', 'PAYMENT_REFUND_QUERY_AFTER_MS'];
async function runRefunds({ now = Date.now(), env = {} } = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.PAYMENTS_DATA_FILE = join(server.dir, 'payments.json');
  for (const key of ENV_KEYS.slice(1)) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await runRefundBatch({ now, limit: 20 });
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

async function createCompletedOrder(title) {
  const buyer = await registerUser(server.base, { name: '退款买家' });
  const provider = await registerUser(server.base, { name: '退款接单方' });
  const created = await postJson(server.base, '/api/orders', orderBody(title), buyer.cookie);
  expect(created.status).toBe(201);
  const order = (await created.json()).order;

  const buyerDepRes = await postJson(server.base, '/api/payments/deposit', { orderId: order.id, role: 'BUYER' }, buyer.cookie);
  expect(buyerDepRes.status).toBe(201);
  const buyerDep = (await buyerDepRes.json()).payment;
  const buyerPaid = await postJson(server.base, `/api/payments/${buyerDep.id}/sandbox/pay`, { method: 'WECHAT' }, buyer.cookie);
  expect(buyerPaid.status, await buyerPaid.clone().text()).toBe(200);

  const provDepRes = await postJson(server.base, '/api/payments/deposit', { orderId: order.id, role: 'PROVIDER' }, provider.cookie);
  expect(provDepRes.status).toBe(201);
  const provDep = (await provDepRes.json()).payment;
  const provPaid = await postJson(server.base, `/api/payments/${provDep.id}/sandbox/pay`, { method: 'CARD' }, provider.cookie);
  expect(provPaid.status, await provPaid.clone().text()).toBe(200);

  const started = await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie);
  expect(started.status).toBe(200);
  const completed = await postJson(server.base, `/api/orders/${order.id}/complete`, {}, buyer.cookie);
  expect(completed.status).toBe(200);
  return { buyer, provider, order, buyerDep, provDep };
}

beforeAll(async () => {
  server = await startServer({
    DEPOSIT_REQUIRED: '1',
    PAYMENT_PROVIDER: 'sandbox',
    PAYMENT_WEBHOOK_SECRET: SECRET,
    PAYMENT_REFUND_WORKER: '0',
  });
});

afterAll(async () => {
  await server.stop();
});

describe('渠道退款任务与回调', () => {
  it('订单完成只生成 refund=PENDING 任务；worker 同步退款成功且幂等；接口暴露 refund 子状态', async () => {
    const { buyer, order, buyerDep, provDep } = await createCompletedOrder('退款同步订单');

    for (const id of [buyerDep.id, provDep.id]) {
      const row = paymentRow(id);
      expect(row.status).toBe('REFUNDED');
      expect(row.provider).toBe('sandbox');
      expect(row.refundNo).toMatch(/^rf_\d+_[0-9a-f]+$/);
      expect(row.refund).toMatchObject({
        status: 'PENDING',
        no: row.refundNo,
        attempts: 0,
        queries: 0,
        manual: false,
        channelRefundNo: null,
        succeededAt: null,
      });
    }

    // v43：订单视图的保证金快照附带渠道退款子状态（业务 REFUNDED + 资金 PENDING）
    const beforeRun = await (await getJson(server.base, `/api/orders/${order.id}`, buyer.cookie)).json();
    expect(beforeRun.order.buyerDeposit).toMatchObject({ status: 'REFUNDED', refundStatus: 'PENDING', refundManual: false });
    expect(beforeRun.order.buyerDeposit.paymentId).toBeUndefined();

    const first = await runRefunds({ env: { PAYMENT_SANDBOX_REFUND_MODE: 'sync' } });
    expect(first.attempted).toBe(2);
    expect(first.results.every((item) => item.action === 'refund' && item.state === 'SUCCESS')).toBe(true);

    for (const id of [buyerDep.id, provDep.id]) {
      const row = paymentRow(id);
      expect(row.status).toBe('REFUNDED');
      expect(row.refund).toMatchObject({
        status: 'SUCCESS',
        attempts: 1,
        queries: 0,
        manual: false,
        error: null,
        channelRefundNo: row.refund.no.replace(/^rf_/, 'sbxrf_'),
      });
      expect(Number.isFinite(Date.parse(row.refund.succeededAt))).toBe(true);
    }

    // 重跑不再处理已成功的退款（幂等，不重复退）
    const again = await runRefunds({ env: { PAYMENT_SANDBOX_REFUND_MODE: 'sync' } });
    expect(again.attempted).toBe(0);

    // 买家视角：业务 REFUNDED + 资金已退回
    const summaryRes = await getJson(server.base, `/api/payments/summary?orderId=${order.id}&role=BUYER`, buyer.cookie);
    const summary = await summaryRes.json();
    expect(summary.payment.status).toBe('REFUNDED');
    expect(summary.payment.refund).toMatchObject({ status: 'SUCCESS', manual: false });
    expect(summary.payment.refund.channelRefundNo).toMatch(/^sbxrf_/);

    // 订单快照视图同步显示已原路退回
    const afterRun = await (await getJson(server.base, `/api/orders/${order.id}`, buyer.cookie)).json();
    expect(afterRun.order.buyerDeposit).toMatchObject({ status: 'REFUNDED', refundStatus: 'SUCCESS', refundManual: false });
  });

  it('渠道受理 PENDING 后丢回调：到期前不查，到期后主动查询补齐 SUCCESS', async () => {
    const { buyerDep, provDep } = await createCompletedOrder('退款丢回调订单');
    const t0 = Date.UTC(2026, 11, 18, 4, 0, 0);
    const env = { PAYMENT_SANDBOX_REFUND_MODE: 'pending', PAYMENT_REFUND_QUERY_AFTER_MS: '1000' };

    const first = await runRefunds({ now: t0, env });
    expect(first.attempted).toBe(2);
    for (const id of [buyerDep.id, provDep.id]) {
      const row = paymentRow(id);
      expect(row.refund).toMatchObject({
        status: 'PENDING',
        attempts: 1,
        queries: 0,
        channelRefundNo: null,
        nextTryAt: new Date(t0 + 1000).toISOString(),
      });
    }

    const tooEarly = await runRefunds({ now: t0 + 500, env });
    expect(tooEarly.attempted).toBe(0);

    const second = await runRefunds({ now: t0 + 1500, env });
    expect(second.attempted).toBe(2);
    expect(second.results.every((item) => item.action === 'query' && item.state === 'SUCCESS')).toBe(true);
    for (const id of [buyerDep.id, provDep.id]) {
      const row = paymentRow(id);
      expect(row.refund).toMatchObject({
        status: 'SUCCESS',
        attempts: 1,
        queries: 1,
        channelRefundNo: row.refund.no.replace(/^rf_/, 'sbxrf_'),
      });
      expect(row.refund.succeededAt).toBe(new Date(t0 + 1500).toISOString());
    }
  });

  it('refund.succeeded/failed 回调：验签、金额与币种核对、幂等；成功后的失败回调不回退', async () => {
    const { buyerDep, provDep } = await createCompletedOrder('退款回调订单');
    const t0 = Date.UTC(2026, 11, 18, 5, 0, 0);
    const first = await runRefunds({
      now: t0,
      env: { PAYMENT_SANDBOX_REFUND_MODE: 'pending', PAYMENT_REFUND_QUERY_AFTER_MS: '3600000' },
    });
    expect(first.attempted).toBe(2);
    const row = paymentRow(buyerDep.id);
    const refundNo = row.refund.no;
    expect(row.refund.status).toBe('PENDING');

    const base = {
      event: 'refund.succeeded',
      refundNo,
      channelRefundNo: 'wx_rf_9001',
      amountCents: 1000,
      currency: 'CNY',
    };

    const unsigned = await fetch(`${server.base}/api/payments/notify/sandbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(base),
    });
    expect(unsigned.status).toBe(401);

    const wrongAmount = await sendNotify({ ...base, amountCents: 999 });
    expect(wrongAmount.response.status).toBe(409);
    const wrongCurrency = await sendNotify({ ...base, currency: 'USD' });
    expect(wrongCurrency.response.status).toBe(409);
    expect(paymentRow(buyerDep.id).refund.status).toBe('PENDING');

    const unknown = await sendNotify({ ...base, refundNo: 'rf_1_deadbeef' });
    expect(unknown.response.status).toBe(404);

    const ok = await sendNotify(base);
    expect(ok.response.status, JSON.stringify(ok.payload)).toBe(200);
    expect(ok.payload.event).toBe('refund.succeeded');
    expect(ok.payload.already).toBe(false);
    expect(ok.payload.refund).toMatchObject({ status: 'SUCCESS', channelRefundNo: 'wx_rf_9001', manual: false });
    const done = paymentRow(buyerDep.id);
    expect(done.status).toBe('REFUNDED');
    expect(done.refund).toMatchObject({ status: 'SUCCESS', channelRefundNo: 'wx_rf_9001', error: null });
    expect(done.refund.notifyHash).toMatch(/^[0-9a-f]{64}$/);

    // 重复成功回调：幂等返回 already=true，不再改落账时间
    const replayOk = await sendNotify({ ...base, channelRefundNo: 'wx_rf_other' });
    expect(replayOk.response.status).toBe(200);
    expect(replayOk.payload.already).toBe(true);
    expect(paymentRow(buyerDep.id).refund.channelRefundNo).toBe('wx_rf_9001');

    // 成功之后再收到失败回调：不回退、不覆盖
    const staleFail = await sendNotify({ event: 'refund.failed', refundNo, reason: '渠道超时', amountCents: 1000, currency: 'CNY' });
    expect(staleFail.response.status).toBe(200);
    expect(staleFail.payload.already).toBe(true);
    expect(paymentRow(buyerDep.id).refund).toMatchObject({ status: 'SUCCESS', channelRefundNo: 'wx_rf_9001', error: null });

    // 另一笔（接单方）走 refund.failed 可重试：FAILED 且 manual=false，到期可自动重推
    const provRow = paymentRow(provDep.id);
    const failed = await sendNotify({
      event: 'refund.failed',
      refundNo: provRow.refund.no,
      amountCents: 1000,
      currency: 'CNY',
      reason: '渠道处理中失败',
      retryable: true,
    });
    expect(failed.response.status).toBe(200);
    expect(failed.payload.refund).toMatchObject({ status: 'FAILED', manual: false, error: '渠道处理中失败' });
    const afterFail = paymentRow(provDep.id);
    expect(afterFail.refund.manual).toBe(false);
    expect(Number.isFinite(Date.parse(afterFail.refund.nextTryAt))).toBe(true);
    // 到期后自动重推成功，收尾避免给下一个用例留下到期任务
    const finish = await runRefunds({
      now: Date.parse(afterFail.refund.nextTryAt) + 1,
      env: { PAYMENT_SANDBOX_REFUND_MODE: 'sync' },
    });
    expect(finish.attempted).toBe(1);
    expect(finish.results[0]).toMatchObject({ paymentId: provDep.id, action: 'refund', state: 'SUCCESS' });
    expect(paymentRow(provDep.id).refund).toMatchObject({ status: 'SUCCESS', error: null });
  });

  it('可重试失败按退避重试并最终成功；连续 8 次失败转人工；不可重试失败直接转人工', async () => {
    // 1) 第一次渠道超时（可重试），30s 退避后第二次成功
    const first = await createCompletedOrder('退款退避订单');
    const t0 = Date.UTC(2026, 11, 18, 6, 0, 0);
    const retryEnv = { PAYMENT_SANDBOX_REFUND_MODE: 'retry', PAYMENT_SANDBOX_RETRY_FAILS: '1' };
    const batch1 = await runRefunds({ now: t0, env: retryEnv });
    expect(batch1.attempted).toBe(2);
    for (const id of [first.buyerDep.id, first.provDep.id]) {
      const row = paymentRow(id);
      expect(row.refund).toMatchObject({
        status: 'FAILED',
        attempts: 1,
        manual: false,
        nextTryAt: new Date(t0 + 30_000).toISOString(),
      });
      expect(row.refund.error).toContain('超时');
    }
    const early = await runRefunds({ now: t0 + 20_000, env: retryEnv });
    expect(early.attempted).toBe(0);
    const batch2 = await runRefunds({ now: t0 + 30_001, env: retryEnv });
    expect(batch2.attempted).toBe(2);
    expect(batch2.results.every((item) => item.state === 'SUCCESS')).toBe(true);
    expect(paymentRow(first.buyerDep.id).refund).toMatchObject({ status: 'SUCCESS', attempts: 2, manual: false, error: null });

    // 2) 连续可重试失败到第 8 次：转人工，不再自动处理
    const second = await createCompletedOrder('退款达上限订单');
    const alwaysFail = { PAYMENT_SANDBOX_REFUND_MODE: 'retry', PAYMENT_SANDBOX_RETRY_FAILS: '99' };
    let now = Date.UTC(2026, 11, 18, 7, 0, 0);
    for (let i = 1; i <= 8; i += 1) {
      const batch = await runRefunds({ now, env: alwaysFail });
      expect(batch.attempted, `第 ${i} 次应处理到期任务`).toBe(2);
      const row = paymentRow(second.buyerDep.id);
      expect(row.refund.status).toBe('FAILED');
      expect(row.refund.attempts).toBe(i);
      if (i < 8) {
        expect(row.refund.manual).toBe(false);
        now = Date.parse(row.refund.nextTryAt);
      } else {
        expect(row.refund.manual).toBe(true);
        expect(row.refund.nextTryAt).toBeNull();
      }
    }
    const afterCap = await runRefunds({ now: now + 7 * 24 * 3600 * 1000, env: alwaysFail });
    expect(afterCap.attempted).toBe(0);

    // 3) 不可重试失败（原交易不可退）：第一次就转人工
    const third = await createCompletedOrder('退款不可重试订单');
    const fatal = await runRefunds({ now: t0, env: { PAYMENT_SANDBOX_REFUND_MODE: 'fatal' } });
    expect(fatal.attempted).toBe(2);
    const fatalRow = paymentRow(third.buyerDep.id);
    expect(fatalRow.refund).toMatchObject({ status: 'FAILED', attempts: 1, manual: true, nextTryAt: null });
    expect(fatalRow.refund.error).toContain('不可退');
    const fatalAgain = await runRefunds({ now: t0 + 3600 * 1000, env: { PAYMENT_SANDBOX_REFUND_MODE: 'fatal' } });
    expect(fatalAgain.attempted).toBe(0);
  });
});
