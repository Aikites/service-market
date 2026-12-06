// tests/site/forum-pin.test.mjs —— 后台置顶入口（v22 收尾第 4 项）。
//
// 背景：pinned 字段一直存在、列表排序也认，但没有任何接口能把它设成 true，
// 全站置顶恒为 false —— 数据模型有能力、运营上没有入口。
//
// 覆盖：
//   1. 非管理员 403、匿名 401；
//   2. pinned 不是布尔值 400（防止 "false" 字符串被当成真值）；
//   3. 置顶后帖子列表第一条就是它，取消置顶后回落到按时间排序；
//   4. 已删除的帖子不能置顶 409；不存在的帖子 404。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let adminCookie;
let user;

function threadBody(title) {
  return {
    boardSlug: 'chat',
    title,
    content: '这是一段足够长的正文，用于验证后台置顶入口与列表排序。',
  };
}

async function pin(threadId, pinned, cookie = adminCookie) {
  const response = await postJson(server.base, `/api/admin/threads/${threadId}/pin`, { pinned }, cookie);
  return { response, payload: await response.json().catch(() => ({})) };
}

beforeAll(async () => {
  server = await startServer({
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'Admin-pass-123',
  });
  user = await registerUser(server.base, { name: '置顶测试发帖人' });
  const login = await postJson(server.base, '/api/auth/login', {
    email: 'admin@example.com',
    password: 'Admin-pass-123',
  });
  expect(login.status).toBe(200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

afterAll(async () => {
  if (server) await server.stop();
});

describe('后台置顶', () => {
  it('权限、类型与排序', async () => {
    const first = await (await postJson(server.base, '/api/forum/threads', threadBody('先发的普通帖'), user.cookie)).json();
    // 睡 5ms 让 createdAt 有区分度，避免同毫秒并列。
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await (await postJson(server.base, '/api/forum/threads', threadBody('后发的置顶帖'), user.cookie)).json();

    const anonymous = await pin(second.thread.id, true, '');
    expect(anonymous.response.status).toBe(401);
    const denied = await pin(second.thread.id, true, user.cookie);
    expect(denied.response.status).toBe(403);

    const wrongType = await pin(second.thread.id, 'false');
    expect(wrongType.response.status).toBe(400);

    const missing = await pin('thr_does_not_exist', true);
    expect(missing.response.status).toBe(404);

    const pinned = await pin(second.thread.id, true);
    expect(pinned.response.status).toBe(200);
    expect(pinned.payload.pinned).toBe(true);

    const list = await (await getJson(server.base, '/api/forum/threads?board=chat')).json();
    expect(list.items[0].id).toBe(second.thread.id);
    expect(list.items[0].pinned).toBe(true);

    // 取消置顶后回到按时间倒序：后发的那条仍然第一，但 pinned 变回 false。
    const unpinned = await pin(second.thread.id, false);
    expect(unpinned.response.status).toBe(200);
    expect(unpinned.payload.pinned).toBe(false);

    const after = await (await getJson(server.base, '/api/forum/threads?board=chat')).json();
    expect(after.items[0].id).toBe(second.thread.id);
    expect(after.items[0].pinned).toBe(false);
    expect(after.items[1].id).toBe(first.thread.id);

    // 删除后不能再置顶：运营位只对公开内容生效。
    await fetch(`${server.base}/api/admin/threads/${second.thread.id}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    });
    const deleted = await pin(second.thread.id, true);
    expect(deleted.response.status).toBe(409);
  }, 40000);
});
