// 保证金全链路：发单要缴、接单要缴、金额下限 10 元、完成/取消退回、跑路没收、抢单失败退回。
// 这个文件是唯一打开 DEPOSIT_REQUIRED=1 的用例集（其它老用例默认关掉，避免每个都先缴一遍钱）。

import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

async function promoteToAdmin(userId) {
  const data = JSON.parse(readFileSync(server.authFile, 'utf8'));
  data.users.find((item) => item.id === userId).role = 'ADMIN';
  writeFileSync(server.authFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function orderBody(overrides = {}) {
  return {
    title: '保证金测试订单',
    description: '这是一段足够长的订单描述，用于保证金链路的端到端测试。',
    location: '上海浦东',
    priceCents: 2000,
    ...overrides,
  };
}

async function createOrder(cookie, overrides) {
  const response = await postJson(server.base, '/api/orders', orderBody(overrides), cookie);
  const payload = await response.json().catch(() => ({}));
  return { response, order: payload.order };
}

async function payDeposit(cookie, orderId, role, amountCents) {
  const body = { orderId, role };
  if (amountCents !== undefined) body.amountCents = amountCents;
  const created = await postJson(server.base, '/api/payments/deposit', body, cookie);
  const createdPayload = await created.json().catch(() => ({}));
  return { created, createdPayload };
}

async function createAndPay(cookie, orderId, role, amountCents) {
  const { created, createdPayload } = await payDeposit(cookie, orderId, role, amountCents);
  expect([200, 201]).toContain(created.status);
  const payment = createdPayload.payment;
  const confirmed = await postJson(server.base, `/api/payments/${payment.id}/confirm`, {}, cookie);
  const payload = await confirmed.json().catch(() => ({}));
  return { confirmed, payload, payment };
}

async function getOrder(orderId, cookie = '') {
  const response = await getJson(server.base, `/api/orders/${orderId}`, cookie);
  const payload = await response.json().catch(() => ({}));
  return { response, order: payload.order };
}

beforeAll(async () => {
  server = await startServer({ DEPOSIT_REQUIRED: '1' });
});

afterAll(async () => {
  await server.stop();
});

describe('保证金：发单侧', () => {
  it('发单先落待缴保证金，缴完才进大厅', async () => {
    const buyer = await registerUser(server.base, { name: '保证金买家' });
    const created = await createOrder(buyer.cookie);
    expect(created.response.status).toBe(201);
    expect(created.order.status).toBe('PENDING_DEPOSIT');
    expect(created.order.depositCents).toBe(1000);
    expect(created.order.buyerDeposit.status).toBe('UNPAID');

    // 没缴钱之前大厅里看不到这一单。
    const hall = await getJson(server.base, '/api/orders?status=OPEN&limit=50');
    const hallPayload = await hall.json();
    expect(hallPayload.orders.some((item) => item.id === created.order.id)).toBe(false);

    const paid = await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    expect(paid.confirmed.status).toBe(200);
    expect(paid.payload.order.status).toBe('OPEN');
    expect(paid.payload.order.buyerDeposit.status).toBe('PAID');
    expect(paid.payload.order.buyerDeposit.amountCents).toBe(1000);

    const after = await getJson(server.base, '/api/orders?status=OPEN&limit=50');
    const afterPayload = await after.json();
    expect(afterPayload.orders.some((item) => item.id === created.order.id)).toBe(true);
  });

  it('发布保证金低于 10 元被拒（400）', async () => {
    const buyer = await registerUser(server.base, { name: '低价保证金买家' });
    const created = await createOrder(buyer.cookie, { depositCents: 500 });
    expect(created.response.status).toBe(400);

    // 建单后再想按 5 元付款也不行：金额闸门在支付接口上再挡一次。
    const normal = await createOrder(buyer.cookie);
    const cheap = await payDeposit(buyer.cookie, normal.order.id, 'BUYER', 500);
    expect(cheap.created.status).toBe(400);
    expect(cheap.createdPayload.error).toContain('10');
  });

  it('多缴按用户填的金额记账', async () => {
    const buyer = await registerUser(server.base, { name: '多缴保证金买家' });
    const created = await createOrder(buyer.cookie, { depositCents: 5000 });
    expect(created.order.depositCents).toBe(5000);
    const paid = await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    expect(paid.payload.order.buyerDeposit.amountCents).toBe(5000);
  });

  it('重复支付幂等：同一笔流水只记一次', async () => {
    const buyer = await registerUser(server.base, { name: '幂等买家' });
    const created = await createOrder(buyer.cookie);
    const { createdPayload } = await payDeposit(buyer.cookie, created.order.id, 'BUYER');
    const paymentId = createdPayload.payment.id;
    const first = await postJson(server.base, `/api/payments/${paymentId}/confirm`, {}, buyer.cookie);
    const second = await postJson(server.base, `/api/payments/${paymentId}/confirm`, {}, buyer.cookie);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const secondPayload = await second.json();
    expect(secondPayload.alreadyPaid).toBe(true);
  });
});

describe('保证金：接单侧', () => {
  it('没缴接单保证金的抢单被拒（402）', async () => {
    const buyer = await registerUser(server.base, { name: '未缴买家' });
    const provider = await registerUser(server.base, { name: '未缴接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');

    const claim = await postJson(server.base, `/api/orders/${created.order.id}/claim`, {}, provider.cookie);
    expect(claim.status).toBe(402);
  });

  it('对不存在的订单点接单返回 404，而不是先要保证金（402）', async () => {
    const provider = await registerUser(server.base, { name: '接单边界测试' });
    const claim = await postJson(server.base, '/api/orders/ord_not_exist_404/claim', {}, provider.cookie);
    const payload = await claim.json().catch(() => ({}));
    expect(claim.status).toBe(404);
    expect(payload.error).toContain('订单不存在');
  });

  it('缴完接单保证金后自动完成抢单', async () => {
    const buyer = await registerUser(server.base, { name: '接单买家' });
    const provider = await registerUser(server.base, { name: '缴钱接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');

    const paid = await createAndPay(provider.cookie, created.order.id, 'PROVIDER');
    expect(paid.confirmed.status).toBe(200);
    expect(paid.payload.order.status).toBe('CLAIMED');
    expect(paid.payload.order.providerDeposit.status).toBe('PAID');

    const detail = await getOrder(created.order.id, buyer.cookie);
    expect(detail.order.providerDeposit.status).toBe('PAID');
  });

  it('两个人抢同一单：后付钱的人拿回保证金，单子仍在先到者手上', async () => {
    const buyer = await registerUser(server.base, { name: '抢单买家' });
    const first = await registerUser(server.base, { name: '先到接单者' });
    const second = await registerUser(server.base, { name: '后到接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');

    // 两个人都先在大厅点开支付页、各自拿到一笔待支付流水（真实的并发窗口就是这样）。
    const firstPay = await payDeposit(first.cookie, created.order.id, 'PROVIDER');
    const secondPay = await payDeposit(second.cookie, created.order.id, 'PROVIDER');
    const firstPayment = firstPay.createdPayload.payment;
    const secondPayment = secondPay.createdPayload.payment;
    expect(firstPayment.id).toBeTruthy();
    expect(secondPayment.id).toBeTruthy();

    const a = await postJson(server.base, `/api/payments/${firstPayment.id}/confirm`, {}, first.cookie);
    expect(a.status).toBe(200);

    const conflict = await postJson(server.base, `/api/payments/${secondPayment.id}/confirm`, {}, second.cookie);
    const conflictPayload = await conflict.json();
    expect(conflict.status).toBe(409);
    expect(conflictPayload.error).toContain('保证金已退回');

    // 后到者的钱已经退回，订单仍然属于先到者。
    const summary = await getJson(
      server.base,
      `/api/payments/summary?orderId=${created.order.id}&role=PROVIDER`,
      second.cookie
    );
    const summaryPayload = await summary.json();
    expect(summaryPayload.payment.status).toBe('REFUNDED');
    const detail = await getOrder(created.order.id, buyer.cookie);
    const aPayload = await a.json();
    expect(detail.order.providerId).toBe(aPayload.order.providerId);

    // 先到者仍在履约：他的保证金必须还是 PAID，不能被后到者的退款连带退掉。
    const winner = await getJson(
      server.base,
      `/api/payments/summary?orderId=${created.order.id}&role=PROVIDER`,
      first.cookie
    ).then((r) => r.json());
    expect(winner.payment.status).toBe('PAID');
    expect(detail.order.providerDeposit.status).toBe('PAID');
  });

  it('接单人重复确认支付保持幂等：不误退保证金，订单仍归本人', async () => {
    const buyer = await registerUser(server.base, { name: '重复确认买家' });
    const provider = await registerUser(server.base, { name: '重复确认接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    const paid = await createAndPay(provider.cookie, created.order.id, 'PROVIDER');
    expect(paid.confirmed.status).toBe(200);
    expect(paid.payload.order.status).toBe('CLAIMED');

    // 双击 / 网络重试：同一笔流水再确认一次。
    const again = await postJson(server.base, `/api/payments/${paid.payment.id}/confirm`, {}, provider.cookie);
    const againPayload = await again.json();
    expect(again.status).toBe(200);
    expect(againPayload.ok).toBe(true);
    expect(againPayload.alreadyPaid).toBe(true);
    expect(againPayload.order.status).toBe('CLAIMED');

    const detail = await getOrder(created.order.id, buyer.cookie);
    expect(detail.order.providerId).toBe(paid.payload.order.providerId);
    expect(detail.order.providerDeposit.status).toBe('PAID');
    const summary = await getJson(
      server.base,
      `/api/payments/summary?orderId=${created.order.id}&role=PROVIDER`,
      provider.cookie
    ).then((r) => r.json());
    expect(summary.payment.status).toBe('PAID');
  });
});

describe('保证金：结算', () => {
  it('订单完成：双方保证金都退回', async () => {
    const buyer = await registerUser(server.base, { name: '完成买家' });
    const provider = await registerUser(server.base, { name: '完成接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    await createAndPay(provider.cookie, created.order.id, 'PROVIDER');
    await postJson(server.base, `/api/orders/${created.order.id}/start`, {}, provider.cookie);
    const done = await postJson(server.base, `/api/orders/${created.order.id}/complete`, {}, buyer.cookie);
    expect(done.status).toBe(200);

    const detail = await getOrder(created.order.id, buyer.cookie);
    expect(detail.order.status).toBe('COMPLETED');
    expect(detail.order.buyerDeposit.status).toBe('REFUNDED');
    expect(detail.order.providerDeposit.status).toBe('REFUNDED');
  });

  it('订单取消：发单方保证金退回', async () => {
    const buyer = await registerUser(server.base, { name: '取消买家' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    const cancelled = await postJson(server.base, `/api/orders/${created.order.id}/cancel`, { reason: '临时不做了' }, buyer.cookie);
    expect(cancelled.status).toBe(200);
    const detail = await getOrder(created.order.id, buyer.cookie);
    expect(detail.order.status).toBe('CANCELLED');
    expect(detail.order.buyerDeposit.status).toBe('REFUNDED');
  });

  it('接单人开始服务后跑路：其保证金没收，发单方退回', async () => {
    const buyer = await registerUser(server.base, { name: '跑路买家' });
    const provider = await registerUser(server.base, { name: '跑路接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    await createAndPay(provider.cookie, created.order.id, 'PROVIDER');
    await postJson(server.base, `/api/orders/${created.order.id}/start`, {}, provider.cookie);
    const exit = await postJson(
      server.base,
      `/api/orders/${created.order.id}/release`,
      { reason: '临时有事做不了' },
      provider.cookie
    );
    expect(exit.status).toBe(200);

    const detail = await getOrder(created.order.id, buyer.cookie);
    expect(detail.order.status).toBe('CANCELLED');
    expect(detail.order.providerDeposit.status).toBe('FORFEITED');
    expect(detail.order.buyerDeposit.status).toBe('REFUNDED');
  });

  it('待缴保证金的单可以直接取消或删除', async () => {
    const buyer = await registerUser(server.base, { name: '待缴清理买家' });
    const cancelledOrder = await createOrder(buyer.cookie);
    const cancelled = await postJson(
      server.base,
      `/api/orders/${cancelledOrder.order.id}/cancel`,
      { reason: '先不发了' },
      buyer.cookie
    );
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).order.status).toBe('CANCELLED');

    const deletedOrder = await createOrder(buyer.cookie);
    // 删除走 DELETE 方法。
    const viaDelete = await fetch(`${server.base}/api/orders/${deletedOrder.order.id}`, {
      method: 'DELETE',
      headers: { cookie: buyer.cookie, accept: 'application/json' },
    });
    expect(viaDelete.status).toBe(200);
    const gone = await getOrder(deletedOrder.order.id, buyer.cookie);
    expect(gone.response.status).toBe(404);
  });

  it('接单人放弃（未开始服务）：保证金退回，订单回到大厅', async () => {
    const buyer = await registerUser(server.base, { name: '放弃买家' });
    const provider = await registerUser(server.base, { name: '放弃接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    await createAndPay(provider.cookie, created.order.id, 'PROVIDER');

    const release = await postJson(server.base, `/api/orders/${created.order.id}/release`, { reason: '看错时间' }, provider.cookie);
    expect(release.status).toBe(200);
    const detail = await getOrder(created.order.id, buyer.cookie);
    expect(detail.order.status).toBe('OPEN');
    expect(detail.order.providerDeposit.status).toBe('REFUNDED');
    expect(detail.order.buyerDeposit.status).toBe('PAID');
  });

  it('待缴保证金超时未支付：订单自动关闭', async () => {
    // 单开一个实例：保证金 TTL 压到 0.7 秒、扫单节流关掉，不然要等 24 小时。
    const quick = await startServer({
      DEPOSIT_REQUIRED: '1',
      ORDER_SWEEP_INTERVAL_MS: '0',
      ORDER_DEPOSIT_TTL_HOURS: '0.0002',
    });
    try {
      const buyer = await registerUser(quick.base, { name: '超时买家' });
      const created = await postJson(quick.base, '/api/orders', orderBody(), buyer.cookie);
      const createdPayload = await created.json();
      expect(created.status).toBe(201);
      expect(createdPayload.order.status).toBe('PENDING_DEPOSIT');

      await new Promise((resolve) => setTimeout(resolve, 1400));

      const detail = await getJson(quick.base, `/api/orders/${createdPayload.order.id}`, buyer.cookie);
      const detailPayload = await detail.json();
      expect(detailPayload.order.status).toBe('CANCELLED');
      expect(detailPayload.order.cancelReason).toContain('保证金');
      expect(detailPayload.order.autoClosed).toBe(true);
    } finally {
      await quick.stop();
    }
  });
});

describe('保证金：封禁清理', () => {
  async function setupStarted() {
    const admin = await registerUser(server.base, { name: '保证金维护员' });
    await promoteToAdmin(admin.payload.user.id);
    const buyer = await registerUser(server.base, { name: '封禁保证金买家' });
    const provider = await registerUser(server.base, { name: '封禁保证金接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    await createAndPay(provider.cookie, created.order.id, 'PROVIDER');
    await postJson(server.base, `/api/orders/${created.order.id}/start`, {}, provider.cookie);
    return { admin, buyer, provider, orderId: created.order.id };
  }

  it('封禁发单方：进行中订单关闭，双方保证金都退回', async () => {
    const { admin, buyer, provider, orderId } = await setupStarted();
    const ban = await postJson(
      server.base,
      `/api/admin/users/${buyer.payload.user.id}/ban`,
      { banned: true, reason: '违规发单' },
      admin.cookie
    );
    expect(ban.status).toBe(200);
    const detail = await getOrder(orderId, admin.cookie);
    expect(detail.order.status).toBe('CANCELLED');
    expect(detail.order.buyerDeposit.status).toBe('REFUNDED');
    expect(detail.order.providerDeposit.status).toBe('REFUNDED');
    const providerSummary = await getJson(
      server.base,
      `/api/payments/summary?orderId=${orderId}&role=PROVIDER`,
      provider.cookie
    ).then((r) => r.json());
    expect(providerSummary.payment.status).toBe('REFUNDED');
  });

  it('封禁接单人（进行中）：服务中止，发单方退回、接单人没收', async () => {
    const { admin, provider, orderId } = await setupStarted();
    const ban = await postJson(
      server.base,
      `/api/admin/users/${provider.payload.user.id}/ban`,
      { banned: true, reason: '接单后失联' },
      admin.cookie
    );
    expect(ban.status).toBe(200);
    const payload = await ban.json();
    expect(payload.cleanup.orders.abandoned).toBe(1);
    const detail = await getOrder(orderId, admin.cookie);
    expect(detail.order.status).toBe('CANCELLED');
    expect(detail.order.cancelledBy).toBe('SYSTEM');
    expect(detail.order.buyerDeposit.status).toBe('REFUNDED');
    expect(detail.order.providerDeposit.status).toBe('FORFEITED');
  });

  it('封禁接单人（已接未开始）：订单释放，只退他本人那笔，新接单人正常完成后退款', async () => {
    const admin = await registerUser(server.base, { name: '释放保证金维护员' });
    await promoteToAdmin(admin.payload.user.id);
    const buyer = await registerUser(server.base, { name: '释放保证金买家' });
    const bannedProvider = await registerUser(server.base, { name: '释放保证金旧接单者' });
    const nextProvider = await registerUser(server.base, { name: '释放保证金新接单者' });
    const created = await createOrder(buyer.cookie);
    await createAndPay(buyer.cookie, created.order.id, 'BUYER');
    await createAndPay(bannedProvider.cookie, created.order.id, 'PROVIDER');

    const ban = await postJson(
      server.base,
      `/api/admin/users/${bannedProvider.payload.user.id}/ban`,
      { banned: true, reason: '接单后失联' },
      admin.cookie
    );
    expect(ban.status).toBe(200);
    let detail = await getOrder(created.order.id, admin.cookie);
    expect(detail.order.status).toBe('OPEN');
    expect(detail.order.providerId).toBeNull();
    expect(detail.order.providerDeposit.status).toBe('REFUNDED');
    expect(detail.order.buyerDeposit.status).toBe('PAID');

    // 新接单人缴款接单并完成：发单方与新接单人的保证金都应退回。
    const next = await createAndPay(nextProvider.cookie, created.order.id, 'PROVIDER');
    expect(next.confirmed.status).toBe(200);
    await postJson(server.base, `/api/orders/${created.order.id}/start`, {}, nextProvider.cookie);
    const done = await postJson(server.base, `/api/orders/${created.order.id}/complete`, {}, buyer.cookie);
    expect(done.status).toBe(200);
    detail = await getOrder(created.order.id, buyer.cookie);
    expect(detail.order.buyerDeposit.status).toBe('REFUNDED');
    expect(detail.order.providerDeposit.status).toBe('REFUNDED');
    const nextSummary = await getJson(
      server.base,
      `/api/payments/summary?orderId=${created.order.id}&role=PROVIDER`,
      nextProvider.cookie
    ).then((r) => r.json());
    expect(nextSummary.payment.status).toBe('REFUNDED');
  });
});
