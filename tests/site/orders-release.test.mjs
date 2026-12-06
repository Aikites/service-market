import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

function makeBody(overrides = {}) {
  return {
    title: '退出与超时测试订单',
    description: '这是一段足够长的订单描述，用于测试接单人退出与超时释放。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function createOrder(server, cookie) {
  const response = await postJson(server.base, '/api/orders', makeBody(), cookie);
  const payload = await response.json();
  expect(response.status).toBe(201);
  return payload.order;
}

describe('接单人退出与发单方取消', () => {
  let server;

  beforeAll(async () => {
    server = await startServer();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('CLAIMED 放弃后回到 OPEN，其他人可以再接', async () => {
    const buyer = await registerUser(server.base, { name: '退出买家' });
    const providerA = await registerUser(server.base, { name: '退出服务商A' });
    const providerB = await registerUser(server.base, { name: '退出服务商B' });
    const order = await createOrder(server, buyer.cookie);

    await postJson(server.base, `/api/orders/${order.id}/claim`, {}, providerA.cookie);
    const release = await postJson(server.base, `/api/orders/${order.id}/release`, {}, providerA.cookie);
    const released = await release.json();
    expect(release.status).toBe(200);
    expect(released.order.status).toBe('OPEN');
    expect(released.order.providerId).toBe(null);
    expect(released.order.releaseCount).toBe(1);
    expect(released.order.editable).toBe(true);

    const again = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, providerB.cookie);
    expect(again.status).toBe(200);
  });

  it('放弃过的单仍留在「我接的单」里，标记为 RELEASED 并带上记录', async () => {
    const buyer = await registerUser(server.base, { name: '轨迹买家' });
    const provider = await registerUser(server.base, { name: '轨迹服务商' });
    const order = await createOrder(server, buyer.cookie);

    await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
    const release = await postJson(
      server.base,
      `/api/orders/${order.id}/release`,
      { reason: '临时有事，接不了' },
      provider.cookie
    );
    expect(release.status).toBe(200);

    const taken = await getJson(server.base, '/api/orders?scope=taken', provider.cookie).then((r) => r.json());
    const found = taken.orders.find((item) => item.id === order.id);
    expect(found).toBeTruthy();
    expect(found.relation).toBe('RELEASED');
    expect(found.status).toBe('OPEN');
    expect(found.releaseCount).toBe(1);
    expect(found.releaseReason).toBe('临时有事，接不了');
    expect(found.lastProviderName).toBe('轨迹服务商');
  });

  it('非接单人 / 发单方不能调用 release', async () => {
    const buyer = await registerUser(server.base, { name: '退出权限买家' });
    const provider = await registerUser(server.base, { name: '退出权限服务商' });
    const other = await registerUser(server.base, { name: '退出权限路人' });
    const order = await createOrder(server, buyer.cookie);
    await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);

    expect((await postJson(server.base, `/api/orders/${order.id}/release`, {}, buyer.cookie)).status).toBe(403);
    expect((await postJson(server.base, `/api/orders/${order.id}/release`, {}, other.cookie)).status).toBe(403);
  });

  it('IN_PROGRESS 中途退出必须填原因，退出后订单取消并记违约', async () => {
    const buyer = await registerUser(server.base, { name: '中途买家' });
    const provider = await registerUser(server.base, { name: '中途服务商' });
    const order = await createOrder(server, buyer.cookie);
    await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
    await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie);

    const noReason = await postJson(server.base, `/api/orders/${order.id}/release`, {}, provider.cookie);
    expect(noReason.status).toBe(400);

    const release = await postJson(
      server.base,
      `/api/orders/${order.id}/release`,
      { reason: '临时有事去不了' },
      provider.cookie
    );
    const payload = await release.json();
    expect(release.status).toBe(200);
    expect(payload.order.status).toBe('CANCELLED');
    expect(payload.order.providerAbandoned).toBe(true);
    expect(payload.order.cancelledBy).toBe('PROVIDER');
    expect(payload.order.cancelReason).toContain('接单人中途退出');
  });

  it('发单方在 IN_PROGRESS 取消需要原因，成功后记 BUYER', async () => {
    const buyer = await registerUser(server.base, { name: '进行中买家' });
    const provider = await registerUser(server.base, { name: '进行中服务商' });
    const order = await createOrder(server, buyer.cookie);
    await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);
    await postJson(server.base, `/api/orders/${order.id}/start`, {}, provider.cookie);

    const noReason = await postJson(server.base, `/api/orders/${order.id}/cancel`, {}, buyer.cookie);
    expect(noReason.status).toBe(400);

    const cancel = await postJson(
      server.base,
      `/api/orders/${order.id}/cancel`,
      { reason: '需求变更，先不做了' },
      buyer.cookie
    );
    const payload = await cancel.json();
    expect(cancel.status).toBe(200);
    expect(payload.order.status).toBe('CANCELLED');
    expect(payload.order.cancelledBy).toBe('BUYER');
  });
});

describe('订单超时自动处理', () => {
  let server;

  beforeAll(async () => {
    server = await startServer({
      ORDER_OPEN_TTL_HOURS: '0.0001', // 约 0.36 秒
      ORDER_SWEEP_INTERVAL_MS: '0',
    });
  });

  afterAll(async () => {
    await server.stop();
  });

  it('OPEN 超时自动关闭并标记 autoClosed', async () => {
    const buyer = await registerUser(server.base, { name: '超时买家' });
    const order = await createOrder(server, buyer.cookie);

    await new Promise((resolve) => setTimeout(resolve, 500));
    const list = await fetch(`${server.base}/api/orders?status=CANCELLED`).then((r) => r.json());

    const found = list.orders.find((item) => item.id === order.id);
    expect(found).toBeTruthy();
    expect(found.status).toBe('CANCELLED');
    expect(found.autoClosed).toBe(true);
    expect(found.cancelledBy).toBe('SYSTEM');
  });
});

describe('已接单超时自动释放', () => {
  let server;

  beforeAll(async () => {
    server = await startServer({
      ORDER_CLAIM_TTL_HOURS: '0.0001', // 约 0.36 秒
      ORDER_SWEEP_INTERVAL_MS: '0',
    });
  });

  afterAll(async () => {
    await server.stop();
  });

  it('CLAIMED 超过阈值未开始，自动回到 OPEN', async () => {
    const buyer = await registerUser(server.base, { name: '释放买家' });
    const provider = await registerUser(server.base, { name: '释放服务商' });
    const order = await createOrder(server, buyer.cookie);
    await postJson(server.base, `/api/orders/${order.id}/claim`, {}, provider.cookie);

    await new Promise((resolve) => setTimeout(resolve, 500));
    const detail = await fetch(`${server.base}/api/orders/${order.id}`).then((r) => r.json());

    expect(detail.order.status).toBe('OPEN');
    expect(detail.order.providerId).toBe(null);
    expect(detail.order.releaseCount).toBe(1);
    expect(detail.order.autoReleased).toBe(true);
  });
});
