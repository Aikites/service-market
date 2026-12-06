import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

function makeThread(title) {
  return {
    boardSlug: 'chat',
    title,
    content: '这是一段足够长的帖子正文，用来验证论坛关键词搜索。',
  };
}

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('论坛关键词搜索', () => {
  it('q 能命中标题与正文，命中不到时返回空列表', async () => {
    const author = await registerUser(server.base, { name: '搜索帖作者' });

    const first = await postJson(server.base, '/api/forum/threads', makeThread('显卡驱动装不上'), author.cookie);
    const second = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'chat', title: '食堂推荐', content: '正文里提到了三号窗口的红烧肉。' },
      author.cookie
    );
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const byTitle = await getJson(server.base, '/api/forum/threads?q=显卡').then((r) => r.json());
    expect(byTitle.items.length).toBe(1);
    expect(byTitle.items[0].title).toBe('显卡驱动装不上');
    expect(byTitle.q).toBe('显卡');

    const byContent = await getJson(server.base, '/api/forum/threads?q=红烧肉').then((r) => r.json());
    expect(byContent.items.length).toBe(1);
    expect(byContent.items[0].title).toBe('食堂推荐');

    const none = await getJson(server.base, '/api/forum/threads?q=这个关键词不存在').then((r) => r.json());
    expect(none.items).toEqual([]);
    expect(none.total).toBe(0);
  });
});
