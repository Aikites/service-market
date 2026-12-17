// tests/site/admin-payments.test.mjs —— 管理台保证金/退款流水视图与重推（v43）。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let adminCookie;
let user;
let userCookie;

beforeAll(async () => {
  server = await startServer({
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'Admin-pass-123',
    PAYMENT_PROVIDER: 'sandbox',
    PAYMENT_WEBHOOK_SECRET: 'admin-pay-secret-1',
    PAYMENT_REFUND_WORKER: '0',
  });
  user = await registerUser(server.base, { name: '流水用户' });
  userCookie = user.cookie;
  const storedUsers = JSON.parse(readFileSync(server.authFile, 'utf8')).users;
  const stored = storedUsers.find((item) => item.email === user.email);
  user = { ...user, id: stored.id, name: stored.name };
  const login = await postJson(server.base, '/api/auth/login', {
    email: 'admin@example.com',
    password: 'Admin-pass-123',
  });
  expect(login.status).toBe(200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];

  const now = new Date().toISOString();
  const refund = (overrides) => ({
    status: 'SUCCESS',
    no: 'rf_1_ok',
    requestedAt: now,
    succeededAt: now,
    channelRefundNo: 'sbxrf_1_ok',
    attempts: 1,
    queries: 0,
    lastAttemptAt: now,
    nextTryAt: null,
    error: null,
    manual: false,
    notifyHash: null,
    ...overrides,
  });
  const base = {
    userId: user.id,
    role: 'BUYER',
    amountCents: 1500,
    provider: 'sandbox',
    gatewayTradeNo: null,
    checkoutUrl: null,
    notifyHash: null,
    refundNo: null,
    refund: null,
    method: 'WECHAT',
    createdAt: now,
    updatedAt: now,
    expiresAt: null,
    paidAt: now,
    refundedAt: now,
    forfeitedAt: null,
    settleReason: null,
  };
  writeFileSync(
    join(server.dir, 'payments.json'),
    `${JSON.stringify(
      {
        version: 1,
        payments: [
          {
            ...base,
            id: 'pay_fail',
            orderId: 'ord_fail',
            status: 'REFUNDED',
            gatewayTradeNo: 'sbx_fail',
            refundNo: 'rf_1_fail',
            refund: refund({
              status: 'FAILED',
              no: 'rf_1_fail',
              succeededAt: null,
              channelRefundNo: null,
              attempts: 8,
              nextTryAt: null,
              error: '渠道超时',
              manual: true,
            }),
          },
          {
            ...base,
            id: 'pay_ok',
            orderId: 'ord_ok',
            status: 'REFUNDED',
            gatewayTradeNo: 'sbx_ok',
            refundNo: 'rf_1_ok',
            refund: refund({}),
          },
          {
            ...base,
            id: 'pay_demo',
            orderId: 'ord_demo',
            status: 'REFUNDED',
            provider: 'demo',
            method: 'DEMO',
            refundNo: 'rf_1_demo',
            refund: null,
          },
          { ...base, id: 'pay_pending', orderId: 'ord_pending', status: 'PENDING', paidAt: null, refundedAt: null },
        ],
      },
      null,
      2
    )}\n`
  );
});

afterAll(async () => {
  await server.stop();
});

describe('管理台支付流水与退款重推', () => {
  it('仅管理员可读：匿名 401、普通用户 403；支持状态与退款筛选并返回统计', async () => {
    const anon = await getJson(server.base, '/api/admin/payments');
    expect(anon.status).toBe(401);
    const denied = await getJson(server.base, '/api/admin/payments', userCookie);
    expect(denied.status).toBe(403);

    const all = await getJson(server.base, '/api/admin/payments', adminCookie);
    expect(all.status).toBe(200);
    const allPayload = await all.json();
    expect(allPayload.total).toBe(4);
    expect(allPayload.items).toHaveLength(4);
    expect(allPayload.stats).toMatchObject({
      total: 4,
      pending: 1,
      refunded: 3,
      refundSuccess: 1,
      refundFailed: 1,
      refundManual: 1,
    });
    const failed = allPayload.items.find((item) => item.id === 'pay_fail');
    expect(failed).toMatchObject({ refund: { status: 'FAILED', manual: true, attempts: 8, queries: 0 }, userName: '流水用户' });
    expect(failed.refund.nextTryAt).toBeNull();

    const onlyFailed = await (await getJson(server.base, '/api/admin/payments?refund=FAILED', adminCookie)).json();
    expect(onlyFailed.total).toBe(1);
    expect(onlyFailed.items[0].id).toBe('pay_fail');
    const manual = await (await getJson(server.base, '/api/admin/payments?refund=MANUAL', adminCookie)).json();
    expect(manual.items.map((item) => item.id)).toEqual(['pay_fail']);
    const pending = await (await getJson(server.base, '/api/admin/payments?status=PENDING', adminCookie)).json();
    expect(pending.items.map((item) => item.id)).toEqual(['pay_pending']);
  });

  it('重推退款：重置并立即跑一轮批次，成功后幂等拒绝；无退款任务/不存在返回 409/404', async () => {
    const denied = await postJson(server.base, '/api/admin/payments/pay_fail/retry-refund', {}, userCookie);
    expect(denied.status).toBe(403);

    const retried = await postJson(server.base, '/api/admin/payments/pay_fail/retry-refund', {}, adminCookie);
    expect(retried.status).toBe(200);
    const payload = await retried.json();
    expect(payload.retried).toEqual({ paymentId: 'pay_fail', refundNo: 'rf_1_fail' });
    expect(payload.batch).toMatchObject({ skipped: false });
    expect(payload.batch.attempted).toBe(1);
    expect(payload.payment.refund).toMatchObject({
      status: 'SUCCESS',
      manual: false,
      error: null,
      channelRefundNo: 'sbxrf_1_fail',
    });

    const again = await postJson(server.base, '/api/admin/payments/pay_fail/retry-refund', {}, adminCookie);
    expect(again.status).toBe(409);
    expect((await again.json()).error).toContain('已成功');

    const noRefund = await postJson(server.base, '/api/admin/payments/pay_demo/retry-refund', {}, adminCookie);
    expect(noRefund.status).toBe(409);
    const missing = await postJson(server.base, '/api/admin/payments/pay_nope/retry-refund', {}, adminCookie);
    expect(missing.status).toBe(404);

    const after = await (await getJson(server.base, '/api/admin/payments?refund=SUCCESS', adminCookie)).json();
    expect(after.items.map((item) => item.id)).toEqual(expect.arrayContaining(['pay_fail', 'pay_ok']));
  });
});
