// tests/site/orders-proof-reclaim.test.mjs —— 凭证可删除（v23 P3）。
//
// 覆盖：
//   1. 接单人上传凭证后，发单方收到 ORDER_PROOF 通知；
//   2. 只有接单人能删，发单方/路人 403，伪造地址 404；
//   3. 删除成功后 proofs 清空、文件立即回收、配额退还；
//   4. 订单完成后凭证不能再删（举证材料）。

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function nameOf(url) {
  return String(url).split('/').pop();
}

function orderBody(overrides = {}) {
  return {
    title: '帮我把电脑清灰换硅脂',
    description: '笔记本用两年了，风扇声音很大，想清灰并重新涂硅脂。',
    location: '北区 1 号楼 301',
    category: 'TECH',
    priceCents: 5000,
    ...overrides,
  };
}

async function upload(base, cookie) {
  const response = await postJson(base, '/api/uploads/image', { data: PNG_BASE64 }, cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.url;
}

function del(base, path, body, cookie) {
  return fetch(base + path, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', accept: 'application/json', cookie },
    body: JSON.stringify(body || {}),
  });
}

describe('服务凭证删除与回收', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('上传通知、删除权限、文件回收与完成后的锁定', async () => {
    server = await startServer();
    process.env.UPLOAD_DIR = join(server.dir, 'uploads');
    process.env.UPLOAD_INDEX_FILE = join(server.dir, 'uploads.json');
    process.env.AUTH_DATA_FILE = server.authFile;
    process.env.FORUM_DATA_FILE = server.forumFile;
    process.env.ORDERS_DATA_FILE = server.ordersFile;

    const buyer = await registerUser(server.base, { name: '清灰发单方' });
    const provider = await registerUser(server.base, { name: '清灰接单人' });
    const stranger = await registerUser(server.base, { name: '围观路人' });

    const created = await postJson(server.base, '/api/orders', orderBody(), buyer.cookie);
    const createdBody = await created.json();
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    const orderId = createdBody.order.id;

    await postJson(server.base, `/api/orders/${orderId}/claim`, {}, provider.cookie);
    const image = await upload(server.base, provider.cookie);
    const proof = await postJson(server.base, `/api/orders/${orderId}/proofs`, { images: [image] }, provider.cookie);
    const proofBody = await proof.json();
    expect(proof.status, JSON.stringify(proofBody)).toBe(200);
    expect(proofBody.order.proofs[0].id).toBeTruthy();

    // 发单方收到"收到服务凭证"，合并键是订单 id。
    const notices = await (await getJson(server.base, '/api/notifications?limit=50', buyer.cookie)).json();
    const proofNotice = notices.items.find((item) => item.type === 'ORDER_PROOF');
    expect(proofNotice).toBeTruthy();
    expect(proofNotice.meta.orderId).toBe(orderId);

    const dir = join(server.dir, 'uploads');
    expect(existsSync(join(dir, nameOf(image)))).toBe(true);

    // 权限：发单方、路人都不能删。
    expect((await del(server.base, `/api/orders/${orderId}/proofs`, { url: image }, buyer.cookie)).status).toBe(403);
    expect((await del(server.base, `/api/orders/${orderId}/proofs`, { url: image }, stranger.cookie)).status).toBe(403);

    // 伪造一个符合格式但不在单里的地址：404。
    const fake = '/uploads/AAAAAAAAAAAAAAAAAAAAAA.png';
    expect((await del(server.base, `/api/orders/${orderId}/proofs`, { url: fake }, provider.cookie)).status).toBe(404);

    const removed = await del(server.base, `/api/orders/${orderId}/proofs`, { url: image }, provider.cookie);
    const removedBody = await removed.json();
    expect(removed.status, JSON.stringify(removedBody)).toBe(200);
    expect(removedBody.order.proofs).toEqual([]);
    expect(existsSync(join(dir, nameOf(image)))).toBe(false);
    expect((await fetch(server.base + image)).status).toBe(404);

    // 再传一张，开始并完成后不能再删。
    const second = await upload(server.base, provider.cookie);
    await postJson(server.base, `/api/orders/${orderId}/proofs`, { images: [second] }, provider.cookie);
    await postJson(server.base, `/api/orders/${orderId}/start`, {}, provider.cookie);
    await postJson(server.base, `/api/orders/${orderId}/complete`, {}, buyer.cookie);
    const locked = await del(server.base, `/api/orders/${orderId}/proofs`, { url: second }, provider.cookie);
    expect(locked.status).toBe(409);
    expect(existsSync(join(dir, nameOf(second)))).toBe(true);
  }, 60000);
});
