import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('私信会话分页', () => {
  it('limit 只返回最近一页，before 能往前翻，翻完 hasMore=false', async () => {
    const a = await registerUser(server.base, { name: '分页甲' });
    const b = await registerUser(server.base, { name: '分页乙' });
    const bId = b.payload.user.id;

    for (const body of ['第一条', '第二条', '第三条']) {
      const sent = await postJson(server.base, `/api/messages/with/${bId}`, { body }, a.cookie);
      expect(sent.status).toBe(201);
    }

    const page1 = await getJson(server.base, `/api/messages/with/${a.payload.user.id}?limit=2`, b.cookie).then((r) => r.json());
    expect(page1.messages.map((message) => message.body)).toEqual(['第二条', '第三条']);
    expect(page1.hasMore).toBe(true);
    expect(page1.oldestAt).toBeTruthy();

    const page2 = await getJson(
      server.base,
      `/api/messages/with/${a.payload.user.id}?limit=2&before=${encodeURIComponent(page1.oldestAt)}`,
      b.cookie
    ).then((r) => r.json());
    expect(page2.messages.map((message) => message.body)).toEqual(['第一条']);
    expect(page2.hasMore).toBe(false);
  });

  it('空会话返回 hasMore=false，不报错', async () => {
    const a = await registerUser(server.base, { name: '空会话甲' });
    const b = await registerUser(server.base, { name: '空会话乙' });
    const thread = await getJson(server.base, `/api/messages/with/${b.payload.user.id}`, a.cookie).then((r) => r.json());
    expect(thread.messages).toEqual([]);
    expect(thread.hasMore).toBe(false);
  });

  it('翻历史不会把没看过的新消息标成已读', async () => {
    const a = await registerUser(server.base, { name: '未读甲' });
    const b = await registerUser(server.base, { name: '未读乙' });
    const aId = a.payload.user.id;
    const bId = b.payload.user.id;

    await postJson(server.base, `/api/messages/with/${bId}`, { body: '旧消息一' }, a.cookie);
    await postJson(server.base, `/api/messages/with/${aId}`, { body: '旧消息二' }, b.cookie);
    await postJson(server.base, `/api/messages/with/${bId}`, { body: '最新消息' }, a.cookie);

    const unreadBefore = await getJson(server.base, '/api/messages/unread', b.cookie).then((r) => r.json());
    expect(unreadBefore.unread).toBe(2);

    const oldest = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const older = await getJson(
      server.base,
      `/api/messages/with/${aId}?limit=1&before=${encodeURIComponent(oldest)}`,
      b.cookie
    );
    expect(older.status).toBe(200);

    // 翻历史（带 before）不触发已读，未读数保持原样。
    const unreadAfter = await getJson(server.base, '/api/messages/unread', b.cookie).then((r) => r.json());
    expect(unreadAfter.unread).toBe(2);
  });
});
