import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createThread } from '../../src/forum/service.mjs';
import { getJson, registerUser, startServer } from './helpers.mjs';

let server;
let author;

beforeAll(async () => {
  server = await startServer();
  // 进程内直接调用 createThread（T-004 的复用方式），必须读写同一个临时数据文件。
  process.env.FORUM_DATA_FILE = server.forumFile;
  process.env.AUTH_DATA_FILE = server.authFile;
  author = await registerUser(server.base, { name: '买家' });
  expect(author.response.status).toBe(201);
});

afterAll(async () => {
  delete process.env.FORUM_DATA_FILE;
  delete process.env.AUTH_DATA_FILE;
  await server.stop();
});

describe('论坛：订单讨论帖关联（T-004 复用点）', () => {
  it('createThread 写入 refType=ORDER/refId，HTTP 详情返回该关联', async () => {
    const orderId = 'ord_test_0001';
    const thread = await createThread({
      boardSlug: 'demand',
      title: '订单讨论：帮我修电脑',
      content: '订单描述：电脑开不了机；地点：教室；预算 8 元。',
      authorId: author.payload.user.id,
      refType: 'ORDER',
      refId: orderId,
    });

    expect(thread.id.startsWith('thr_')).toBe(true);
    expect(thread.refType).toBe('ORDER');
    expect(thread.refId).toBe(orderId);
    expect(thread.boardSlug).toBe('demand');

    const detail = await getJson(server.base, `/api/forum/threads/${thread.id}`);
    const detailPayload = await detail.json();
    expect(detail.status).toBe(200);
    expect(detailPayload.thread.refType).toBe('ORDER');
    expect(detailPayload.thread.refId).toBe(orderId);
    expect(detailPayload.thread.authorName).toBe('买家');
  });

  it('订单讨论帖出现在 demand 板块列表', async () => {
    const list = await (await getJson(server.base, '/api/forum/threads?board=demand')).json();
    const linked = list.items.filter((item) => item.refType === 'ORDER');
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.every((item) => typeof item.refId === 'string' && item.refId.length > 0)).toBe(true);
  });

  it('置顶帖子排在列表最前面', async () => {
    const normal = await createThread({
      boardSlug: 'tech',
      title: '普通帖子排序测试',
      content: '这是普通帖子，用于验证置顶优先的排序规则。',
      authorId: author.payload.user.id,
    });
    const pinned = await createThread({
      boardSlug: 'tech',
      title: '置顶帖子排序测试',
      content: '这是置顶帖子，应该排在普通帖子之前。',
      authorId: author.payload.user.id,
      pinned: true,
    });

    const list = await (await getJson(server.base, '/api/forum/threads?board=tech')).json();
    expect(list.items[0].id).toBe(pinned.id);
    expect(list.items[0].pinned).toBe(true);
    expect(list.items.findIndex((item) => item.id === normal.id)).toBeGreaterThan(0);
  });

  it('refType/refId 必须成对且合法', async () => {
    const base = {
      boardSlug: 'demand',
      title: '非法关联的帖子',
      content: '这个帖子用于验证 refType 与 refId 的配对校验。',
      authorId: author.payload.user.id,
    };

    await expect(createThread({ ...base, refType: 'ORDER' })).rejects.toThrow('refType 与 refId');
    await expect(createThread({ ...base, refId: 'ord_x' })).rejects.toThrow('refType 与 refId');
    await expect(createThread({ ...base, refType: 'PAYMENT', refId: 'pay_1' })).rejects.toThrow(
      'refType 只支持'
    );
    await expect(createThread({ ...base, refType: 'ORDER', refId: 'bad id!' })).rejects.toThrow(
      'refId 不合法'
    );
  });

  it('缺少 authorId 时拒绝创建（未登录）', async () => {
    await expect(
      createThread({
        boardSlug: 'demand',
        title: '没有作者的帖子',
        content: '这个帖子没有作者，应该被拒绝创建。',
      })
    ).rejects.toThrow('未登录');
  });
});
