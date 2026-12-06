// tests/site/buyer-cancel.test.mjs —— §4.7 发单方「已接单后取消」（第一批 B1-3）。
//
// 覆盖：
//   1. CLAIMED 取消留痕（BUYER_CANCEL，文案含「已接单后取消」）；
//   2. 当日第 3 次 → 新建订单 403，retryAfter 约 2 小时；
//   3. 只取消 OPEN 单（没人接）不产生任何取消处罚；
//   4. 管理员撤销该处罚后，立刻恢复发单。
//
// 说明：本文件把 §1.4 的秒撤阈值调到 99，只验证 §4.7 本身；
// 否则「建单后马上取消 3 单」会先触发 15 分钟秒撤限发，把 §4.7 的 2 小时掩盖掉。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let adminCookie;

function orderBody(overrides = {}) {
  return {
    title: '取消计数测试订单',
    description: '这是一段足够长的订单描述，用于验证发单方取消计数。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function createOrder(cookie, overrides) {
  const response = await postJson(server.base, '/api/orders', orderBody(overrides), cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.order;
}

async function claimAndCancel(buyerCookie, providerCookie, title) {
  const order = await createOrder(buyerCookie, { title });
  const claim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, providerCookie);
  expect(claim.status).toBe(200);
  const cancel = await postJson(server.base, `/api/orders/${order.id}/cancel`, { reason: '临时不需要了' }, buyerCookie);
  expect(cancel.status).toBe(200);
  return order;
}

async function cancelPenalties(cookie) {
  const response = await getJson(server.base, '/api/risk/me', cookie);
  const body = await response.json();
  expect(response.status).toBe(200);
  return body.risk.notices.filter((item) => item.type === 'BUYER_CANCEL');
}

beforeAll(async () => {
  server = await startServer({
    ADMIN_EMAIL: 'cancel-admin@example.com',
    ADMIN_PASSWORD: 'Admin-pass-123',
    RISK_REVOKE_THRESHOLD: '99',
  });
  await registerUser(server.base, { name: '取消测试引导' });
  const login = await postJson(server.base, '/api/auth/login', {
    email: 'cancel-admin@example.com',
    password: 'Admin-pass-123',
  });
  expect(login.status).toBe(200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

afterAll(async () => {
  if (server) await server.stop();
});

describe('§4.7 发单方已接单后取消', () => {
  it('CLAIMED 后取消会留痕，文案标明「已接单后取消」', async () => {
    const buyer = await registerUser(server.base, { name: '取消买家' });
    const provider = await registerUser(server.base, { name: '取消接单人' });

    await claimAndCancel(buyer.cookie, provider.cookie, '取消留痕订单');

    const penalties = await cancelPenalties(buyer.cookie);
    expect(penalties).toHaveLength(1);
    expect(penalties[0].type).toBe('BUYER_CANCEL');
    expect(penalties[0].scope).toBe('CREATE');
    expect(penalties[0].note).toContain('已接单后取消');
    expect(penalties[0].count).toBe(1);
    expect(penalties[0].until).toBe(null); // 第 1 次只警告，不限制
  }, 30000);

  it('当日第 3 次取消后限发 2 小时，第 4 单 403', async () => {
    const buyer = await registerUser(server.base, { name: '取消三次买家' });
    const provider = await registerUser(server.base, { name: '取消三次接单人' });

    await claimAndCancel(buyer.cookie, provider.cookie, '三次取消1');
    await claimAndCancel(buyer.cookie, provider.cookie, '三次取消2');
    await claimAndCancel(buyer.cookie, provider.cookie, '三次取消3');

    const penalties = await cancelPenalties(buyer.cookie);
    expect(penalties).toHaveLength(3);
    const last = penalties.find((item) => item.count === 3);
    expect(last).toBeDefined();
    const hoursLeft = (Date.parse(last.until) - Date.now()) / 3600000;
    expect(hoursLeft).toBeGreaterThan(1.5);
    expect(hoursLeft).toBeLessThanOrEqual(2.01);

    const blocked = await postJson(server.base, '/api/orders', orderBody({ title: '被限发单' }), buyer.cookie);
    const body = await blocked.json();
    expect(blocked.status).toBe(403);
    expect(body.error).toContain('发单权限暂时受限');
    expect(body.retryAfter).toBeGreaterThan(7000);
  }, 30000);

  it('只取消 OPEN 单（没人接）不产生取消处罚', async () => {
    const buyer = await registerUser(server.base, { name: '撤销开放单买家' });

    for (let index = 1; index <= 3; index += 1) {
      const order = await createOrder(buyer.cookie, { title: `开放单取消${index}` });
      const cancel = await postJson(server.base, `/api/orders/${order.id}/cancel`, { reason: '改主意了' }, buyer.cookie);
      expect(cancel.status).toBe(200);
    }

    const penalties = await cancelPenalties(buyer.cookie);
    expect(penalties).toHaveLength(0);

    // 没有取消处罚，发单应立刻可用（并发 0、30 分钟内 3 单未达 5 单上限）。
    const next = await postJson(server.base, '/api/orders', orderBody({ title: '开放单取消后发单' }), buyer.cookie);
    expect(next.status).toBe(201);
  }, 30000);

  it('管理员撤销该处罚后立刻恢复发单', async () => {
    const buyer = await registerUser(server.base, { name: '申诉撤销买家' });
    const provider = await registerUser(server.base, { name: '申诉撤销接单人' });

    await claimAndCancel(buyer.cookie, provider.cookie, '撤销前1');
    await claimAndCancel(buyer.cookie, provider.cookie, '撤销前2');
    await claimAndCancel(buyer.cookie, provider.cookie, '撤销前3');

    const penalties = await cancelPenalties(buyer.cookie);
    const target = penalties.find((item) => item.count === 3);
    expect(target).toBeDefined();

    const revoke = await postJson(
      server.base,
      `/api/admin/risk/penalties/${target.id}/revoke`,
      { note: '发单方已与接单人协商一致' },
      adminCookie
    );
    const revokeBody = await revoke.json();
    expect(revoke.status, JSON.stringify(revokeBody)).toBe(200);
    expect(revokeBody.penalty.status).toBe('REVOKED');

    const create = await postJson(server.base, '/api/orders', orderBody({ title: '撤销后发单' }), buyer.cookie);
    expect(create.status, JSON.stringify(await create.clone().json())).toBe(201);
  }, 30000);
});
