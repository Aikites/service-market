// tests/site/order-edit-images.test.mjs —— 编辑订单时改附图（v23 P3）。
//
// 覆盖：
//   1. 未接单时可换图，旧图文件立即回收；
//   2. 可清空全部附图；
//   3. 超过 3 张 400，伪造地址 400；
//   4. 被接单后改图 409。

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { request, registerUser, startServer } from './helpers.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function nameOf(url) {
  return String(url).split('/').pop();
}

function orderBody(overrides = {}) {
  return {
    title: '帮我把宿舍窗帘装上去',
    description: '窗帘杆和帘子都买好了，需要打孔固定并挂上去，工具我有。',
    location: '南区 2 号楼 108',
    category: 'ERRAND',
    priceCents: 4000,
    ...overrides,
  };
}

async function upload(base, cookie) {
  const response = await postJson(base, '/api/uploads/image', { data: PNG_BASE64 }, cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.url;
}

function postJson(base, path, body, cookie) {
  return request(base, path, { method: 'POST', body, cookie });
}

function patchJson(base, path, body, cookie) {
  return request(base, path, { method: 'PATCH', body, cookie });
}

describe('编辑订单附图', () => {
  let server;
  let buyer;
  let provider;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('换图、清空、上限与被接单后的锁定', async () => {
    server = await startServer();
    process.env.UPLOAD_DIR = join(server.dir, 'uploads');
    process.env.UPLOAD_INDEX_FILE = join(server.dir, 'uploads.json');
    process.env.AUTH_DATA_FILE = server.authFile;
    process.env.FORUM_DATA_FILE = server.forumFile;
    process.env.ORDERS_DATA_FILE = server.ordersFile;

    buyer = await registerUser(server.base, { name: '窗帘发单方' });
    provider = await registerUser(server.base, { name: '窗帘接单人' });

    const first = await upload(server.base, buyer.cookie);
    const created = await postJson(server.base, '/api/orders', orderBody({ images: [first] }), buyer.cookie);
    const createdBody = await created.json();
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    const orderId = createdBody.order.id;

    const dir = join(server.dir, 'uploads');

    const second = await upload(server.base, buyer.cookie);
    const replaced = await patchJson(server.base, `/api/orders/${orderId}`, { images: [second] }, buyer.cookie);
    const replacedBody = await replaced.json();
    expect(replaced.status, JSON.stringify(replacedBody)).toBe(200);
    expect(replacedBody.order.images).toEqual([second]);
    expect(existsSync(join(dir, nameOf(first)))).toBe(false);
    expect((await fetch(server.base + first)).status).toBe(404);

    // 伪造地址、超过 3 张都拒绝，且不影响已存的图。
    const fake = await patchJson(server.base, `/api/orders/${orderId}`, { images: ['/uploads/aaaaaaaaaaaaaaaa.png'] }, buyer.cookie);
    expect(fake.status).toBe(400);

    const four = [];
    for (let index = 0; index < 4; index += 1) four.push(await upload(server.base, buyer.cookie));
    const tooMany = await patchJson(server.base, `/api/orders/${orderId}`, { images: four }, buyer.cookie);
    expect(tooMany.status).toBe(400);

    const cleared = await patchJson(server.base, `/api/orders/${orderId}`, { images: [] }, buyer.cookie);
    const clearedBody = await cleared.json();
    expect(cleared.status, JSON.stringify(clearedBody)).toBe(200);
    expect(clearedBody.order.images).toEqual([]);
    expect(existsSync(join(dir, nameOf(second)))).toBe(false);

    // 被接单后不能再换图。
    await postJson(server.base, `/api/orders/${orderId}/claim`, {}, provider.cookie);
    const denied = await patchJson(server.base, `/api/orders/${orderId}`, { title: '换个标题试试看' }, buyer.cookie);
    expect(denied.status).toBe(409);
  }, 60000);
});
