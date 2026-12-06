import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cookieOf, getJson, postJson, registerUser, request, startServer } from './helpers.mjs';

let server;

function makeThread(overrides = {}) {
  return {
    boardSlug: 'chat',
    title: '举报与频控测试帖',
    content: '这是一段足够长的帖子正文，用于验证举报与发帖频控。',
    ...overrides,
  };
}

async function createThread(cookie, overrides) {
  const response = await postJson(server.base, '/api/forum/threads', makeThread(overrides), cookie);
  const payload = await response.json();
  expect(response.status).toBe(201);
  return payload.thread;
}

async function promoteToAdmin(userId) {
  const data = JSON.parse(readFileSync(server.authFile, 'utf8'));
  const user = data.users.find((item) => item.id === userId);
  user.role = 'ADMIN';
  writeFileSync(server.authFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

beforeAll(async () => {
  server = await startServer({ ORDER_SWEEP_INTERVAL_MS: '0' });
});

afterAll(async () => {
  await server.stop();
});

describe('私信拉黑与举报', () => {
  it('拉黑后双向都不能发送，历史仍可读；取消拉黑后恢复', async () => {
    const a = await registerUser(server.base, { name: '拉黑甲' });
    const b = await registerUser(server.base, { name: '拉黑乙' });
    const peerId = b.payload.user.id;

    const first = await postJson(server.base, `/api/messages/with/${peerId}`, { body: '先正常说一句' }, a.cookie);
    expect(first.status).toBe(201);

    const block = await postJson(server.base, `/api/messages/block/${peerId}`, {}, a.cookie);
    expect(block.status).toBe(200);
    expect((await block.json()).blocked).toBe(true);

    const bToA = await postJson(server.base, `/api/messages/with/${a.payload.user.id}`, { body: '还能发吗' }, b.cookie);
    expect(bToA.status).toBe(403);

    const aToB = await postJson(server.base, `/api/messages/with/${peerId}`, { body: '我也不能发' }, a.cookie);
    expect(aToB.status).toBe(403);

    const thread = await getJson(server.base, `/api/messages/with/${peerId}`, a.cookie).then((r) => r.json());
    expect(thread.blocked).toBe(true);
    expect(thread.blockedByMe).toBe(true);
    expect(thread.messages.length).toBe(1);

    const unblock = await request(server.base, `/api/messages/block/${peerId}`, { method: 'DELETE', cookie: a.cookie });
    expect(unblock.status).toBe(200);

    const again = await postJson(server.base, `/api/messages/with/${peerId}`, { body: '恢复发送' }, a.cookie);
    expect(again.status).toBe(201);
  });

  it('不能拉黑自己，重复举报 409，理由过短 400', async () => {
    const a = await registerUser(server.base, { name: '举报甲' });
    const b = await registerUser(server.base, { name: '举报乙' });
    const aId = a.payload.user.id;
    const bId = b.payload.user.id;

    expect((await postJson(server.base, `/api/messages/block/${aId}`, {}, a.cookie)).status).toBe(400);

    const first = await postJson(server.base, `/api/messages/report/${bId}`, { reason: '持续发送骚扰信息' }, a.cookie);
    expect(first.status).toBe(201);

    const duplicate = await postJson(server.base, `/api/messages/report/${bId}`, { reason: '再举报一次' }, a.cookie);
    expect(duplicate.status).toBe(409);

    const tooShort = await postJson(server.base, `/api/messages/report/${bId}`, { reason: '烦' }, a.cookie);
    expect(tooShort.status).toBe(400);
  });
});

describe('论坛频控与自赞限制', () => {
  it('同一用户 60 秒内第 4 帖返回 429', async () => {
    const author = await registerUser(server.base, { name: '刷屏作者' });
    for (let index = 1; index <= 3; index += 1) {
      const response = await postJson(
        server.base,
        '/api/forum/threads',
        makeThread({ title: `频控测试帖 ${index}` }),
        author.cookie
      );
      expect(response.status).toBe(201);
    }
    const fourth = await postJson(server.base, '/api/forum/threads', makeThread({ title: '频控测试帖 4' }), author.cookie);
    expect(fourth.status).toBe(429);
    expect(fourth.headers.get('retry-after')).toBeTruthy();
  });

  it('同一用户 60 秒内第 11 条回复返回 429', async () => {
    const author = await registerUser(server.base, { name: '回复作者' });
    const replier = await registerUser(server.base, { name: '回复者' });
    const thread = await createThread(author.cookie);

    for (let index = 1; index <= 10; index += 1) {
      const response = await postJson(
        server.base,
        `/api/forum/threads/${thread.id}/replies`,
        { content: `第 ${index} 条回复` },
        replier.cookie
      );
      expect(response.status).toBe(201);
    }
    const eleventh = await postJson(
      server.base,
      `/api/forum/threads/${thread.id}/replies`,
      { content: '第 11 条回复' },
      replier.cookie
    );
    expect(eleventh.status).toBe(429);
  });

  it('自己的帖子不能点赞', async () => {
    const author = await registerUser(server.base, { name: '自赞作者' });
    const thread = await createThread(author.cookie);
    const like = await postJson(server.base, `/api/forum/threads/${thread.id}/like`, {}, author.cookie);
    expect(like.status).toBe(400);
  });
});

describe('举报处置与封禁', () => {
  it('非管理员不能读举报列表；管理员可处置，重复处置 409', async () => {
    const author = await registerUser(server.base, { name: '被举报作者' });
    const reporter = await registerUser(server.base, { name: '举报人' });
    const admin = await registerUser(server.base, { name: '管理员' });
    await promoteToAdmin(admin.payload.user.id);

    const thread = await createThread(author.cookie);
    const report = await postJson(
      server.base,
      `/api/forum/threads/${thread.id}/report`,
      { reason: '这是广告刷屏内容' },
      reporter.cookie
    );
    const reportPayload = await report.json();
    expect(report.status).toBe(201);

    const denied = await getJson(server.base, '/api/admin/reports?status=OPEN');
    expect(denied.status).toBe(401);

    const list = await getJson(server.base, '/api/admin/reports?status=OPEN', admin.cookie).then((r) => r.json());
    const found = list.reports.find((item) => item.id === reportPayload.report.id);
    expect(found).toBeTruthy();
    expect(found.targetName).toBe(thread.title);

    const handled = await postJson(
      server.base,
      `/api/admin/reports/${reportPayload.report.id}/handle`,
      { action: 'DISMISS', note: '内容不违规' },
      admin.cookie
    );
    expect(handled.status).toBe(200);
    expect((await handled.json()).report.status).toBe('DISMISSED');

    const again = await postJson(
      server.base,
      `/api/admin/reports/${reportPayload.report.id}/handle`,
      { action: 'RESOLVE' },
      admin.cookie
    );
    expect(again.status).toBe(409);
  });

  it('封禁后旧会话失效、登录被拒；解封后恢复', async () => {
    const admin = await registerUser(server.base, { name: '封禁管理员' });
    await promoteToAdmin(admin.payload.user.id);
    const target = await registerUser(server.base, { name: '被封用户', email: 'ban_target@example.com' });
    const targetId = target.payload.user.id;

    const ban = await postJson(
      server.base,
      `/api/admin/users/${targetId}/ban`,
      { banned: true, reason: '测试封禁' },
      admin.cookie
    );
    expect(ban.status).toBe(200);

    expect((await getJson(server.base, '/api/auth/me', target.cookie)).status).toBe(401);

    const login = await postJson(server.base, '/api/auth/login', {
      email: 'ban_target@example.com',
      password: 'correct-horse-9',
    });
    expect(login.status).toBe(403);

    const unban = await postJson(
      server.base,
      `/api/admin/users/${targetId}/ban`,
      { banned: false },
      admin.cookie
    );
    expect(unban.status).toBe(200);

    const relogin = await postJson(server.base, '/api/auth/login', {
      email: 'ban_target@example.com',
      password: 'correct-horse-9',
    });
    expect(relogin.status).toBe(200);
    expect(cookieOf(relogin)).toBeTruthy();
  });
});
