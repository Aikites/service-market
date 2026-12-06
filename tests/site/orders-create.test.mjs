import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

function futureIso(days = 1) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('T-004 订单创建与列表', () => {
  it('登录用户能创建 OPEN 订单，并出现在大厅', async () => {
    const buyer = await registerUser(server.base, { name: '发单方' });
    expect(buyer.response.status).toBe(201);

    const response = await postJson(
      server.base,
      '/api/orders',
      {
        title: '帮我搬一个书架',
        description: '六楼无电梯，大约一小时，请带工具。',
        location: '浦东新区某某路',
        priceCents: 620,
        scheduledAt: futureIso(2),
      },
      buyer.cookie
    );
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(payload.ok).toBe(true);
    expect(payload.order.status).toBe('OPEN');
    expect(payload.order.buyerId).toBeTruthy();
    // 订单与论坛分离：建单不再返回讨论帖 id。
    expect(payload.order).not.toHaveProperty('threadId');

    const list = await getJson(server.base, '/api/orders?status=OPEN');
    const listPayload = await list.json();
    expect(list.status).toBe(200);
    expect(listPayload.orders.some((order) => order.id === payload.order.id)).toBe(true);

    const detail = await getJson(server.base, `/api/orders/${payload.order.id}`);
    expect(detail.status).toBe(200);
  });

  it('未登录 401，字段非法 400', async () => {
    const anonymous = await postJson(server.base, '/api/orders', {
      title: '测试订单',
      description: '这是一段足够长的描述文本。',
      location: '上海',
      priceCents: 100,
    });
    expect(anonymous.status).toBe(401);

    const buyer = await registerUser(server.base, { name: '校验用户' });
    const bad = await postJson(
      server.base,
      '/api/orders',
      { title: '短', description: '短', location: 'X', priceCents: 0 },
      buyer.cookie
    );
    expect(bad.status).toBe(400);
  });

  it('小额订单正常放行，非法时间会被拒绝', async () => {
    const buyer = await registerUser(server.base, { name: '预算用户' });
    // v8 起取消了单笔 ¥8 上限；v16 起补了 100 万元上限（边界见 orders-guard.test.mjs）。
    const over = await postJson(
      server.base,
      '/api/orders',
      {
        title: '预算很高也不拦',
        description: '这是一段足够长的描述文本。',
        location: '上海',
        priceCents: 801,
      },
      buyer.cookie
    );
    expect(over.status).toBe(201);

    const past = await postJson(
      server.base,
      '/api/orders',
      {
        title: '时间已过',
        description: '这是一段足够长的描述文本。',
        location: '上海',
        priceCents: 100,
        scheduledAt: '2020-01-01T00:00:00.000Z',
      },
      buyer.cookie
    );
    expect(past.status).toBe(400);
  });
});
