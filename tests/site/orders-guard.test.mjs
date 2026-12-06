import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

function orderBody(overrides = {}) {
  return {
    title: '上限与脱敏测试单',
    description: '这是一段足够长的订单描述文本。',
    location: '上海',
    priceCents: 620,
    ...overrides,
  };
}

describe('金额上限', () => {
  it('100 万元整可以发单，超过 1 分就 400', async () => {
    const buyer = await registerUser(server.base, { name: '大额发单方' });

    const exact = await postJson(server.base, '/api/orders', orderBody({ priceCents: 100_000_000 }), buyer.cookie);
    expect(exact.status).toBe(201);

    const over = await postJson(server.base, '/api/orders', orderBody({ priceCents: 100_000_001 }), buyer.cookie);
    expect(over.status).toBe(400);
    expect((await over.json()).error).toContain('1000000');

    // 以前实测能建出 9 亿元的假单，顺便把老边界钉住。
    const absurd = await postJson(
      server.base,
      '/api/orders',
      orderBody({ priceCents: Number.MAX_SAFE_INTEGER }),
      buyer.cookie
    );
    expect(absurd.status).toBe(400);
  });
});

describe('匿名访问不暴露用户 id', () => {
  it('匿名看列表/详情只有昵称，登录后才能拿到 buyerId', async () => {
    const buyer = await registerUser(server.base, { name: '匿名测试发单方' });
    const other = await registerUser(server.base, { name: '匿名测试路人' });

    const created = await postJson(server.base, '/api/orders', orderBody({ title: '匿名脱敏测试单' }), buyer.cookie);
    const orderId = (await created.json()).order.id;

    const anonymous = await getJson(server.base, `/api/orders/${orderId}`).then((r) => r.json());
    expect(anonymous.order.buyerId).toBeNull();
    expect(anonymous.order.providerId).toBeNull();
    expect(anonymous.order.buyerName).toBe('匿名测试发单方');

    const list = await getJson(server.base, '/api/orders?q=匿名脱敏').then((r) => r.json());
    const found = list.orders.find((order) => order.id === orderId);
    expect(found).toBeTruthy();
    expect(found.buyerId).toBeNull();

    const loggedIn = await getJson(server.base, `/api/orders/${orderId}`, other.cookie).then((r) => r.json());
    expect(loggedIn.order.buyerId).toBe(buyer.payload.user.id);
  });
});
