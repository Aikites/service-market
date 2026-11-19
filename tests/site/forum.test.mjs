import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('论坛：公开读 + 登录写', () => {
  it('GET /api/forum/boards 公开返回三个板块', async () => {
    const response = await getJson(server.base, '/api/forum/boards');
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.ok).toBe(true);
    expect(payload.boards.map((board) => board.slug).sort()).toEqual(['chat', 'demand', 'tech']);
    expect(payload.boards.every((board) => typeof board.name === 'string' && board.name.length > 0)).toBe(true);
  });

  it('GET /api/forum/threads 公开可读，返回分页字段', async () => {
    const response = await getJson(server.base, '/api/forum/threads?page=1');
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.ok).toBe(true);
    expect(Array.isArray(payload.items)).toBe(true);
    expect(payload.page).toBe(1);
    expect(payload.pageSize).toBe(20);
    expect(typeof payload.total).toBe('number');
    expect(typeof payload.totalPages).toBe('number');
  });

  it('未登录发帖 401；登录后发帖 201，并出现在列表与详情', async () => {
    const anonymous = await postJson(server.base, '/api/forum/threads', {
      boardSlug: 'tech',
      title: '未登录发帖应被拒绝',
      content: '这段正文长度足够十个字符。',
    });
    expect(anonymous.status).toBe(401);
    expect((await anonymous.json()).ok).toBe(false);

    const user = await registerUser(server.base, { name: '发帖用户' });
    expect(user.response.status).toBe(201);

    const created = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'tech', title: '第一个论坛帖子', content: '这是论坛测试正文，长度足够十个字。' },
      user.cookie
    );
    const payload = await created.json();

    expect(created.status).toBe(201);
    expect(payload.ok).toBe(true);
    expect(payload.thread.boardSlug).toBe('tech');
    expect(payload.thread.status).toBe('PUBLISHED');
    expect(payload.thread.authorId).toBe(user.payload.user.id);
    expect(payload.thread.authorName).toBe('发帖用户');

    const list = await (await getJson(server.base, '/api/forum/threads?board=tech')).json();
    expect(list.items.map((thread) => thread.id)).toContain(payload.thread.id);
    expect(list.items.every((thread) => thread.status === 'PUBLISHED')).toBe(true);

    const detail = await getJson(server.base, `/api/forum/threads/${payload.thread.id}`);
    const detailPayload = await detail.json();
    expect(detail.status).toBe(200);
    expect(detailPayload.thread.id).toBe(payload.thread.id);
    expect(detailPayload.thread.content).toBe('这是论坛测试正文，长度足够十个字。');
    expect(detailPayload.replies.items).toEqual([]);
  });

  it('标题 3 字、正文 9 字、未知板块均返回 400', async () => {
    const user = await registerUser(server.base);

    const shortTitle = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'tech', title: '短标题', content: '正文长度是足够的十个字以上。' },
      user.cookie
    );
    expect(shortTitle.status).toBe(400);
    expect((await shortTitle.json()).ok).toBe(false);

    const shortContent = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'tech', title: '正文太短的帖子', content: '九个字符的正文啊啊' },
      user.cookie
    );
    expect(shortContent.status).toBe(400);

    const unknownBoard = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'nope', title: '未知板块的帖子', content: '正文长度是足够的十个字以上。' },
      user.cookie
    );
    expect(unknownBoard.status).toBe(400);
  });

  it('GET /api/forum/threads/:id 未知 id 返回 404', async () => {
    const response = await getJson(server.base, '/api/forum/threads/thr_does_not_exist');
    expect(response.status).toBe(404);
  });

  it('forum 页面路由返回 HTML，T-001 只读接口保持不变', async () => {
    for (const pathname of ['/forum', '/forum/new', '/forum/board/tech', '/forum/thread/thr_x']) {
      const response = await getJson(server.base, pathname);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
    }

    const bids = await getJson(server.base, '/api/bids');
    const bidsPayload = await bids.json();
    expect(bids.status).toBe(200);
    expect(bidsPayload.count).toBe(3);
    expect(Array.isArray(bidsPayload.bids)).toBe(true);

    const budget = await (await getJson(server.base, '/api/budget')).json();
    expect(budget.ok).toBe(true);
    expect(budget.daily_max_cny).toBe(8);
  });
});
