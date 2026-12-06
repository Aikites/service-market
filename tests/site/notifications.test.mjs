// tests/site/notifications.test.mjs —— 通知中心（B1-5）。
//
// 覆盖 4 类事件里最关键的 3 类（接单 / 回复 / 评价）+ 已读与越权：
//   1. 发单方收到 ORDER_CLAIMED；
//   2. 标记已读与 all=true 的幂等；
//   3. 同一帖连回 3 次合并成 1 条（count=3）；
//   4. 被评价方收到 REVIEW_RECEIVED；
//   5. 未登录 401；用别人的通知 id 标记已读不生效。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let alice;
let bob;
let orderId;
let claimedNotice;

function orderBody(overrides = {}) {
  return {
    title: '通知测试订单',
    description: '这是一段足够长的订单描述，用于通知中心验证。',
    location: '上海浦东',
    priceCents: 600,
    ...overrides,
  };
}

async function listNotices(cookie, query = '') {
  const response = await getJson(server.base, `/api/notifications${query}`, cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(200);
  return payload;
}

beforeAll(async () => {
  server = await startServer();
  alice = await registerUser(server.base, { name: '通知发单人' });
  bob = await registerUser(server.base, { name: '通知接单人' });
});

afterAll(async () => {
  if (server) await server.stop();
});

describe('通知中心', () => {
  it('发单方的单被接走时收到 1 条 ORDER_CLAIMED', async () => {
    const created = await postJson(server.base, '/api/orders', orderBody(), alice.cookie);
    const order = (await created.json()).order;
    orderId = order.id;
    expect(created.status).toBe(201);

    const claim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, bob.cookie);
    expect(claim.status).toBe(200);

    const payload = await listNotices(alice.cookie);
    expect(payload.unread).toBe(1);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].type).toBe('ORDER_CLAIMED');
    expect(payload.items[0].count).toBe(1);
    expect(payload.items[0].link).toBe(`/orders/${order.id}`);
    expect(payload.items[0].readAt).toBeNull();
    claimedNotice = payload.items[0];

    // 接单人自己不该收到「你的单被接走」这类通知
    const bobPayload = await listNotices(bob.cookie);
    expect(bobPayload.unread).toBe(0);
  }, 30000);

  it('标记已读后 unread 归零，all=true 幂等', async () => {
    const read = await postJson(
      server.base,
      '/api/notifications/read',
      { ids: [claimedNotice.id] },
      alice.cookie
    );
    const readBody = await read.json();
    expect(read.status).toBe(200);
    expect(readBody.unread).toBe(0);
    expect(readBody.changed).toBe(1);

    const after = await listNotices(alice.cookie);
    expect(after.unread).toBe(0);
    expect(after.items[0].readAt).toBeTruthy();

    // 再全读一次：没有未读可改，changed=0，不报错
    const again = await postJson(server.base, '/api/notifications/read', { all: true }, alice.cookie);
    const againBody = await again.json();
    expect(again.status).toBe(200);
    expect(againBody.changed).toBe(0);
    expect(againBody.unread).toBe(0);
  }, 30000);

  it('同一帖连回 3 次只产生 1 条通知且 count=3', async () => {
    const thread = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'chat', title: '通知合并测试帖', content: '这是一段足够长的正文，用于验证回复通知合并。' },
      alice.cookie
    );
    const threadBody = await thread.json();
    expect(thread.status, JSON.stringify(threadBody)).toBe(201);

    for (let index = 1; index <= 3; index += 1) {
      const reply = await postJson(
        server.base,
        `/api/forum/threads/${threadBody.thread.id}/replies`,
        { content: `第 ${index} 条回复` },
        bob.cookie
      );
      expect(reply.status, `第 ${index} 条回复`).toBe(201);
    }

    const payload = await listNotices(alice.cookie);
    const replies = payload.items.filter((item) => item.type === 'FORUM_REPLY');
    expect(replies).toHaveLength(1);
    expect(replies[0].count).toBe(3);
    expect(replies[0].link).toContain('/forum/thread/');
    expect(payload.unread).toBe(1);
  }, 30000);

  it('被评价方收到 REVIEW_RECEIVED，且完成时已收到 ORDER_COMPLETED', async () => {
    expect((await postJson(server.base, `/api/orders/${orderId}/start`, {}, bob.cookie)).status).toBe(200);
    expect((await postJson(server.base, `/api/orders/${orderId}/complete`, {}, alice.cookie)).status).toBe(200);

    const review = await postJson(
      server.base,
      `/api/orders/${orderId}/review`,
      { rating: 5, comment: '服务很到位' },
      alice.cookie
    );
    expect(review.status).toBe(201);

    const payload = await listNotices(bob.cookie);

    // v21：完成订单会主动提醒接单人去互评——评价率低的根因就是没人回来点第二次。
    const completions = payload.items.filter((item) => item.type === 'ORDER_COMPLETED');
    expect(completions).toHaveLength(1);
    expect(completions[0].body).toContain('确认完成');
    expect(completions[0].link).toBe(`/orders/${orderId}`);

    const reviews = payload.items.filter((item) => item.type === 'REVIEW_RECEIVED');
    expect(reviews).toHaveLength(1);
    expect(reviews[0].body).toContain('5 星');
    expect(reviews[0].link).toBe(`/orders/${orderId}`);
    // 两条未读：完成提醒 + 收到评价。
    expect(payload.unread).toBe(2);
  }, 30000);

  it('未登录 401；用别人的通知 id 标记已读不影响对方', async () => {
    const anonymous = await fetch(`${server.base}/api/notifications`, { headers: { accept: 'application/json' } });
    expect(anonymous.status).toBe(401);

    const bobPayload = await listNotices(bob.cookie);
    const bobNoticeId = bobPayload.items[0].id;

    // alice 拿着 bob 的通知 id 去标记：接口 200，但 changed=0，bob 仍是未读
    const forged = await postJson(
      server.base,
      '/api/notifications/read',
      { ids: [bobNoticeId] },
      alice.cookie
    );
    const forgedBody = await forged.json();
    expect(forged.status).toBe(200);
    expect(forgedBody.changed).toBe(0);

    // bob 有两条未读（完成提醒 + 收到评价），alice 拿他的 id 标记一条都不该生效。
    const bobAfter = await listNotices(bob.cookie);
    expect(bobAfter.unread).toBe(2);
    expect(bobAfter.items.every((item) => item.readAt === null)).toBe(true);
  }, 30000);
});
