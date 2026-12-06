import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

async function forumSnapshot() {
  const response = await getJson(server.base, '/api/forum/threads?page=1&pageSize=50');
  const payload = await response.json();
  expect(response.status).toBe(200);
  return payload;
}

async function orderTotal() {
  const response = await getJson(server.base, '/api/orders?limit=1');
  const payload = await response.json();
  expect(response.status).toBe(200);
  return payload.total;
}

describe('订单与论坛分离', () => {
  it('建单不会在论坛生成帖子，订单也不再带 threadId', async () => {
    const buyer = await registerUser(server.base, { name: '分离买家' });
    const before = await forumSnapshot();

    const response = await postJson(
      server.base,
      '/api/orders',
      {
        title: '分离测试订单：代取快递',
        description: '这是一段足够长的订单描述，用于验证建单不会写论坛。',
        location: '上海静安',
        priceCents: 300,
      },
      buyer.cookie
    );
    const payload = await response.json();
    expect(response.status).toBe(201);
    expect(payload.order).not.toHaveProperty('threadId');

    const after = await forumSnapshot();
    expect(after.total).toBe(before.total);
    expect(after.items.some((thread) => thread.title.includes('分离测试订单'))).toBe(false);
    expect(after.items.some((thread) => thread.refId === payload.order.id)).toBe(false);
  });

  it('改单、删单都不会读写论坛数据', async () => {
    const buyer = await registerUser(server.base, { name: '分离改单买家' });
    const created = await postJson(
      server.base,
      '/api/orders',
      {
        title: '分离测试：改标题前',
        description: '这是一段足够长的订单描述，用于验证改单不碰论坛。',
        location: '上海徐汇',
        priceCents: 800,
      },
      buyer.cookie
    );
    const order = (await created.json()).order;
    const before = await forumSnapshot();

    const patched = await fetch(`${server.base}/api/orders/${order.id}`, {
      method: 'PATCH',
      headers: { cookie: buyer.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '分离测试：改标题后', priceCents: 1200 }),
    });
    expect(patched.status).toBe(200);
    const afterPatch = await forumSnapshot();
    expect(afterPatch.total).toBe(before.total);

    const removed = await fetch(`${server.base}/api/orders/${order.id}`, {
      method: 'DELETE',
      headers: { cookie: buyer.cookie },
    });
    expect(removed.status).toBe(200);
    const afterDelete = await forumSnapshot();
    expect(afterDelete.total).toBe(before.total);
    expect(afterDelete.items.map((thread) => thread.id)).toEqual(before.items.map((thread) => thread.id));
  });

  it('论坛发帖也不会影响发单大厅的订单', async () => {
    const user = await registerUser(server.base, { name: '分离发帖用户' });
    const before = await orderTotal();

    const created = await postJson(
      server.base,
      '/api/forum/threads',
      {
        boardSlug: 'chat',
        title: '分离测试：论坛独立发帖',
        content: '这是论坛里的普通帖子，不应该影响发单大厅的订单数据。',
      },
      user.cookie
    );
    expect(created.status).toBe(201);

    const after = await orderTotal();
    expect(after).toBe(before);
  });
});
