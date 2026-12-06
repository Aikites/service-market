import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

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
      boardSlug: 'tech',
      title: '互动测试帖子',
      content: '这个帖子用于测试回复与点赞，正文长度足够。',
      ...overrides,
    },
    cookie
  );
  const payload = await response.json();
  expect(response.status).toBe(201);
  return payload.thread;
}

describe('论坛：回复与点赞', () => {
  it('回复后详情立即可见，回复按时间正序', async () => {
    const author = await registerUser(server.base, { name: '楼主' });
    const replier = await registerUser(server.base, { name: '回复者' });
    const thread = await createThreadAs(author.cookie);

    const anonymous = await postJson(server.base, `/api/forum/threads/${thread.id}/replies`, {
      content: '未登录回复应被拒绝',
    });
    expect(anonymous.status).toBe(401);

    const first = await postJson(
      server.base,
      `/api/forum/threads/${thread.id}/replies`,
      { content: '第一条回复' },
      replier.cookie
    );
    expect(first.status).toBe(201);

    const second = await postJson(
      server.base,
      `/api/forum/threads/${thread.id}/replies`,
      { content: '第二条回复' },
      author.cookie
    );
    expect(second.status).toBe(201);

    const detail = await (await getJson(server.base, `/api/forum/threads/${thread.id}`)).json();
    expect(detail.replies.total).toBe(2);
    expect(detail.replies.items.map((reply) => reply.content)).toEqual(['第一条回复', '第二条回复']);
    expect(detail.replies.items[0].authorName).toBe('回复者');
    expect(detail.thread.replyCount).toBe(2);
  });

  it('空回复与超长回复返回 400', async () => {
    const user = await registerUser(server.base);
    const thread = await createThreadAs(user.cookie);

    const empty = await postJson(
      server.base,
      `/api/forum/threads/${thread.id}/replies`,
      { content: '   ' },
      user.cookie
    );
    expect(empty.status).toBe(400);

    const tooLong = await postJson(
      server.base,
      `/api/forum/threads/${thread.id}/replies`,
      { content: 'a'.repeat(2001) },
      user.cookie
    );
    expect(tooLong.status).toBe(400);
  });

  it('点赞两次切换为取消，likes 不重复', async () => {
    const author = await registerUser(server.base);
    const liker = await registerUser(server.base);
    const thread = await createThreadAs(author.cookie, { title: '点赞测试帖子' });

    const anonymous = await postJson(server.base, `/api/forum/threads/${thread.id}/like`, {});
    expect(anonymous.status).toBe(401);

    // 作者不能给自己的帖子点赞（服务端 400）。
    const selfLike = await postJson(server.base, `/api/forum/threads/${thread.id}/like`, {}, author.cookie);
    expect(selfLike.status).toBe(400);

    const liked = await postJson(server.base, `/api/forum/threads/${thread.id}/like`, {}, liker.cookie);
    const likedPayload = await liked.json();
    expect(liked.status).toBe(200);
    expect(likedPayload.liked).toBe(true);
    expect(likedPayload.likeCount).toBe(1);

    const withCookie = await (
      await getJson(server.base, `/api/forum/threads/${thread.id}`, liker.cookie)
    ).json();
    expect(withCookie.thread.liked).toBe(true);
    expect(withCookie.thread.likeCount).toBe(1);

    const unliked = await postJson(server.base, `/api/forum/threads/${thread.id}/like`, {}, liker.cookie);
    const unlikedPayload = await unliked.json();
    expect(unlikedPayload.liked).toBe(false);
    expect(unlikedPayload.likeCount).toBe(0);

    const store = server.readForum();
    const rows = store.likes.filter((like) => like.threadId === thread.id);
    expect(rows).toHaveLength(0);
  });

  it('同一用户重复点赞只保留一条记录', async () => {
    const author = await registerUser(server.base);
    const liker = await registerUser(server.base);
    const thread = await createThreadAs(author.cookie, { title: '重复点赞测试帖' });

    await postJson(server.base, `/api/forum/threads/${thread.id}/like`, {}, liker.cookie);
    const store = server.readForum();
    const rows = store.likes.filter((like) => like.threadId === thread.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(liker.payload.user.id);
  });
});
