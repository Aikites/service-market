import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('/api/health 数据自检', () => {
  it('数据文件都还没创建时，视为空库且健康', async () => {
    const response = await getJson(server.base, '/api/health');
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload).toEqual({ ok: true, data: 'ok' });
  });

  it('数据文件损坏时返回 503，恢复后回到 200', async () => {
    const buyer = await registerUser(server.base, { name: '健康检查用户' });
    const created = await postJson(
      server.base,
      '/api/orders',
      {
        title: '健康检查订单',
        description: '用于生成 orders.json，便于验证数据损坏时的健康检查。',
        location: '上海',
        priceCents: 100,
      },
      buyer.cookie
    );
    expect(created.status).toBe(201);

    const good = readFileSync(server.ordersFile, 'utf8');
    writeFileSync(server.ordersFile, '{ not valid json', 'utf8');

    const broken = await getJson(server.base, '/api/health');
    expect(broken.status).toBe(503);
    expect((await broken.json()).ok).toBe(false);

    writeFileSync(server.ordersFile, good, 'utf8');
    const healed = await getJson(server.base, '/api/health');
    expect(healed.status).toBe(200);
    expect((await healed.json()).ok).toBe(true);
  });
});
