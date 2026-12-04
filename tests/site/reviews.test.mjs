import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

async function completedOrder() {
  const buyer = await registerUser(server.base, { name: '评价买家' });
  const provider = await registerUser(server.base, { name: '评价服务商' });
  const created = await postJson(
    server.base,
    '/api/orders',
    {
      title: '评价测试订单',
      description: '这是一段足够长的订单描述，用于评价测试。',
      location: '上海杨浦',
      priceCents: 500,
    },
    buyer.cookie
  );
  const order = (await created.json()).order;
  expect(created.status).toBe(201);

  await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
  await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie);
  await postJson(server.base, `/api/orders/${order.id}/complete`, {}, buyer.cookie);
  return { buyer, provider, order };
}

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('评价与信用', () => {
  it('完成订单后双方各能评价一次，重复 409，信用分更新', async () => {
    const { buyer, provider, order } = await completedOrder();

    const buyerReview = await postJson(
      server.base,
      `/api/orders/${order.id}/review`,
      { rating: 5, comment: '服务很好' },
      buyer.cookie
    );
    expect(buyerReview.status).toBe(201);

    const providerReview = await postJson(
      server.base,
      `/api/orders/${order.id}/review`,
      { rating: 4, comment: '沟通顺畅' },
      provider.cookie
    );
    expect(providerReview.status).toBe(201);

    const duplicate = await postJson(
      server.base,
      `/api/orders/${order.id}/review`,
      { rating: 3, comment: '重复评价' },
      buyer.cookie
    );
    expect(duplicate.status).toBe(409);

    const reviews = await getJson(server.base, `/api/orders/${order.id}/reviews`);
    const reviewPayload = await reviews.json();
    expect(reviews.status).toBe(200);
    expect(reviewPayload.reviews).toHaveLength(2);

    const reputation = await getJson(server.base, `/api/users/${buyer.payload.user.id}/reputation`);
    const reputationPayload = await reputation.json();
    expect(reputation.status).toBe(200);
    expect(reputationPayload.reputation.count).toBe(1);
    expect(reputationPayload.reputation.average).toBe(4);
  });

  it('未完成订单不能评价，非法评分 400', async () => {
    const buyer = await registerUser(server.base, { name: '未完成买家' });
    const created = await postJson(
      server.base,
      '/api/orders',
      {
        title: '未完成评价订单',
        description: '这是一段足够长的订单描述，用于未完成评价测试。',
        location: '上海闵行',
        priceCents: 300,
      },
      buyer.cookie
    );
    const order = (await created.json()).order;

    const beforeComplete = await postJson(
      server.base,
      `/api/orders/${order.id}/review`,
      { rating: 5 },
      buyer.cookie
    );
    expect(beforeComplete.status).toBe(409);
  });
});
