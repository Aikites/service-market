// tests/site/payment-gateway.test.mjs —— 沙箱网关支付闭环（v41）。
//
// 覆盖：sandbox 下单返回网关交易号、demo 确认入口 409、回调验签（缺签/错签/过期时间戳）、
// 金额不一致不入账、有效回调推进订单、重复回调幂等、沙箱收银台接单与退款单号。
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, request, startServer } from './helpers.mjs';

const SECRET = 'gateway-test-secret-9';
let server;

function orderBody(overrides = {}) {
  return {
    title: '沙箱网关订单',
    description: '这是一段足够长的订单描述，用于验证沙箱网关支付与回调幂等的完整流程。',
    location: '上海浦东',
    priceCents: 2000,
    ...overrides,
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

async function getOrder(orderId, cookie) {
  const response = await getJson(server.base, `/api/orders/${orderId}`, cookie);
  return { response, payload: await response.json().catch(() => ({})) };
}

beforeAll(async () => {
  server = await startServer({
    DEPOSIT_REQUIRED: '1',
    PAYMENT_PROVIDER: 'sandbox',
    PAYMENT_WEBHOOK_SECRET: SECRET,
    // v42：退款由 refund-worker 异步推进，本文件只验证支付闭环与「结算时生成 PENDING 退款任务」，关掉定时器避免抢跑。
    PAYMENT_REFUND_WORKER: '0',
  });
});

afterAll(async () => {
  await server.stop();
});

describe('沙箱网关支付与回调', () => {
  it('sandbox 下单生成网关交易号；/confirm 被拒；缺签/错签/过期/少额均不入账；有效回调推进 OPEN 且幂等', async () => {
    const buyer = await registerUser(server.base, { name: '网关买家' });
    const created = await postJson(server.base, '/api/orders', orderBody(), buyer.cookie);
    expect(created.status).toBe(201);
    const order = (await created.json()).order;
    expect(order.status).toBe('PENDING_DEPOSIT');

    const dep = await postJson(server.base, '/api/payments/deposit', { orderId: order.id, role: 'BUYER' }, buyer.cookie);
    expect(dep.status).toBe(201);
    const payment = (await dep.json()).payment;
    expect(payment.provider).toBe('sandbox');
    expect(payment.gatewayTradeNo).toMatch(/^sbx_\d+_[0-9a-f]+$/);
    expect(payment.checkoutUrl).toContain('gateway=sandbox');

    const direct = await postJson(server.base, `/api/payments/${payment.id}/confirm`, { method: 'WECHAT' }, buyer.cookie);
    expect(direct.status).toBe(409);
    expect((await direct.json()).error).toContain('收银台');
    expect((await getOrder(order.id, buyer.cookie)).payload.order.status).toBe('PENDING_DEPOSIT');

    const basePayload = {
      event: 'payment.paid',
      paymentId: payment.id,
      tradeNo: payment.gatewayTradeNo,
      amountCents: 1000,
      currency: 'CNY',
      method: 'WECHAT',
    };

    const unsigned = await fetch(`${server.base}/api/payments/notify/sandbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(basePayload),
    });
    expect(unsigned.status).toBe(401);

    const badSig = await sendNotify(basePayload, { signature: 'a'.repeat(64) });
    expect(badSig.response.status).toBe(401);

    const staleTs = String(Date.now() - 10 * 60 * 1000);
    const stale = await sendNotify(basePayload, { timestamp: staleTs, signature: sign(JSON.stringify(basePayload), staleTs) });
    expect(stale.response.status).toBe(401);

    const wrongAmount = await sendNotify({ ...basePayload, amountCents: 999 });
    expect(wrongAmount.response.status).toBe(409);
    expect((await getOrder(order.id, buyer.cookie)).payload.order.status).toBe('PENDING_DEPOSIT');

    const wrongCurrency = await sendNotify({ ...basePayload, currency: 'USD' });
    expect(wrongCurrency.response.status).toBe(409);

    const paidRes = await sendNotify(basePayload);
    expect(paidRes.response.status, JSON.stringify(paidRes.payload)).toBe(200);
    expect(paidRes.payload.payment.status).toBe('PAID');
    expect(paidRes.payload.payment.method).toBe('WECHAT');
    expect(paidRes.payload.payment.notifyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(paidRes.payload.order.status).toBe('OPEN');
    expect(paidRes.payload.order.buyerDeposit.status).toBe('PAID');

    const replay = await sendNotify(basePayload);
    expect(replay.response.status).toBe(200);
    expect(replay.payload.alreadyPaid).toBe(true);
    const after = await getOrder(order.id, buyer.cookie);
    expect(after.payload.order.status).toBe('OPEN');
    const stored = JSON.parse(readFileSync(join(server.dir, 'payments.json'), 'utf8'));
    const paidList = stored.payments.filter((item) => item.orderId === order.id && item.status === 'PAID');
    expect(paidList).toHaveLength(1);
  });

  it('沙箱收银台只能本人支付；接单后重复支付幂等；订单完成后流水 REFUNDED 并带退款单号', async () => {
    const buyer = await registerUser(server.base, { name: '沙箱买家' });
    const provider = await registerUser(server.base, { name: '沙箱接单方' });
    const stranger = await registerUser(server.base, { name: '路人' });

    const created = await postJson(server.base, '/api/orders', orderBody({ title: '沙箱收银台订单' }), buyer.cookie);
    const order = (await created.json()).order;
    const buyerDep = (await (await postJson(server.base, '/api/payments/deposit', { orderId: order.id, role: 'BUYER' }, buyer.cookie)).json()).payment;

    const foreign = await postJson(server.base, `/api/payments/${buyerDep.id}/sandbox/pay`, { method: 'WECHAT' }, stranger.cookie);
    expect(foreign.status).toBe(403);

    const buyerPaid = await postJson(server.base, `/api/payments/${buyerDep.id}/sandbox/pay`, { method: 'ALIPAY' }, buyer.cookie);
    expect(buyerPaid.status).toBe(200);
    const buyerPaidPayload = await buyerPaid.json();
    expect(buyerPaidPayload.payment.status).toBe('PAID');
    expect(buyerPaidPayload.payment.method).toBe('ALIPAY');
    expect(buyerPaidPayload.order.status).toBe('OPEN');

    const provDepRes = await postJson(server.base, '/api/payments/deposit', { orderId: order.id, role: 'PROVIDER' }, provider.cookie);
    expect(provDepRes.status).toBe(201);
    const provDep = (await provDepRes.json()).payment;
    expect(provDep.provider).toBe('sandbox');

    const provPaid = await postJson(server.base, `/api/payments/${provDep.id}/sandbox/pay`, { method: 'CARD' }, provider.cookie);
    expect(provPaid.status, await provPaid.clone().text()).toBe(200);
    const provPaidPayload = await provPaid.json();
    expect(provPaidPayload.payment.status).toBe('PAID');
    expect(provPaidPayload.order.status).toBe('CLAIMED');
    expect(provPaidPayload.order.providerDeposit.status).toBe('PAID');
    expect(provPaidPayload.order.providerDeposit.amountCents).toBe(1000);
    const midOrder = JSON.parse(readFileSync(join(server.dir, 'orders.json'), 'utf8')).orders.find((item) => item.id === order.id);
    expect(midOrder.deposits.provider.paymentId).toBe(provDep.id);

    // 重复调用收银台：幂等，不重复扣款也不把订单打回
    const again = await postJson(server.base, `/api/payments/${provDep.id}/sandbox/pay`, { method: 'CARD' }, provider.cookie);
    expect(again.status).toBe(200);
    expect((await again.json()).alreadyPaid).toBe(true);

    const started = await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie);
    expect(started.status).toBe(200);
    const completed = await postJson(server.base, `/api/orders/${order.id}/complete`, {}, buyer.cookie);
    expect(completed.status).toBe(200);

    const finalOrder = (await getOrder(order.id, buyer.cookie)).payload.order;
    expect(finalOrder.status).toBe('COMPLETED');
    expect(finalOrder.buyerDeposit.status).toBe('REFUNDED');
    expect(finalOrder.providerDeposit.status).toBe('REFUNDED');
    const stored = JSON.parse(readFileSync(join(server.dir, 'payments.json'), 'utf8'));
    for (const id of [buyerDep.id, provDep.id]) {
      const row = stored.payments.find((item) => item.id === id);
      expect(row.status).toBe('REFUNDED');
      expect(row.refundNo).toMatch(/^rf_\d+_[0-9a-f]+$/);
      expect(row.provider).toBe('sandbox');
      // v42：业务已退（REFUNDED）与渠道资金（refund 子状态）分层——结算只生成 PENDING 任务，由 worker 推进。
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
  });

  it('沙箱模式下未签名/非启用渠道的回调请求被拒绝', async () => {
    const unknown = await request(server.base, '/api/payments/notify/unknown', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'payment.paid' }),
    });
    expect(unknown.status).toBe(404);

    const raw = JSON.stringify({ event: 'payment.refunded' });
    const ts = String(Date.now());
    const ignored = await sendNotify({ event: 'payment.refunded' }, { raw, timestamp: ts, signature: sign(raw, ts) });
    expect(ignored.response.status).toBe(200);
    expect(ignored.payload.ignored).toBe(true);
  });
});
