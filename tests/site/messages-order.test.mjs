// tests/site/messages-order.test.mjs —— 私信附带订单卡片。
//
// 规则：
//   - 只能附上「自己发布」的订单（orderId 归属校验）；
//   - 卡片按订单当前状态渲染（订单只改状态、不物理删除）；
//   - 正文可以为空，仅发一张卡片。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let alice;
let bob;

function orderBody(overrides = {}) {
  return {
    title: '私信附单测试订单',
    description: '这是一段足够长的订单描述，用于私信附单测试。',
    location: '上海浦东',
    priceCents: 880,
    ...overrides,
  };
}

beforeAll(async () => {
  server = await startServer();
  alice = await registerUser(server.base, { name: '附单发单人' });
  bob = await registerUser(server.base, { name: '附单收单人' });
});

afterAll(async () => {
  await server.stop();
});

describe('私信附带订单', () => {
  it('可以附上自己发布的订单，卡片随订单状态更新', async () => {
    const created = await postJson(server.base, '/api/orders', orderBody(), alice.cookie);
    const order = (await created.json()).order;
    expect(created.status).toBe(201);

    const bobId = JSON.parse(await (await getJson(server.base, '/api/auth/me', bob.cookie)).text()).user.id;

    const sent = await postJson(
      server.base,
      `/api/messages/with/${bobId}`,
      { body: '这个单你看看能不能接', orderId: order.id },
      alice.cookie
    );
    const sentBody = await sent.json();
    expect(sent.status, JSON.stringify(sentBody)).toBe(201);
    expect(sentBody.message.order).toBeTruthy();
    expect(sentBody.message.order.id).toBe(order.id);
    expect(sentBody.message.order.title).toBe('私信附单测试订单');
    expect(sentBody.message.order.status).toBe('OPEN');

    // 只发卡片、正文为空也允许
    const cardOnly = await postJson(
      server.base,
      `/api/messages/with/${bobId}`,
      { orderId: order.id },
      alice.cookie
    );
    expect(cardOnly.status).toBe(201);

    // 取消订单后，收单人看到的卡片状态跟着变
    const cancel = await postJson(server.base, `/api/orders/${order.id}/cancel`, { reason: '不做了' }, alice.cookie);
    expect(cancel.status).toBe(200);

    const thread = await getJson(server.base, `/api/messages/with/${JSON.parse(await (await getJson(server.base, '/api/auth/me', alice.cookie)).text()).user.id}`, bob.cookie);
    const threadBody = await thread.json();
    expect(thread.status).toBe(200);
    const cards = threadBody.messages.filter((message) => message.order);
    expect(cards).toHaveLength(2);
    expect(cards[0].order.status).toBe('CANCELLED');
  }, 30000);

  it('不能附上别人的订单或伪造订单 id', async () => {
    const created = await postJson(server.base, '/api/orders', orderBody({ title: '别人的订单' }), bob.cookie);
    const bobOrder = (await created.json()).order;
    const bobId = JSON.parse(await (await getJson(server.base, '/api/auth/me', bob.cookie)).text()).user.id;

    const stolen = await postJson(
      server.base,
      `/api/messages/with/${bobId}`,
      { body: '看这个', orderId: bobOrder.id },
      alice.cookie
    );
    const stolenBody = await stolen.json();
    expect(stolen.status).toBe(403);
    expect(stolenBody.error).toContain('自己发布');

    const missing = await postJson(
      server.base,
      `/api/messages/with/${bobId}`,
      { body: '看这个', orderId: 'ord_notexist123' },
      alice.cookie
    );
    expect(missing.status).toBe(404);

    const empty = await postJson(server.base, `/api/messages/with/${bobId}`, { body: '' }, alice.cookie);
    expect(empty.status).toBe(400);
  }, 30000);

  it('发单方删单后，历史私信里的卡片不再暴露原标题与金额（B1-7）', async () => {
    const created = await postJson(
      server.base,
      '/api/orders',
      orderBody({ title: '搬家帮手 联系 13800001111', priceCents: 12345 }),
      alice.cookie
    );
    const order = (await created.json()).order;
    expect(created.status).toBe(201);

    const bobId = JSON.parse(await (await getJson(server.base, '/api/auth/me', bob.cookie)).text()).user.id;
    const aliceId = JSON.parse(await (await getJson(server.base, '/api/auth/me', alice.cookie)).text()).user.id;

    const sent = await postJson(
      server.base,
      `/api/messages/with/${bobId}`,
      { body: '先看下这个单，电话在上面', orderId: order.id },
      alice.cookie
    );
    expect(sent.status).toBe(201);
    expect((await sent.json()).message.order.priceCents).toBe(12345);

    // 发单方删单（软删：状态转 DELETED，记录保留）
    const del = await fetch(`${server.base}/api/orders/${order.id}`, {
      method: 'DELETE',
      headers: { accept: 'application/json', cookie: alice.cookie },
    });
    expect(del.status).toBe(200);

    const thread = await getJson(server.base, `/api/messages/with/${aliceId}`, bob.cookie);
    const threadBody = await thread.json();
    expect(thread.status).toBe(200);
    const card = threadBody.messages.find((message) => message.order && message.order.id === order.id);
    expect(card).toBeDefined();
    expect(card.order.title).toBe('订单已删除');
    expect(card.order.status).toBe('DELETED');
    expect(card.order.archived).toBe(true);
    expect(card.order.priceCents).toBeNull();
    // 正文与卡片的存在性保留：留档语义不破，只是原始标题/金额不再下发
    expect(card.body).toBe('先看下这个单，电话在上面');
    expect(JSON.stringify(card)).not.toContain('13800001111');
  }, 30000);
});
