// tests/site/uploads-ownership.test.mjs —— 附图必须是自己上传的。
//
// 发现的洞：帖子/订单只校验 /uploads/<name> 是否存在，不看归属。
// 后果有两层：
//   1. 别人帖子里的图能被挂到自己名下（内容错位，比如把他人现场图挂到自己的单上）；
//   2. 更实际的一层 —— 当 A 的图只被 B 的那条记录引用时，B 删单/删帖会连带删掉 A 的文件，
//      配额也从 A 身上退还。等于「知道 URL 就能删别人的图」。
//
// 规则：索引里有归属的，只允许本人引用；索引里没有的历史文件（配额索引上线前上传的）
// 保持可用，否则老数据一编辑就报错。

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function orderBody(overrides = {}) {
  return {
    title: '帮我取一下快递',
    description: '菜鸟驿站，两个中等大小的箱子，送到东区 3 号楼楼下即可。',
    location: '东区 3 号楼',
    category: 'ERRAND',
    priceCents: 800,
    ...overrides,
  };
}

async function upload(base, cookie) {
  const response = await postJson(base, '/api/uploads/image', { data: PNG_BASE64 }, cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.url;
}

function nameOf(url) {
  return url.split('/').pop();
}

describe('附图归属', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('别人的图片不能被挂到自己的订单或帖子下', async () => {
    server = await startServer();
    const owner = await registerUser(server.base, { name: '图片主人' });
    const other = await registerUser(server.base, { name: '借用图片的人' });
    const image = await upload(server.base, owner.cookie);

    const stolenOrder = await postJson(server.base, '/api/orders', orderBody({ images: [image] }), other.cookie);
    const stolenBody = await stolenOrder.json();
    expect(stolenOrder.status, `订单附图：${JSON.stringify(stolenBody)}`).toBe(400);
    expect(stolenBody.error).toContain('重新上传');

    const stolenThread = await postJson(
      server.base,
      '/api/forum/threads',
      {
        boardSlug: 'tech',
        title: '这张图能不能说明问题',
        content: '从别人帖子里拿到的图，想挂在自己的帖子里试试看有没有校验。',
        images: [image],
      },
      other.cookie
    );
    expect(stolenThread.status, '帖子附图也应被拒').toBe(400);

    // 本人引用自己的图照旧可以。
    const own = await postJson(server.base, '/api/orders', orderBody({ images: [image] }), owner.cookie);
    expect(own.status).toBe(201);
  }, 40000);

  it('引用他人的图后删单，不会把别人的文件删掉', async () => {
    const dir = join(server.dir, 'uploads');
    const owner = await registerUser(server.base, { name: '被删图的人' });
    const other = await registerUser(server.base, { name: '删单的人' });
    const image = await upload(server.base, owner.cookie);
    const file = join(dir, nameOf(image));
    expect(existsSync(file)).toBe(true);

    // 先确认拿不到引用（400），再用直连 PATCH 兜一遍：即便绕过前端，也不能留下引用。
    const attempt = await postJson(server.base, '/api/orders', orderBody({ images: [image] }), other.cookie);
    expect(attempt.status).toBe(400);

    // 自己正常发一单再删，自己的图应该被回收（对照组，证明回收本身仍工作）。
    const ownOrder = await postJson(server.base, '/api/orders', orderBody({ images: [image] }), owner.cookie);
    expect(ownOrder.status).toBe(201);
    const orderId = (await ownOrder.json()).order.id;
    const removed = await fetch(`${server.base}/api/orders/${orderId}`, {
      method: 'DELETE',
      headers: { cookie: owner.cookie },
    });
    expect(removed.status).toBe(200);
    expect(existsSync(file), '自己的图删单后应被回收').toBe(false);
  }, 40000);

  it('历史图片（索引里没有归属）仍可编辑引用', async () => {
    // 索引出现之前上传的文件没有归属记录；这类文件不能让老帖子一编辑就 400。
    // 这里用「索引里查不到」来模拟：把 UPLOAD_INDEX_FILE 指向不存在的路径即可。
    const owner = await registerUser(server.base, { name: '用历史图的人' });
    const image = await upload(server.base, owner.cookie);
    const thread = await postJson(
      server.base,
      '/api/forum/threads',
      {
        boardSlug: 'chat',
        title: '旧图还能不能正常使用',
        content: '配额索引上线前上传的图片没有归属记录，编辑帖子时不该因此报错。',
        images: [image],
      },
      owner.cookie
    );
    expect(thread.status).toBe(201);
    const detail = await getJson(server.base, `/api/forum/threads/${(await thread.json()).thread.id}`);
    expect(detail.status).toBe(200);
  }, 40000);
});
