import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, registerUser, startServer } from './helpers.mjs';

let server;

function makeBody(overrides = {}) {
  return {
    title: '抢单测试订单',
    description: '这是一段足够长的订单描述，用于抢单测试。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function createOrder(cookie, overrides) {
  const response = await postJson(server.base, '/api/orders', makeBody(overrides), cookie);
  const payload = await response.json();
  expect(response.status).toBe(201);
  return payload.order;
}

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('T-004 先到先得接单', () => {
  it('服务商接单成功，发单方不能接自己的单，第二个服务商 409', async () => {
    const buyer = await registerUser(server.base, { name: '抢单买家' });
    const providerA = await registerUser(server.base, { name: '服务商A' });
    const providerB = await registerUser(server.base, { name: '服务商B' });
    const order = await createOrder(buyer.cookie);

    const buyerClaim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, buyer.cookie);
    expect(buyerClaim.status).toBe(403);

    const a = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, providerA.cookie);
    const aPayload = await a.json();
    expect(a.status).toBe(200);
    expect(aPayload.order.status).toBe('CLAIMED');
    expect(aPayload.order.providerId).toBeTruthy();

    const b = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, providerB.cookie);
    expect(b.status).toBe(409);
  });

  it('未登录接单 401', async () => {
    const buyer = await registerUser(server.base, { name: '未登录买家' });
    const order = await createOrder(buyer.cookie);
    const response = await postJson(server.base, `/api/orders/${order.id}/claim`, {});
    expect(response.status).toBe(401);
  });

  it('两个并发接单只有一个成功', async () => {
    const buyer = await registerUser(server.base, { name: '并发买家' });
    const providerA = await registerUser(server.base, { name: '并发A' });
    const providerB = await registerUser(server.base, { name: '并发B' });
    const order = await createOrder(buyer.cookie);

    const [a, b] = await Promise.all([
      postJson(server.base, `/api/orders/${order.id}/claim`, {}, providerA.cookie),
      postJson(server.base, `/api/orders/${order.id}/claim`, {}, providerB.cookie),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
  });
});
