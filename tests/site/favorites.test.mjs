import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteJson, getJson, postJson, registerUser, startServer } from './helpers.mjs';

// 收藏：订单与帖子都要能收藏、幂等、取消；删除后的目标仍留在列表里并标记 missing。
let server;
let alice;
let bob;
let order;

beforeAll(async () => {
  server = await startServer();
  alice = await registerUser(server.base, { name: '收藏甲' });
  bob = await registerUser(server.base, { name: '收藏乙' });
  const created = await postJson(
    server.base,
    '/api/orders',
    {
      title: '收藏测试订单',
      description: '一段足够长的描述，用来验证收藏功能是否正常工作。',
      location: '上海杨浦',
      priceCents: 800,
    },
    alice.cookie
  );
  expect(created.status).toBe(201);
  order = (await created.json()).order;
});

afterAll(async () => {
  await server.stop();
});

describe('收藏', () => {
  it('未登录不能收藏', async () => {
    const response = await postJson(server.base, '/api/favorites', { kind: 'ORDER', targetId: order.id }, '');
    expect(response.status).toBe(401);
  });

  it('收藏订单幂等：重复提交不报错也不重复计数', async () => {
    const first = await postJson(server.base, '/api/favorites', { kind: 'ORDER', targetId: order.id }, bob.cookie);
    expect(first.status).toBe(201);
    expect((await first.json()).created).toBe(true);

    const again = await postJson(server.base, '/api/favorites', { kind: 'ORDER', targetId: order.id }, bob.cookie);
    expect(again.status).toBe(200);
    const payload = await again.json();
    expect(payload.created).toBe(false);
    expect(payload.total).toBe(1);

    const ids = await (await getJson(server.base, '/api/favorites/ids?kind=ORDER', bob.cookie)).json();
    expect(ids.ids).toEqual([order.id]);
  });

  it('列表返回摘要：标题、状态与链接', async () => {
    const response = await getJson(server.base, '/api/favorites', bob.cookie);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.total).toBe(1);
    expect(payload.items[0]).toMatchObject({
      kind: 'ORDER',
      targetId: order.id,
      title: '收藏测试订单',
      status: 'OPEN',
      missing: false,
    });
    expect(payload.items[0].url).toBe('/orders/' + order.id);
  });

  it('不能收藏不存在或已删除的目标', async () => {
    const missing = await postJson(server.base, '/api/favorites', { kind: 'ORDER', targetId: 'ord_nope123456' }, bob.cookie);
    expect(missing.status).toBe(404);

    await deleteJson(server.base, `/api/orders/${order.id}`, alice.cookie);

    const after = await postJson(server.base, '/api/favorites', { kind: 'ORDER', targetId: order.id }, bob.cookie);
    expect(after.status).toBe(404);
  });

  it('目标删除后收藏仍在，但被标记为 missing，且可移除', async () => {
    const list = await (await getJson(server.base, '/api/favorites', bob.cookie)).json();
    expect(list.total).toBe(1);
    expect(list.items[0].missing).toBe(true);
    expect(list.items[0].title).toBe('订单已删除');

    const removed = await deleteJson(server.base, `/api/favorites/ORDER/${order.id}`, bob.cookie);
    expect(removed.status).toBe(200);
    const after = await (await getJson(server.base, '/api/favorites', bob.cookie)).json();
    expect(after.total).toBe(0);
  });

  it('非法类型被拒', async () => {
    const response = await postJson(server.base, '/api/favorites', { kind: 'USER', targetId: 'usr_x' }, bob.cookie);
    expect(response.status).toBe(400);
  });

  it('收藏帖子走同一套接口', async () => {
    const thread = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'chat', title: '收藏测试帖子', content: '这是一段足够长的帖子正文，用来验证帖子收藏。' },
      alice.cookie
    );
    expect(thread.status).toBe(201);
    const created = (await thread.json()).thread;

    const saved = await postJson(server.base, '/api/favorites', { kind: 'THREAD', targetId: created.id }, bob.cookie);
    expect(saved.status).toBe(201);

    const all = await (await getJson(server.base, '/api/favorites', bob.cookie)).json();
    expect(all.total).toBe(1);
    expect(all.items[0]).toMatchObject({ kind: 'THREAD', title: '收藏测试帖子', url: '/forum/thread/' + created.id });
  });
});
