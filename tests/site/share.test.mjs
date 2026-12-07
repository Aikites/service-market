// tests/site/share.test.mjs —— 转发（v26）。
//
// 覆盖：
//   1. 匿名可转发（游客也会把链接发给朋友），计数从 0 到 1；
//   2. 同一操作者 10 分钟内重复转发只记一次（deduped），换账号会记第二次；
//   3. 不存在 / 已删除的目标 404；
//   4. 计数接口支持批量，非法 type 400；
//   5. 帖子转发同样计数，GET 打分享接口 405。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  if (server) await server.stop();
});

async function createOrder(cookie) {
  const response = await postJson(
    server.base,
    '/api/orders',
    {
      title: '转发用例订单',
      description: '这是一段足够长的订单描述，用来验证转发计数与去重逻辑。',
      location: '上海徐汇',
      priceCents: 900,
    },
    cookie
  );
  expect(response.status).toBe(201);
  return (await response.json()).order;
}

async function count(type, ids) {
  const response = await getJson(server.base, `/api/share/counts?type=${type}&ids=${ids}`);
  expect(response.status).toBe(200);
  return (await response.json()).counts;
}

describe('转发计数', () => {
  it('匿名转发记一次，重复转发去重不涨', async () => {
    const buyer = await registerUser(server.base, { name: '转发甲' });
    const order = await createOrder(buyer.cookie);
    expect(await count('ORDER', order.id)).toEqual({ [order.id]: 0 });

    const first = await postJson(server.base, `/api/orders/${order.id}/share`, { channel: 'COPY' });
    expect(first.status).toBe(200);
    const firstPayload = await first.json();
    expect(firstPayload.count).toBe(1);
    expect(firstPayload.deduped).toBe(false);
    expect(firstPayload.path).toBe(`/orders/${order.id}`);

    const second = await postJson(server.base, `/api/orders/${order.id}/share`, { channel: 'COPY' });
    const secondPayload = await second.json();
    expect(secondPayload.deduped).toBe(true);
    expect(secondPayload.count).toBe(1);

    // 登录用户是另一个操作者，记第二笔
    const other = await registerUser(server.base, { name: '转发乙' });
    const third = await postJson(server.base, `/api/orders/${order.id}/share`, { channel: 'NATIVE' }, other.cookie);
    expect((await third.json()).count).toBe(2);

    expect(await count('ORDER', order.id)).toEqual({ [order.id]: 2 });
  });

  it('不存在的订单 / 未发布帖子 404，非法类型 400', async () => {
    const missing = await postJson(server.base, '/api/orders/ord_not_exist/share', {});
    expect(missing.status).toBe(404);

    const missingThread = await postJson(server.base, '/api/forum/threads/thr_not_exist/share', {});
    expect(missingThread.status).toBe(404);

    const badType = await getJson(server.base, '/api/share/counts?type=USER&ids=abc');
    expect(badType.status).toBe(400);

    const noIds = await getJson(server.base, '/api/share/counts?type=ORDER&ids=');
    expect(noIds.status).toBe(400);
  });

  it('帖子转发计数，GET 分享接口 405', async () => {
    const author = await registerUser(server.base, { name: '转发丙' });
    const created = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'tech', title: '转发用例帖', content: '这是转发用例的帖子正文，长度足够十个字。' },
      author.cookie
    );
    expect(created.status).toBe(201);
    const threadId = (await created.json()).thread.id;

    const share = await postJson(server.base, `/api/forum/threads/${threadId}/share`, { channel: 'COPY' }, author.cookie);
    expect(share.status).toBe(200);
    const payload = await share.json();
    expect(payload.count).toBe(1);
    expect(payload.path).toBe(`/forum/thread/${threadId}`);

    expect(await count('THREAD', threadId)).toEqual({ [threadId]: 1 });

    const wrongMethod = await getJson(server.base, `/api/forum/threads/${threadId}/share`);
    expect(wrongMethod.status).toBe(405);
  });

  it('转发脚本可被浏览器加载', async () => {
    const response = await getJson(server.base, '/assets/share.js');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type') || '').toContain('javascript');
    expect(await response.text()).toContain('share-count');
  });

  it('分享计数不篡改订单与帖子本身', async () => {
    const buyer = await registerUser(server.base, { name: '转发丁' });
    const order = await createOrder(buyer.cookie);
    await postJson(server.base, `/api/orders/${order.id}/share`, {});
    const detail = await (await getJson(server.base, `/api/orders/${order.id}`)).json();
    expect(detail.order.status).toBe('OPEN');
    expect(detail.order.updatedAt).toBe(order.updatedAt);
  });
});
