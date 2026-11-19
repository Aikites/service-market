import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteJson, getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

async function createThreadAs(cookie, overrides = {}) {
  const response = await postJson(
    server.base,
    '/api/forum/threads',
    {
      boardSlug: 'demand',
      title: '待删除的帖子',
      content: '这个帖子会被作者软删除，正文长度足够。',
      ...overrides,
    },
    cookie
  );
  const payload = await response.json();
  expect(response.status).toBe(201);
  return payload.thread;
}

describe('论坛：作者软删除', () => {
  it('作者删除后列表与详情不可见，记录只标 DELETED', async () => {
    const author = await registerUser(server.base, { name: '作者' });
    const thread = await createThreadAs(author.cookie);

    const reply = await postJson(
      server.base,
      `/api/forum/threads/${thread.id}/replies`,
      { content: '删除前的回复' },
      author.cookie
    );
    expect(reply.status).toBe(201);

    const removed = await deleteJson(server.base, `/api/forum/threads/${thread.id}`, author.cookie);
    const removedPayload = await removed.json();
    expect(removed.status).toBe(200);
    expect(removedPayload.ok).toBe(true);
    expect(removedPayload.deleted).toBe(true);

    const list = await (await getJson(server.base, '/api/forum/threads?board=demand')).json();
    expect(list.items.map((item) => item.id)).not.toContain(thread.id);

    const detail = await getJson(server.base, `/api/forum/threads/${thread.id}`);
    expect(detail.status).toBe(404);

    const store = server.readForum();
    const stored = store.threads.find((item) => item.id === thread.id);
    expect(stored).toBeTruthy();
    expect(stored.status).toBe('DELETED');
    const replies = store.replies.filter((item) => item.threadId === thread.id);
    expect(replies).toHaveLength(1);
    expect(replies[0].status).toBe('DELETED');
  });

  it('非作者删除 403，未登录删除 401', async () => {
    const author = await registerUser(server.base, { name: '真作者' });
    const other = await registerUser(server.base, { name: '路人' });
    const thread = await createThreadAs(author.cookie, { title: '别人不能删的帖子' });

    const anonymous = await deleteJson(server.base, `/api/forum/threads/${thread.id}`);
    expect(anonymous.status).toBe(401);

    const forbidden = await deleteJson(server.base, `/api/forum/threads/${thread.id}`, other.cookie);
    expect(forbidden.status).toBe(403);
    expect((await forbidden.json()).ok).toBe(false);

    const stillThere = await getJson(server.base, `/api/forum/threads/${thread.id}`);
    expect(stillThere.status).toBe(200);
  });

  it('重复删除已删除的帖子返回 404', async () => {
    const author = await registerUser(server.base);
    const thread = await createThreadAs(author.cookie, { title: '重复删除的帖子' });

    expect((await deleteJson(server.base, `/api/forum/threads/${thread.id}`, author.cookie)).status).toBe(200);
    expect((await deleteJson(server.base, `/api/forum/threads/${thread.id}`, author.cookie)).status).toBe(404);
  });
});
