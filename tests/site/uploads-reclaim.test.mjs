// tests/site/uploads-reclaim.test.mjs —— 图片回收（v23 P3：配额只增不减）。
//
// 覆盖：
//   1. 带图发单后删单：图片文件立即消失、配额记录清空、URL 变 404；
//   2. 没被任何数据引用的孤图：宽限期内不动，宽限期为 0 时被 GC 清掉；
//   3. GC 只删白名单命名的文件，且配额账本同步清理。

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { postJson, registerUser, startServer } from './helpers.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function nameOf(url) {
  return String(url).split('/').pop();
}

async function upload(base, cookie) {
  const response = await postJson(base, '/api/uploads/image', { data: PNG_BASE64 }, cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.url;
}

function orderBody(overrides = {}) {
  return {
    title: '帮我把旧书搬到楼下',
    description: '一共两箱书，从 5 楼搬到宿舍楼下，有电梯。',
    location: '西区 5 号楼',
    category: 'ERRAND',
    priceCents: 2000,
    ...overrides,
  };
}

// 让本进程里的 GC 模块指向同一个临时目录；服务子进程用的是同一组 env。
function bindUploadsEnv(server) {
  process.env.UPLOAD_DIR = join(server.dir, 'uploads');
  process.env.UPLOAD_INDEX_FILE = join(server.dir, 'uploads.json');
  process.env.AUTH_DATA_FILE = server.authFile;
  process.env.FORUM_DATA_FILE = server.forumFile;
  process.env.ORDERS_DATA_FILE = server.ordersFile;
}

describe('删除内容时回收图片', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('删单立即回收附图与配额，孤图交给 GC', async () => {
    server = await startServer();
    bindUploadsEnv(server);

    const buyer = await registerUser(server.base, { name: '搬书发单方' });
    const attached = await upload(server.base, buyer.cookie);
    const orphan = await upload(server.base, buyer.cookie);

    const dir = join(server.dir, 'uploads');
    expect(existsSync(join(dir, nameOf(attached)))).toBe(true);
    expect(existsSync(join(dir, nameOf(orphan)))).toBe(true);

    const created = await postJson(server.base, '/api/orders', orderBody({ images: [attached] }), buyer.cookie);
    const createdBody = await created.json();
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    const orderId = createdBody.order.id;

    const indexBefore = JSON.parse(readFileSync(join(server.dir, 'uploads.json'), 'utf8'));
    expect(indexBefore.files).toHaveLength(2);

    const removed = await fetch(`${server.base}/api/orders/${orderId}`, {
      method: 'DELETE',
      headers: { cookie: buyer.cookie, 'content-type': 'application/json', accept: 'application/json' },
      body: '{}',
    });
    expect(removed.status).toBe(200);

    // 附图随订单一起走；没被引用的孤图还在。
    expect(existsSync(join(dir, nameOf(attached)))).toBe(false);
    expect(existsSync(join(dir, nameOf(orphan)))).toBe(true);
    expect((await fetch(server.base + attached)).status).toBe(404);

    const indexAfter = JSON.parse(readFileSync(join(server.dir, 'uploads.json'), 'utf8'));
    expect(indexAfter.files.map((item) => item.name)).toEqual([nameOf(orphan)]);

    // 宽限期内的孤图不动。
    const { collectUploadsGarbage } = await import('../../src/uploads/gc.mjs');
    const guarded = collectUploadsGarbage({ graceMs: 3600 * 1000 });
    expect(guarded.removed).toBe(0);
    expect(guarded.young).toBe(1);
    expect(existsSync(join(dir, nameOf(orphan)))).toBe(true);

    const swept = collectUploadsGarbage({ graceMs: 0 });
    expect(swept.removed).toBe(1);
    expect(swept.freedBytes).toBeGreaterThan(0);
    expect(existsSync(join(dir, nameOf(orphan)))).toBe(false);
    expect(readdirSync(dir)).toHaveLength(0);

    const finalIndex = JSON.parse(readFileSync(join(server.dir, 'uploads.json'), 'utf8'));
    expect(finalIndex.files).toEqual([]);
  }, 60000);

  it('删帖也回收附图，且不碰无关文件', async () => {
    const author = await registerUser(server.base, { name: '论坛发图作者' });
    const image = await upload(server.base, author.cookie);
    const dir = join(server.dir, 'uploads');

    // 放一个不符合命名规则的文件：回收逻辑不该碰它。
    const keep = join(dir, 'README.txt');
    writeFileSync(keep, 'not an upload');

    const created = await postJson(
      server.base,
      '/api/forum/threads',
      {
        boardSlug: 'tech',
        title: '这张图里的报错怎么解决',
        content: '启动时一直提示端口占用，试过换端口也不行，求思路。',
        images: [image],
      },
      author.cookie
    );
    const createdBody = await created.json();
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    const threadId = createdBody.thread.id;

    const del = await fetch(`${server.base}/api/forum/threads/${threadId}`, {
      method: 'DELETE',
      headers: { cookie: author.cookie, accept: 'application/json' },
    });
    expect(del.status).toBe(200);

    expect(existsSync(join(dir, nameOf(image)))).toBe(false);
    expect((await fetch(server.base + image)).status).toBe(404);
    expect(existsSync(keep)).toBe(true);

    // 删完之后 GC 也不会碰 README.txt，账本里没有它。
    const { collectUploadsGarbage } = await import('../../src/uploads/gc.mjs');
    const summary = collectUploadsGarbage({ graceMs: 0 });
    expect(summary.removed).toBe(0);
    expect(existsSync(keep)).toBe(true);
    expect(JSON.parse(readFileSync(join(server.dir, 'uploads.json'), 'utf8')).files).toEqual([]);
  }, 60000);
});
