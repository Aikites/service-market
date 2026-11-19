import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, registerUser, startServer } from './helpers.mjs';

let server;

function makeBody(overrides = {}) {
  return {
    title: '状态机测试订单',
    description: '这是一段足够长的订单描述，用于状态机测试。',
    location: '上海徐汇',
    priceCents: 700,
    ...overrides,
  };
}

async function setupOrder() {
  const buyer = await registerUser(server.base, { name: '状态买家' });
  const provider = await registerUser(server.base, { name: '状态服务商' });
  const created = await postJson(server.base, '/api/orders', makeBody(), buyer.cookie);
  const order = (await created.json()).order;
  expect(created.status).toBe(201);
  return { buyer, provider, order };
}

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('T-004 订单状态机', () => {
  it('CLAIMED → IN_PROGRESS → COMPLETED，且只有正确角色能操作', async () => {
    const { buyer, provider, order } = await setupOrder();

    const claim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
    expect(claim.status).toBe(200);

    const buyerStart = await postJson(server.base, `/api/orders/${order.id}/start`, {}, buyer.cookie);
    expect(buyerStart.status).toBe(403);

    const start = await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie);
    const startPayload = await start.json();
    expect(start.status).toBe(200);
    expect(startPayload.order.status).toBe('IN_PROGRESS');

    const providerComplete = await postJson(server.base, `/api/orders/${order.id}/complete`, {}, provider.cookie);
    expect(providerComplete.status).toBe(403);

    const complete = await postJson(server.base, `/api/orders/${order.id}/complete`, {}, buyer.cookie);
    const completePayload = await complete.json();
    expect(complete.status).toBe(200);
    expect(completePayload.order.status).toBe('COMPLETED');

    const cancel = await postJson(server.base, `/api/orders/${order.id}/cancel`, {}, buyer.cookie);
    expect(cancel.status).toBe(409);
  });

  it('发单方可以取消 OPEN/CLAIMED；服务商不能取消', async () => {
    const { buyer, provider, order } = await setupOrder();

    const providerCancel = await postJson(server.base, `/api/orders/${order.id}/cancel`, {}, provider.cookie);
    expect(providerCancel.status).toBe(403);

    const cancelOpen = await postJson(server.base, `/api/orders/${order.id}/cancel`, { reason: '不做了' }, buyer.cookie);
    const cancelPayload = await cancelOpen.json();
    expect(cancelOpen.status).toBe(200);
    expect(cancelPayload.order.status).toBe('CANCELLED');
  });
});
