// tests/site/orders-paging.test.mjs —— 三处列表分页（B1-6）。
//
// 覆盖：
//   1. 我的订单 scope=mine 的 limit/offset/total/hasMore；
//   2. 后台订单列表分页（total 是全量，不是页长）；
//   3. 后台风控标记分页（total 是过滤后的全量，不是页长）。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let adminCookie;

function orderBody(overrides = {}) {
  return {
    title: '分页测试订单',
    description: '这是一段足够长的订单描述，用于列表分页验证。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function createOrderOk(cookie, overrides) {
  const response = await postJson(server.base, '/api/orders', orderBody(overrides), cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.order;
}

function meIdOf(payload) {
  return JSON.parse(payload).user.id;
}

beforeAll(async () => {
  server = await startServer({
    // 单日/30 分钟建单上限放开，方便一次造 5 单
    RISK_CREATE_30M_LIMIT: '50',
    RISK_CREATE_DAY_LIMIT: '50',
    ADMIN_EMAIL: 'paging-admin@example.com',
    ADMIN_PASSWORD: 'Admin-pass-123',
  });
  await registerUser(server.base, { name: '引导巡检员' });
  const login = await postJson(server.base, '/api/auth/login', {
    email: 'paging-admin@example.com',
    password: 'Admin-pass-123',
  });
  expect(login.status).toBe(200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

afterAll(async () => {
  if (server) await server.stop();
});

describe('我的订单分页', () => {
  it('limit/offset 翻页，total 为全量，hasMore 到最后一页变 false', async () => {
    const buyer = await registerUser(server.base, { name: '分页买家' });
    for (let index = 1; index <= 5; index += 1) {
      await createOrderOk(buyer.cookie, { title: `分页订单${index}` });
    }

    const first = await getJson(server.base, '/api/orders?scope=mine&limit=2&offset=0', buyer.cookie);
    const firstBody = await first.json();
    expect(first.status).toBe(200);
    expect(firstBody.orders).toHaveLength(2);
    expect(firstBody.total).toBe(5);
    expect(firstBody.hasMore).toBe(true);

    const tail = await getJson(server.base, '/api/orders?scope=mine&limit=2&offset=4', buyer.cookie);
    const tailBody = await tail.json();
    expect(tailBody.orders).toHaveLength(1);
    expect(tailBody.total).toBe(5);
    expect(tailBody.hasMore).toBe(false);

    // 不传 limit 时保持旧行为：返回全部（旧前端不受影响）
    const all = await getJson(server.base, '/api/orders?scope=mine', buyer.cookie);
    const allBody = await all.json();
    expect(allBody.orders).toHaveLength(5);
    expect(allBody.total).toBe(5);
  }, 30000);
});

describe('后台订单分页', () => {
  it('total 是过滤后的全量，limit 只截当前页', async () => {
    const page = await getJson(server.base, '/api/admin/orders?status=OPEN&limit=2&offset=0', adminCookie);
    const body = await page.json();
    expect(page.status).toBe(200);
    expect(body.total).toBeGreaterThanOrEqual(5);
    expect(body.orders).toHaveLength(2);
    expect(body.hasMore).toBe(true);
  }, 30000);
});

describe('后台风控标记分页', () => {
  it('limit=1 时 total 仍是全部待处理数', async () => {
    const buyer = await registerUser(server.base, { name: '标记买家' });
    const provider = await registerUser(server.base, { name: '标记接单人' });

    // 同 IP 互评三次 → 三条 SAME_IP 待复核标记（按订单去重，三单各一条）
    for (let index = 1; index <= 3; index += 1) {
      const order = await createOrderOk(buyer.cookie, { title: `标记订单${index}` });
      expect((await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie)).status).toBe(200);
      expect((await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie)).status).toBe(200);
      expect((await postJson(server.base, `/api/orders/${order.id}/complete`, {}, buyer.cookie)).status).toBe(200);
      const review = await postJson(
        server.base,
        `/api/orders/${order.id}/review`,
        { rating: 5, comment: '很满意' },
        buyer.cookie
      );
      expect(review.status).toBe(201);
    }

    const one = await getJson(server.base, '/api/admin/risk/flags?status=PENDING&limit=1&offset=0', adminCookie);
    const oneBody = await one.json();
    expect(one.status).toBe(200);
    expect(oneBody.flags).toHaveLength(1);
    expect(oneBody.total).toBe(3);
    expect(oneBody.hasMore).toBe(true);

    const last = await getJson(server.base, '/api/admin/risk/flags?status=PENDING&limit=1&offset=2', adminCookie);
    const lastBody = await last.json();
    expect(lastBody.flags).toHaveLength(1);
    expect(lastBody.total).toBe(3);
    expect(lastBody.hasMore).toBe(false);
  }, 30000);
});
