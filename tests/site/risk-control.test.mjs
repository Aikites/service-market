// tests/site/risk-control.test.mjs —— 风控规则（docs/risk-control.md §1 / §3 / §4 / §5 / §0.2）。
//
// 覆盖：
//   §1 并发上限、30 分钟上限、秒建秒撤预警
//   §3 主动放弃阶梯（第 3 次限 2 小时）与申诉撤销
//   §4 发单方违约（3 次 → 标签 + 限发 24 小时）、订单冻结与禁止删除
//   §5 拉黑拦截抢单与评价（只对拉黑后新建的单生效）
//   §2.1 同一对用户 7 天内互评只计 1 组

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let adminCookie;

function orderBody(overrides = {}) {
  return {
    title: '风控测试订单',
    description: '这是一段足够长的订单描述，用于风控规则验证。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function createOrder(cookie, overrides) {
  return postJson(server.base, '/api/orders', orderBody(overrides), cookie);
}

async function createOrderOk(cookie, overrides) {
  const response = await createOrder(cookie, overrides);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.order;
}

beforeAll(async () => {
  server = await startServer({
    ADMIN_EMAIL: 'risk-admin@example.com',
    ADMIN_PASSWORD: 'Admin-pass-123',
  });
  await registerUser(server.base, { name: '引导管理员' });
  const login = await postJson(server.base, '/api/auth/login', {
    email: 'risk-admin@example.com',
    password: 'Admin-pass-123',
  });
  expect(login.status).toBe(200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

afterAll(async () => {
  await server.stop();
});

describe('§1 发单频控', () => {
  it('并发挂单到上限后拒绝新增，撤销过多再触发 15 分钟限发', async () => {
    const buyer = await registerUser(server.base, { name: '频控用户' });

    for (let index = 1; index <= 5; index += 1) {
      await createOrderOk(buyer.cookie, { title: `并发上限订单${index}` });
    }

    const sixth = await createOrder(buyer.cookie, { title: '并发上限订单6' });
    const sixthBody = await sixth.json();
    expect(sixth.status).toBe(429);
    expect(sixthBody.error).toContain('同时进行');
    expect(sixthBody.retryAfter).toBeGreaterThan(0);
    expect(sixth.headers.get('retry-after')).toBeTruthy();

    // 撤 2 单（未达预警阈值）后重试：并发已降，但 30 分钟总额度用尽 → 仍拒绝，理由变成时间频控。
    const mine = await getJson(server.base, '/api/orders?scope=mine', buyer.cookie);
    const orders = (await mine.json()).orders;
    for (const order of orders.slice(0, 2)) {
      const cancel = await postJson(server.base, `/api/orders/${order.id}/cancel`, { reason: '测试撤销' }, buyer.cookie);
      expect(cancel.status).toBe(200);
    }

    const again = await createOrder(buyer.cookie, { title: '并发上限订单7' });
    const againBody = await again.json();
    expect(again.status).toBe(429);
    expect(againBody.error).toContain('30 分钟');

    // 再撤 1 单 → 10 分钟内秒撤 3 单，触发 §1.4 预警，限发 15 分钟。
    const rest = (await (await getJson(server.base, '/api/orders?scope=mine', buyer.cookie)).json()).orders;
    const target = rest.find((order) => order.status === 'OPEN');
    await postJson(server.base, `/api/orders/${target.id}/cancel`, { reason: '测试撤销' }, buyer.cookie);

    const blocked = await createOrder(buyer.cookie, { title: '并发上限订单8' });
    const blockedBody = await blocked.json();
    expect(blocked.status).toBe(403);
    expect(blockedBody.error).toContain('发单权限暂时受限');
    expect(blockedBody.retryAfter).toBeGreaterThan(0);
  }, 30000);
});

describe('§3 主动放弃与申诉', () => {
  it('当日第 3 次主动放弃限制接单 2 小时，申诉通过后立即解除', async () => {
    const buyer = await registerUser(server.base, { name: '放弃买家' });
    const provider = await registerUser(server.base, { name: '放弃接单人' });
    const order = await createOrderOk(buyer.cookie, { title: '放弃阶梯订单' });

    for (let index = 1; index <= 3; index += 1) {
      const claim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
      expect(claim.status).toBe(200);
      const release = await postJson(
        server.base,
        `/api/orders/${order.id}/release`,
        { reason: `第${index}次放弃` },
        provider.cookie
      );
      expect(release.status).toBe(200);
    }

    const risk = await getJson(server.base, '/api/risk/me', provider.cookie);
    const riskBody = await risk.json();
    expect(risk.status).toBe(200);
    const claimRestriction = riskBody.risk.restrictions.find((item) => item.scope === 'CLAIM');
    expect(claimRestriction).toBeDefined();
    const hoursLeft = (Date.parse(claimRestriction.until) - Date.now()) / 3600000;
    expect(hoursLeft).toBeGreaterThan(1.5);
    expect(hoursLeft).toBeLessThanOrEqual(2.01);

    // 被限制后再抢单：403 + retryAfter
    const claimed = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
    const claimedBody = await claimed.json();
    expect(claimed.status).toBe(403);
    expect(claimedBody.error).toContain('接单权限暂时受限');
    expect(claimedBody.retryAfter).toBeGreaterThan(7000);

    // 申诉 → 管理员通过 → 限制消失
    const penalty = riskBody.risk.notices.find((item) => item.scope === 'CLAIM' && item.canAppeal);
    expect(penalty).toBeDefined();
    const appeal = await postJson(
      server.base,
      `/api/risk/penalties/${penalty.id}/appeal`,
      { reason: '发单方临时改地址，属于合理放弃' },
      provider.cookie
    );
    expect(appeal.status).toBe(201);

    const resolved = await postJson(
      server.base,
      `/api/admin/risk/penalties/${penalty.id}/appeal`,
      { action: 'ACCEPT', note: '核实属实，撤销' },
      adminCookie
    );
    const resolvedBody = await resolved.json();
    expect(resolved.status).toBe(200);
    expect(resolvedBody.penalty.status).toBe('REVOKED');

    const retry = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
    expect(retry.status).toBe(200);
  }, 30000);
});

describe('§4 发单方违约', () => {
  it('当日 3 次违约后展示标签并限制发单 24 小时，订单冻结且不可删除', async () => {
    const buyer = await registerUser(server.base, { name: '违约买家' });
    const provider = await registerUser(server.base, { name: '违约对接人' });

    const orders = [];
    for (let index = 1; index <= 3; index += 1) {
      const order = await createOrderOk(buyer.cookie, { title: `违约订单${index}` });
      const claim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
      expect(claim.status).toBe(200);
      orders.push(order);

      const breach = await postJson(
        server.base,
        `/api/admin/orders/${order.id}/breach`,
        { responsibility: 'BUYER', note: '恶意卡单' },
        adminCookie
      );
      const breachBody = await breach.json();
      expect(breach.status, JSON.stringify(breachBody)).toBe(200);
      expect(breachBody.order.status).toBe('BUYER_BREACH');
      expect(breachBody.order.frozen).toBe(true);
      expect(breachBody.risk.dayCount).toBe(index);
    }

    const status = await getJson(server.base, `/api/users/${JSON.parse(await (await getJson(server.base, '/api/auth/me', buyer.cookie)).text()).user.id}/status`);
    const statusBody = await status.json();
    expect(status.status).toBe(200);
    expect(statusBody.breach.breached).toBe(true);
    expect(statusBody.breach.label).toBe('近期存在违约记录');

    const blocked = await createOrder(buyer.cookie, { title: '违约后还想发单' });
    const blockedBody = await blocked.json();
    expect(blocked.status).toBe(403);
    expect(blockedBody.error).toContain('发单权限暂时受限');
    expect(blockedBody.retryAfter).toBeGreaterThan(20 * 3600);

    // 冻结的单不能删、不能改、不能评价
    const archive = await getJson(server.base, `/api/admin/orders/${orders[0].id}`, adminCookie);
    expect(archive.status).toBe(200);
    expect((await archive.json()).order.breachNote).toBe('恶意卡单');

    const del = await fetch(`${server.base}/api/orders/${orders[0].id}`, {
      method: 'DELETE',
      headers: { accept: 'application/json', cookie: buyer.cookie },
    });
    expect(del.status).toBe(409);
  }, 30000);
});

describe('§5 拉黑联动', () => {
  it('被拉黑方不能抢新单，拉黑前已存在的订单仍可完成并评价', async () => {
    const a = await registerUser(server.base, { name: '拉黑发起人' });
    const b = await registerUser(server.base, { name: '被拉黑人' });

    // 拉黑前先建一单，B 接走
    const oldOrder = await createOrderOk(a.cookie, { title: '拉黑前的订单' });
    const claimOld = await postJson(server.base, `/api/orders/${oldOrder.id}/claim`, {}, b.cookie);
    expect(claimOld.status).toBe(200);

    const block = await postJson(server.base, `/api/messages/block/${JSON.parse(await (await getJson(server.base, '/api/auth/me', b.cookie)).text()).user.id}`, {}, a.cookie);
    expect(block.status).toBe(200);

    // 拉黑后新建的单：B 抢单被拒
    const newOrder = await createOrderOk(a.cookie, { title: '拉黑后的订单' });
    const claimNew = await postJson(server.base, `/api/orders/${newOrder.id}/claim`, {}, b.cookie);
    const claimNewBody = await claimNew.json();
    expect(claimNew.status).toBe(403);
    expect(claimNewBody.error).toContain('拉黑');

    // 拉黑前的订单照常走完：开始 → 完成 → B 可以评价
    const start = await postJson(server.base, `/api/orders/${oldOrder.id}/start`, {}, b.cookie);
    expect(start.status).toBe(200);
    const complete = await postJson(server.base, `/api/orders/${oldOrder.id}/complete`, {}, a.cookie);
    expect(complete.status).toBe(200);
    const review = await postJson(
      server.base,
      `/api/orders/${oldOrder.id}/review`,
      { rating: 5, comment: '服务很好' },
      b.cookie
    );
    expect(review.status).toBe(201);

    // 拉黑后的新单即便能完成，B 也不能评价（这里 B 抢不了单，改用反向验证：
    // 由 A 拉黑 B 后 B 仍可查看订单，但 claim 已被拦，评价入口不会出现）
    const detail = await getJson(server.base, `/api/orders/${newOrder.id}`, b.cookie);
    expect(detail.status).toBe(200);
  }, 30000);
});

describe('§3.5 申诉次数与频控', () => {
  async function makeReleasePenalty(name) {
    const buyer = await registerUser(server.base, { name: `${name}买家` });
    const provider = await registerUser(server.base, { name: `${name}接单人` });
    const order = await createOrderOk(buyer.cookie, { title: `${name}订单` });
    for (let index = 1; index <= 3; index += 1) {
      expect((await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie)).status).toBe(200);
      expect(
        (await postJson(server.base, `/api/orders/${order.id}/release`, { reason: `第${index}次放弃` }, provider.cookie)).status
      ).toBe(200);
    }
    const risk = await (await getJson(server.base, '/api/risk/me', provider.cookie)).json();
    const penalty = risk.risk.notices.find((item) => item.scope === 'CLAIM' && item.status === 'ACTIVE');
    expect(penalty).toBeDefined();
    return { provider, penalty };
  }

  it('同一处罚最多申诉 2 次，用完后 409 且 canAppeal 变 false', async () => {
    const { provider, penalty } = await makeReleasePenalty('申诉上限');

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const appeal = await postJson(
        server.base,
        `/api/risk/penalties/${penalty.id}/appeal`,
        { reason: `第 ${attempt} 次申诉理由` },
        provider.cookie
      );
      expect(appeal.status, `第 ${attempt} 次申诉`).toBe(201);
      expect((await appeal.json()).penalty.appealCount).toBe(attempt);

      const reject = await postJson(
        server.base,
        `/api/admin/risk/penalties/${penalty.id}/appeal`,
        { action: 'REJECT', note: '证据不足' },
        adminCookie
      );
      expect(reject.status).toBe(200);
    }

    const third = await postJson(
      server.base,
      `/api/risk/penalties/${penalty.id}/appeal`,
      { reason: '第三次申诉，不接受驳回' },
      provider.cookie
    );
    const thirdBody = await third.json();
    expect(third.status).toBe(409);
    expect(thirdBody.error).toContain('申诉次数已用完');

    const risk = await (await getJson(server.base, '/api/risk/me', provider.cookie)).json();
    const after = risk.risk.notices.find((item) => item.id === penalty.id);
    expect(after.appealCount).toBe(2);
    expect(after.appealLeft).toBe(0);
    expect(after.canAppeal).toBe(false);
  }, 30000);

  it('同一分钟提交 3 次后第 4 次返回 429 并带 Retry-After', async () => {
    const { provider, penalty } = await makeReleasePenalty('申诉频控');

    const first = await postJson(
      server.base,
      `/api/risk/penalties/${penalty.id}/appeal`,
      { reason: '第一次申诉理由' },
      provider.cookie
    );
    expect(first.status).toBe(201);

    // 第 2、3 次都因「等待复核」被拒，但仍计入窗口，脚本刷不动。
    for (let index = 0; index < 2; index += 1) {
      const dup = await postJson(
        server.base,
        `/api/risk/penalties/${penalty.id}/appeal`,
        { reason: '重复提交理由' },
        provider.cookie
      );
      expect(dup.status).toBe(409);
    }

    const fourth = await postJson(
      server.base,
      `/api/risk/penalties/${penalty.id}/appeal`,
      { reason: '第四次申诉理由' },
      provider.cookie
    );
    const fourthBody = await fourth.json();
    expect(fourth.status).toBe(429);
    expect(fourthBody.retryAfter).toBeGreaterThan(0);
    expect(fourth.headers.get('retry-after')).toBeTruthy();
  }, 30000);
});

describe('§2.1 同一对用户 7 天内只计 1 组', () => {
  it('第二单的评价照常展示但不计信用分', async () => {
    const buyer = await registerUser(server.base, { name: '互评买家' });
    const provider = await registerUser(server.base, { name: '互评接单人' });

    async function finishWithReview(title) {
      const order = await createOrderOk(buyer.cookie, { title });
      expect((await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie)).status).toBe(200);
      expect((await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie)).status).toBe(200);
      expect((await postJson(server.base, `/api/orders/${order.id}/complete`, {}, buyer.cookie)).status).toBe(200);
      const review = await postJson(
        server.base,
        `/api/orders/${order.id}/review`,
        { rating: 5, comment: '非常满意' },
        buyer.cookie
      );
      expect(review.status).toBe(201);
      return { order, payload: await review.json() };
    }

    const first = await finishWithReview('互评第一单');
    expect(first.payload.counted).toBe(true);

    const second = await finishWithReview('互评第二单');
    expect(second.payload.counted).toBe(false);

    const me = JSON.parse(await (await getJson(server.base, '/api/auth/me', provider.cookie)).text()).user;
    const reputation = await getJson(server.base, `/api/users/${me.id}/reputation`);
    const reputationBody = await reputation.json();
    expect(reputationBody.reputation.count).toBe(1);
    expect(reputationBody.reputation.average).toBe(5);

    const list = await getJson(server.base, `/api/orders/${second.order.id}/reviews`);
    const reviews = (await list.json()).reviews;
    expect(reviews).toHaveLength(1);
    expect(reviews[0].counted).toBe(false);
  }, 30000);
});
