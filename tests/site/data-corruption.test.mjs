import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('数据文件损坏的统一降级口径', () => {
  it('论坛与订单接口返回 503，与 /api/health 一致，且不泄露路径', async () => {
    const author = await registerUser(server.base, { name: '损坏测试作者' });
    const created = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'chat', title: '损坏前的帖子', content: '先写入一条正常数据，确保文件存在。' },
      author.cookie
    );
    expect(created.status).toBe(201);
    expect((await postJson(server.base, '/api/orders', {
      title: '损坏前的订单',
      description: '这是一段足够长的订单描述文本。',
      location: '上海',
      priceCents: 100,
    }, author.cookie)).status).toBe(201);

    // 越过可能存在的 mtime 精度，再写坏文件。
    await delay(30);
    writeFileSync(server.forumFile, '{ 这不是 JSON', 'utf8');
    writeFileSync(server.ordersFile, '[broken', 'utf8');
    await delay(30);

    const health = await getJson(server.base, '/api/health');
    expect(health.status).toBe(503);

    const forum = await getJson(server.base, '/api/forum/threads');
    expect(forum.status).toBe(503);
    const forumPayload = await forum.json();
    expect(forumPayload.ok).toBe(false);
    expect(JSON.stringify(forumPayload)).not.toContain(server.forumFile);

    const orders = await getJson(server.base, '/api/orders');
    expect(orders.status).toBe(503);
    const ordersPayload = await orders.json();
    expect(JSON.stringify(ordersPayload)).not.toContain(server.ordersFile);
  });
});
