// tests/site/claim-no-start.test.mjs —— §3.7 接单后超时未开始（第一批 B1-2）。
//
// 场景：接单方「接光大厅 → 等 24 小时 → 系统自动放回 → 再接光」，原来全程零成本（V18-3）。
// 覆盖：
//   1. 超时自动释放后订单回 OPEN（autoReleased），接单人收到 PROVIDER_NO_START；
//   2. 当日第 2 次自动释放 → 限制接单 2 小时，再抢单 403；
//   3. 连续重复触发扫单不会重复记账（处罚条数仍是 2）；
//   4. 自动释放不并入 §3「主动放弃」计数。
//
// 时间旅行不用改 JSON：直接把 ORDER_CLAIM_TTL_HOURS 压到 0.0001 小时（约 0.36 秒），
// 与 orders-release.test.mjs 的超时用例同一套做法。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let buyer;
let provider;
let firstOrder;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function orderBody(overrides = {}) {
  return {
    title: '超时未开始测试订单',
    description: '这是一段足够长的订单描述，用于验证接单后超时自动释放记账。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function createOrder(overrides) {
  const response = await postJson(server.base, '/api/orders', orderBody(overrides), buyer.cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.order;
}

async function claimOk(order) {
  const claim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
  expect(claim.status, JSON.stringify(await claim.clone().json())).toBe(200);
}

async function noStartPenalties() {
  const response = await getJson(server.base, '/api/risk/me', provider.cookie);
  const body = await response.json();
  expect(response.status).toBe(200);
  return body.risk;
}

beforeAll(async () => {
  server = await startServer({
    ORDER_CLAIM_TTL_HOURS: '0.0001', // 约 0.36 秒
    ORDER_SWEEP_INTERVAL_MS: '0',
  });
  buyer = await registerUser(server.base, { name: '超时买家' });
  provider = await registerUser(server.base, { name: '超时接单人' });
});

afterAll(async () => {
  if (server) await server.stop();
});

describe('§3.7 接单后超时未开始的记账', () => {
  it('自动释放后订单回 OPEN，接单人收到 PROVIDER_NO_START', async () => {
    firstOrder = await createOrder({ title: '超时未开始1' });
    await claimOk(firstOrder);
    await sleep(500);

    // 任意订单列表请求都会触发惰性扫单。
    const list = await getJson(server.base, '/api/orders?status=OPEN');
    const orders = (await list.json()).orders;
    const released = orders.find((item) => item.id === firstOrder.id);
    expect(released).toBeTruthy();
    expect(released.status).toBe('OPEN');
    expect(released.providerId).toBe(null);
    expect(released.autoReleased).toBe(true);
    expect(released.releaseCount).toBe(1);

    const risk = await noStartPenalties();
    const mine = risk.notices.filter((item) => item.type === 'PROVIDER_NO_START');
    expect(mine).toHaveLength(1);
    expect(mine[0].scope).toBe('CLAIM');
    expect(mine[0].note).toContain('未开始');
    expect(mine[0].note).toContain('系统自动释放');
    expect(mine[0].until).toBe(null); // 第 1 次只警告
  }, 30000);

  it('当日第 2 次自动释放后限制接单 2 小时，再抢单 403', async () => {
    const second = await createOrder({ title: '超时未开始2' });
    await claimOk(second);
    await sleep(500);

    await getJson(server.base, '/api/orders?status=OPEN');

    const risk = await noStartPenalties();
    const mine = risk.notices.filter((item) => item.type === 'PROVIDER_NO_START');
    expect(mine).toHaveLength(2);
    const last = mine.find((item) => item.count === 2);
    expect(last).toBeDefined();

    const restriction = risk.restrictions.find((item) => item.scope === 'CLAIM');
    expect(restriction).toBeDefined();
    const hoursLeft = (Date.parse(restriction.until) - Date.now()) / 3600000;
    expect(hoursLeft).toBeGreaterThan(1.5);
    expect(hoursLeft).toBeLessThanOrEqual(2.01);

    const third = await createOrder({ title: '超时未开始3' });
    const blocked = await postJson(server.base, `/api/orders/${third.id}/claim`, {}, provider.cookie);
    const body = await blocked.json();
    expect(blocked.status).toBe(403);
    expect(body.error).toContain('接单权限暂时受限');
    expect(body.retryAfter).toBeGreaterThan(7000);
  }, 30000);

  it('重复触发扫单不会重复记账', async () => {
    await getJson(server.base, '/api/orders?status=OPEN');
    await getJson(server.base, '/api/orders?status=OPEN');
    await getJson(server.base, '/api/orders?limit=1');

    const risk = await noStartPenalties();
    expect(risk.notices.filter((item) => item.type === 'PROVIDER_NO_START')).toHaveLength(2);
  }, 30000);

  it('自动释放不并入 §3 主动放弃计数', async () => {
    const risk = await noStartPenalties();
    expect(risk.notices.filter((item) => item.type === 'PROVIDER_RELEASE')).toHaveLength(0);
  }, 30000);
});
