import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

function makeThread(title) {
  return {
    boardSlug: 'chat',
    title,
    content: '这是一段足够长的帖子正文，用来验证封禁后的存量清理。',
  };
}

function orderBody(title) {
  return {
    title,
    description: '这是一段足够长的订单描述文本。',
    location: '上海',
    priceCents: 1200,
  };
}

async function promoteToAdmin(userId) {
  const data = JSON.parse(readFileSync(server.authFile, 'utf8'));
  const user = data.users.find((item) => item.id === userId);
  user.role = 'ADMIN';
  writeFileSync(server.authFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

beforeAll(async () => {
  server = await startServer({ ORDER_SWEEP_INTERVAL_MS: '0' });
});

afterAll(async () => {
  await server.stop();
});

describe('封禁清存量', () => {
  it('封禁后帖子下架、进行中订单关闭、不能再被私信、找人搜不到', async () => {
    const admin = await registerUser(server.base, { name: '清理维护员' });
    await promoteToAdmin(admin.payload.user.id);

    const author = await registerUser(server.base, { name: '违规发单方' });
    const provider = await registerUser(server.base, { name: '无辜接单人' });
    const other = await registerUser(server.base, { name: '围观路人' });

    const authorId = author.payload.user.id;

    const created = await postJson(server.base, '/api/forum/threads', makeThread('违规作者的帖子'), author.cookie);
    const thread = (await created.json()).thread;

    const order = await postJson(server.base, '/api/orders', orderBody('违规作者的订单'), author.cookie);
    const orderId = (await order.json()).order.id;

    expect((await postJson(server.base, `/api/orders/${orderId}/claim`, {}, provider.cookie)).status).toBe(200);
    expect((await postJson(server.base, `/api/orders/${orderId}/start`, {}, provider.cookie)).status).toBe(200);

    const ban = await postJson(
      server.base,
      `/api/admin/users/${authorId}/ban`,
      { banned: true, reason: '刷单与广告' },
      admin.cookie
    );
    expect(ban.status).toBe(200);
    const banPayload = await ban.json();
    expect(banPayload.cleanup).toBeTruthy();
    expect(banPayload.cleanup.threads).toBeGreaterThanOrEqual(1);
    expect(banPayload.cleanup.orders.closed).toBe(1);

    // 帖子从公开列表与详情一起消失。
    const list = await getJson(server.base, '/api/forum/threads').then((r) => r.json());
    expect(list.items.some((item) => item.id === thread.id)).toBe(false);
    expect((await getJson(server.base, `/api/forum/threads/${thread.id}`)).status).toBe(404);

    // 订单关闭，原因写清是封禁导致，接单人能看到。
    const detail = await getJson(server.base, `/api/orders/${orderId}`, provider.cookie).then((r) => r.json());
    expect(detail.order.status).toBe('CANCELLED');
    expect(detail.order.cancelledBy).toBe('SYSTEM');
    expect(detail.order.cancelReason).toContain('封禁');

    // 被封账号不能再被私信，也没法通过「找人」被枚举出来。
    const send = await postJson(
      server.base,
      `/api/messages/with/${authorId}`,
      { body: '还能发过去吗' },
      other.cookie
    );
    expect(send.status).toBe(403);

    const search = await getJson(server.base, '/api/messages/users?q=违规发单方', other.cookie).then((r) => r.json());
    expect(search.users).toEqual([]);
  });

  it('接单人被封时，已接未开始的单释放回大厅并记次数', async () => {
    const admin = await registerUser(server.base, { name: '释放维护员' });
    await promoteToAdmin(admin.payload.user.id);

    const buyer = await registerUser(server.base, { name: '释放测试发单方' });
    const badProvider = await registerUser(server.base, { name: '违规接单人' });

    const order = await postJson(server.base, '/api/orders', orderBody('待释放的订单'), buyer.cookie);
    const orderId = (await order.json()).order.id;
    expect((await postJson(server.base, `/api/orders/${orderId}/claim`, {}, badProvider.cookie)).status).toBe(200);

    const ban = await postJson(
      server.base,
      `/api/admin/users/${badProvider.payload.user.id}/ban`,
      { banned: true, reason: '接单后失联' },
      admin.cookie
    );
    expect(ban.status).toBe(200);
    expect((await ban.json()).cleanup.orders.released).toBe(1);

    const detail = await getJson(server.base, `/api/orders/${orderId}`, buyer.cookie).then((r) => r.json());
    expect(detail.order.status).toBe('OPEN');
    expect(detail.order.providerId).toBeNull();
    expect(detail.order.releaseCount).toBe(1);
    expect(detail.order.releaseReason).toContain('封禁');
    expect(detail.order.lastProviderName).toBe('违规接单人');
  });

  it('「找人」空关键词返回 400，不再下发全站用户目录', async () => {
    const me = await registerUser(server.base, { name: '目录测试用户' });
    expect((await getJson(server.base, '/api/messages/users', me.cookie)).status).toBe(400);
    expect((await getJson(server.base, '/api/messages/users?q=%20', me.cookie)).status).toBe(400);
  });
});
