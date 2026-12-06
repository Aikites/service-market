import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('私信', () => {
  it('A 能给 B 发消息，B 的会话和未读数正确，读后清零', async () => {
    const a = await registerUser(server.base, { name: '私信A' });
    const b = await registerUser(server.base, { name: '私信B' });
    expect(a.response.status).toBe(201);
    expect(b.response.status).toBe(201);

    const sent = await postJson(
      server.base,
      `/api/messages/with/${b.payload.user.id}`,
      { body: '你好，这个订单还在吗？' },
      a.cookie
    );
    expect([200, 201]).toContain(sent.status);

    const conversations = await getJson(server.base, '/api/messages/conversations', b.cookie);
    const convPayload = await conversations.json();
    expect(conversations.status).toBe(200);
    expect(convPayload.conversations).toHaveLength(1);
    expect(convPayload.conversations[0].unreadCount).toBe(1);

    const unreadBefore = await (await getJson(server.base, '/api/messages/unread', b.cookie)).json();
    expect(unreadBefore.unread).toBe(1);

    const thread = await getJson(server.base, `/api/messages/with/${a.payload.user.id}`, b.cookie);
    expect(thread.status).toBe(200);
    const threadPayload = await thread.json();
    expect(threadPayload.messages).toHaveLength(1);

    const unreadAfter = await (await getJson(server.base, '/api/messages/unread', b.cookie)).json();
    expect(unreadAfter.unread).toBe(0);
  });

  it('未登录 401，不能给自己发，非法 peer 404', async () => {
    const a = await registerUser(server.base, { name: '私信校验' });
    const anonymous = await postJson(server.base, `/api/messages/with/${a.payload.user.id}`, { body: 'hi' });
    expect(anonymous.status).toBe(401);

    const self = await postJson(server.base, `/api/messages/with/${a.payload.user.id}`, { body: 'hi' }, a.cookie);
    expect(self.status).toBe(400);

    const missing = await postJson(server.base, '/api/messages/with/not-a-real-user', { body: 'hi' }, a.cookie);
    expect([400, 404]).toContain(missing.status);
  });

  it('连发会被限流：第 6 条 429，带 Retry-After，且不再落库', async () => {
    const sender = await registerUser(server.base, { name: '私信刷屏' });
    const receiver = await registerUser(server.base, { name: '被刷屏' });
    const url = `/api/messages/with/${receiver.payload.user.id}`;

    const statuses = [];
    for (let index = 0; index < 6; index += 1) {
      const response = await postJson(server.base, url, { body: `刷屏测试第 ${index} 条` }, sender.cookie);
      statuses.push(response.status);
      if (index === 5) {
        const payload = await response.json();
        expect(response.status).toBe(429);
        expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(payload.retryAfter).toBeGreaterThan(0);
      }
    }

    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);

    const thread = await (await getJson(server.base, `/api/messages/with/${sender.payload.user.id}`, receiver.cookie)).json();
    expect(thread.messages).toHaveLength(5);
  });
});
