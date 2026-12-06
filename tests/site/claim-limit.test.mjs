// tests/site/claim-limit.test.mjs —— §3.6 接单上限（第一批 B1-1）。
//
// 覆盖：
//   1. 同时在途 3 单后第 4 单 429，detail.field=activeClaims；
//   2. 释放一单后额度实时恢复；
//   3. 当日接单次数上限（RISK_CLAIM_DAY_LIMIT=3）→ 第 4 单 429，field=perDay；
//   4. 高信用档位把在途上限放宽到 4 / 每日 15（真实 10 条有效评价）。
//
// 抢单记录按「每一次 claim」计，不是按订单计：同一单被接走→放弃→再接走算 2 次。

import { afterAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

function orderBody(overrides = {}) {
  return {
    title: '接单上限测试订单',
    description: '这是一段足够长的订单描述，用于验证同时在途接单额度。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function createOrder(server, cookie, overrides) {
  const response = await postJson(server.base, '/api/orders', orderBody(overrides), cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.order;
}

describe('§3.6 同时在途上限', () => {
  let server;

  // 建单额度放开，避免 §1 的发单频控先于接单上限拒绝。
  const env = { RISK_CREATE_30M_LIMIT: '50' };

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('在途第 4 单被拒（429 activeClaims），释放一单后恢复', async () => {
    server = await startServer(env);
    const buyer = await registerUser(server.base, { name: '上限买家' });
    const provider = await registerUser(server.base, { name: '上限接单人' });

    const orders = [];
    for (let index = 1; index <= 5; index += 1) {
      orders.push(await createOrder(server, buyer.cookie, { title: `上限订单${index}` }));
    }

    for (let index = 0; index < 3; index += 1) {
      const claim = await postJson(server.base, `/api/orders/${orders[index].id}/claim`, {}, provider.cookie);
      expect(claim.status, `第 ${index + 1} 单应可接`).toBe(200);
    }

    const fourth = await postJson(server.base, `/api/orders/${orders[3].id}/claim`, {}, provider.cookie);
    const fourthBody = await fourth.json();
    expect(fourth.status).toBe(429);
    expect(fourthBody.error).toContain('同时进行的接单最多 3 单');
    expect(fourthBody.detail.field).toBe('activeClaims');
    expect(fourthBody.detail.activeClaims).toBe(3);
    expect(fourth.headers.get('retry-after')).toBeTruthy();
    expect(fourthBody.retryAfter).toBeGreaterThan(0);

    // 释放第 1 单 → 在途降到 2，第 4 单立刻可以接。
    const release = await postJson(server.base, `/api/orders/${orders[0].id}/release`, {}, provider.cookie);
    expect(release.status).toBe(200);
    expect((await release.json()).order.status).toBe('OPEN');

    const retry = await postJson(server.base, `/api/orders/${orders[3].id}/claim`, {}, provider.cookie);
    expect(retry.status, JSON.stringify(await retry.clone().json())).toBe(200);
  }, 30000);
});

describe('§3.6 当日接单次数上限', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('当日接满 3 单后第 4 单 429（field=perDay），在途额度不拦', async () => {
    server = await startServer({
      RISK_CREATE_30M_LIMIT: '50',
      RISK_ACTIVE_CLAIM_LIMIT: '99', // 只验证每日次数，先放开在途
      RISK_CLAIM_DAY_LIMIT: '3',
    });
    const buyer = await registerUser(server.base, { name: '次数买家' });
    const provider = await registerUser(server.base, { name: '次数接单人' });

    const orders = [];
    for (let index = 1; index <= 4; index += 1) {
      orders.push(await createOrder(server, buyer.cookie, { title: `次数订单${index}` }));
    }

    for (let index = 0; index < 3; index += 1) {
      const claim = await postJson(server.base, `/api/orders/${orders[index].id}/claim`, {}, provider.cookie);
      expect(claim.status, `第 ${index + 1} 单应可接`).toBe(200);
    }

    const fourth = await postJson(server.base, `/api/orders/${orders[3].id}/claim`, {}, provider.cookie);
    const body = await fourth.json();
    expect(fourth.status).toBe(429);
    expect(body.error).toContain('今日接单已达上限 3 单');
    expect(body.detail.field).toBe('perDay');
    expect(body.detail.today).toBe(3);
    expect(body.retryAfter).toBeGreaterThan(0);

    // 释放一单不会退回「当日已接次数」：额度按抢单次数算，不按当前在途算。
    const release = await postJson(server.base, `/api/orders/${orders[0].id}/release`, {}, provider.cookie);
    expect(release.status).toBe(200);
    const again = await postJson(server.base, `/api/orders/${orders[3].id}/claim`, {}, provider.cookie);
    expect((await again.json()).detail.field).toBe('perDay');
  }, 30000);
});

describe('§3.6 高信用放宽一档', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('10 条有效评价后 limits.activeClaims=4、claimsPerDay=15', async () => {
    server = await startServer({ RISK_CREATE_30M_LIMIT: '50' });
    const provider = await registerUser(server.base, { name: '高信用接单人' });

    // 10 个不同发单方各完成 1 单并给 5 星：不同用户对才会被计入信用（§2.1 去重）。
    for (let index = 1; index <= 10; index += 1) {
      const buyer = await registerUser(server.base, { name: `高信用买家${index}` });
      const order = await createOrder(server, buyer.cookie, { title: `高信用订单${index}` });
      expect((await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie)).status).toBe(200);
      expect((await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie)).status).toBe(200);
      expect((await postJson(server.base, `/api/orders/${order.id}/complete`, {}, buyer.cookie)).status).toBe(200);
      const review = await postJson(
        server.base,
        `/api/orders/${order.id}/review`,
        { rating: 5, comment: '服务很专业' },
        buyer.cookie
      );
      expect(review.status).toBe(201);
    }

    const quotaResponse = await getJson(server.base, '/api/risk/quota', provider.cookie);
    const quotaBody = await quotaResponse.json();
    expect(quotaResponse.status).toBe(200);
    expect(quotaBody.quota.tier).toBe('HIGH');
    expect(quotaBody.quota.limits.activeClaims).toBe(4);
    expect(quotaBody.quota.limits.claimsPerDay).toBe(15);
    expect(quotaBody.quota.used.claimsToday).toBe(10);
  }, 60000);
});
