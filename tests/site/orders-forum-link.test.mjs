import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('T-004 订单讨论帖联动', () => {
  it('创建订单会自动生成 demand 板块讨论帖，refType=ORDER/refId=订单 id', async () => {
    const buyer = await registerUser(server.base, { name: '讨论买家' });
    const response = await postJson(
      server.base,
      '/api/orders',
      {
        title: '讨论联动订单',
        description: '这是一段足够长的订单描述，用于讨论帖联动测试。',
        location: '上海静安',
        priceCents: 300,
      },
      buyer.cookie
    );
    const payload = await response.json();
    expect(response.status).toBe(201);
    const order = payload.order;
    expect(order.threadId).toMatch(/^thr_/);

    const thread = await getJson(server.base, `/api/forum/threads/${order.threadId}`);
    const threadPayload = await thread.json();
    expect(thread.status).toBe(200);
    expect(threadPayload.thread.refType).toBe('ORDER');
    expect(threadPayload.thread.refId).toBe(order.id);
    expect(threadPayload.thread.boardSlug).toBe('demand');
    expect(threadPayload.thread.title).toContain('订单讨论');

    const orders = await getJson(server.base, '/api/orders?status=OPEN');
    const ordersPayload = await orders.json();
    expect(ordersPayload.orders.find((item) => item.id === order.id).threadId).toBe(order.threadId);
  });
});
