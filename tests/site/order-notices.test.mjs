// tests/site/order-notices.test.mjs —— 订单状态三类通知（v21）。
//
// 背景：原来的通知只覆盖「被接单」，订单进入完成 / 取消 / 释放后对方一概不知，
// 发单方不会回来验收，接单人不知道单没了——正好卡住评价率与复购。
//
// 覆盖：
//   1. 发单方取消已接单 → 接单人收 ORDER_CANCELLED，发单方自己不再收；
//   2. 接单人在 CLAIMED 放弃 → 发单方收 ORDER_RELEASED，订单回 OPEN；
//   3. 接单人在 IN_PROGRESS 中途退出 → 发单方收 ORDER_CANCELLED；
//   4. 接单后超时未开始被系统自动释放 → 发单方收 ORDER_RELEASED；
//   5. 超时无人接单被自动关闭 → 发单方收 ORDER_CANCELLED。
//
// 时间旅行不用改 JSON：TTL 压到 0.0001 小时（约 0.36 秒），扫单间隔设 0。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function orderBody(overrides = {}) {
  return {
    title: '通知联动测试订单',
    description: '这是一段足够长的订单描述，用于验证订单状态变化的通知联动。',
    location: '上海徐汇',
    priceCents: 700,
    ...overrides,
  };
}

async function listNotices(base, cookie) {
  const response = await getJson(base, '/api/notifications?limit=50', cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(200);
  return payload.items;
}

// 只挑 meta.orderId 命中的那一条：同一用户在多张单上都会产生同类通知。
async function noticesFor(base, cookie, type, orderId) {
  const items = await listNotices(base, cookie);
  return items.filter((item) => item.type === type && item.meta && item.meta.orderId === orderId);
}

async function createOrder(base, buyer, overrides) {
  const response = await postJson(base, '/api/orders', orderBody(overrides), buyer.cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.order;
}

async function claimOrder(base, order, provider) {
  const response = await postJson(base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
}

describe('订单状态通知（正常 TTL）', () => {
  let server;
  let buyer;
  let provider;

  beforeAll(async () => {
    server = await startServer();
    buyer = await registerUser(server.base, { name: '通知买家' });
    provider = await registerUser(server.base, { name: '通知接单人' });
  });

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('发单方取消已接单 → 接单人收到 ORDER_CANCELLED，操作者自己不收', async () => {
    const order = await createOrder(server.base, buyer);
    await claimOrder(server.base, order, provider);

    const cancelled = await postJson(
      server.base,
      `/api/orders/${order.id}/cancel`,
      { reason: '临时有事，改天再发' },
      buyer.cookie
    );
    expect(cancelled.status).toBe(200);

    const providerNotices = await noticesFor(server.base, provider.cookie, 'ORDER_CANCELLED', order.id);
    expect(providerNotices).toHaveLength(1);
    expect(providerNotices[0].body).toContain('取消');
    expect(providerNotices[0].link).toBe(`/orders/${order.id}`);

    // 取消是发单方自己点的，不该再提醒他一次。
    const buyerCancelled = await noticesFor(server.base, buyer.cookie, 'ORDER_CANCELLED', order.id);
    expect(buyerCancelled).toHaveLength(0);
  }, 30000);

  it('接单人在 CLAIMED 放弃 → 发单方收到 ORDER_RELEASED，订单回 OPEN', async () => {
    const order = await createOrder(server.base, buyer);
    await claimOrder(server.base, order, provider);

    const released = await postJson(
      server.base,
      `/api/orders/${order.id}/release`,
      { reason: '距离太远，接不了' },
      provider.cookie
    );
    expect(released.status).toBe(200);
    expect((await released.json()).order.status).toBe('OPEN');

    const buyerNotices = await noticesFor(server.base, buyer.cookie, 'ORDER_RELEASED', order.id);
    expect(buyerNotices).toHaveLength(1);
    expect(buyerNotices[0].body).toContain('重新开放接单');
    expect(buyerNotices[0].link).toBe(`/orders/${order.id}`);
  }, 30000);

  it('接单人在 IN_PROGRESS 中途退出 → 发单方收到 ORDER_CANCELLED', async () => {
    const order = await createOrder(server.base, buyer);
    await claimOrder(server.base, order, provider);
    expect((await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie)).status).toBe(200);

    const exit = await postJson(
      server.base,
      `/api/orders/${order.id}/release`,
      { reason: '临时有事，做不了了' },
      provider.cookie
    );
    expect(exit.status).toBe(200);
    expect((await exit.json()).order.status).toBe('CANCELLED');

    const buyerNotices = await noticesFor(server.base, buyer.cookie, 'ORDER_CANCELLED', order.id);
    expect(buyerNotices).toHaveLength(1);
    expect(buyerNotices[0].body).toContain('退出');
  }, 30000);
});

describe('订单状态通知（超时扫单）', () => {
  let server;
  let buyer;
  let provider;

  beforeAll(async () => {
    server = await startServer({
      ORDER_CLAIM_TTL_HOURS: '0.0001', // 约 0.36 秒
      ORDER_SWEEP_INTERVAL_MS: '0',
    });
    buyer = await registerUser(server.base, { name: '扫单买家' });
    provider = await registerUser(server.base, { name: '扫单接单人' });
  });

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('接单后超时未开始被自动释放 → 发单方收到 ORDER_RELEASED', async () => {
    const order = await createOrder(server.base, buyer);
    await claimOrder(server.base, order, provider);

    await sleep(600);
    // 任意一次列表请求都会触发惰性扫单，扫完才返回，所以这里拿到的一定是更新后的状态。
    const hall = await getJson(server.base, '/api/orders?status=OPEN&limit=50');
    const hallBody = await hall.json();
    expect(hallBody.orders.some((item) => item.id === order.id)).toBe(true);

    const buyerNotices = await noticesFor(server.base, buyer.cookie, 'ORDER_RELEASED', order.id);
    expect(buyerNotices).toHaveLength(1);
    expect(buyerNotices[0].body).toContain('超时');
  }, 40000);

  it('超时无人接单被自动关闭 → 发单方收到 ORDER_CANCELLED', async () => {
    const closing = await startServer({
      ORDER_OPEN_TTL_HOURS: '0.0001',
      ORDER_SWEEP_INTERVAL_MS: '0',
    });
    try {
      const lonely = await registerUser(closing.base, { name: '无人接单买家' });
      const created = await postJson(
        closing.base,
        '/api/orders',
        orderBody({ title: '没人接的单' }),
        lonely.cookie
      );
      const order = (await created.json()).order;
      expect(created.status).toBe(201);

      await sleep(600);
      expect((await getJson(closing.base, '/api/orders?status=OPEN')).status).toBe(200);

      const closed = await noticesFor(closing.base, lonely.cookie, 'ORDER_CANCELLED', order.id);
      expect(closed).toHaveLength(1);
      expect(closed[0].body).toContain('自动关闭');
    } finally {
      await closing.stop();
    }
  }, 40000);
});
