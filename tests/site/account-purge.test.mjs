// tests/site/account-purge.test.mjs —— 注销冷静期届满后的账号匿名化清理。
//
// 覆盖：
//   1. 冷静期未届满、没有申请、非管理员、匿名都不能清理；
//   2. 到期后管理员可清理：账号匿名化（邮箱 / 称呼 / 密码 / 实名清空，状态 DELETED）、会话失效、无法再登录；
//   3. 原邮箱释放，可重新注册；原 Cookie 失效；后台总览待处理注销计数正确。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TEST_PASSWORD,
  cookieOf,
  getJson,
  postJson,
  registerUser,
  startServer,
} from './helpers.mjs';

let server;
let adminCookie = '';

const ADMIN = { email: 'admin-purge@example.com', password: 'Admin-pass-123' };

beforeAll(async () => {
  server = await startServer({ ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password });
  const login = await postJson(server.base, '/api/auth/login', ADMIN);
  adminCookie = cookieOf(login);
});

afterAll(async () => {
  if (server) await server.stop();
});

function makeDeletionDue(userId) {
  const file = join(server.dir, 'auth.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const user = data.users.find((item) => item.id === userId);
  user.deletionScheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  writeFileSync(file, JSON.stringify(data, null, 2));
}

describe('注销到期清理', () => {
  it('未届满、无申请、非管理员、匿名都拒绝', async () => {
    const user = await registerUser(server.base, { name: '注销清理甲' });
    const me = await (await getJson(server.base, '/api/auth/me', user.cookie)).json();
    const userId = me.user.id;

    // 没有注销申请
    const none = await postJson(server.base, `/api/admin/users/${userId}/purge`, {}, adminCookie);
    expect(none.status).toBe(409);
    expect((await none.json()).error).toContain('没有待处理');

    // 提交申请后冷静期未届满
    const requested = await postJson(server.base, '/api/auth/deletion-request', { password: TEST_PASSWORD }, user.cookie);
    expect(requested.status).toBe(200);
    const early = await postJson(server.base, `/api/admin/users/${userId}/purge`, {}, adminCookie);
    expect(early.status).toBe(409);
    expect((await early.json()).error).toContain('冷静期尚未届满');

    // 普通用户不能调用；匿名 401
    const asUser = await postJson(server.base, `/api/admin/users/${userId}/purge`, {}, user.cookie);
    expect(asUser.status).toBe(403);
    const anonymous = await postJson(server.base, `/api/admin/users/${userId}/purge`, {});
    expect(anonymous.status).toBe(401);
  });

  it('到期后管理员清理：匿名化、会话失效、不能登录、原邮箱可重新注册', async () => {
    const user = await registerUser(server.base, { name: '待注销乙' });
    const me = await (await getJson(server.base, '/api/auth/me', user.cookie)).json();
    const userId = me.user.id;
    await postJson(server.base, '/api/auth/deletion-request', { password: TEST_PASSWORD }, user.cookie);
    makeDeletionDue(userId);

    // 概览与用户列表能看到待处理 / 已到期
    const overview = await (await getJson(server.base, '/api/admin/overview', adminCookie)).json();
    expect(overview.users.deletionPending).toBeGreaterThanOrEqual(1);
    expect(overview.users.deletionDue).toBeGreaterThanOrEqual(1);
    const list = await (await getJson(server.base, '/api/admin/users', adminCookie)).json();
    const row = list.users.find((item) => item.id === userId);
    expect(row.deletionScheduledAt).toBeTruthy();

    const purged = await postJson(server.base, `/api/admin/users/${userId}/purge`, {}, adminCookie);
    expect(purged.status).toBe(200);
    const result = await purged.json();
    expect(result.email).toBe(`deleted-${userId}@deleted.invalid`);

    // 账号记录已匿名化，原邮箱与原称呼不再出现
    const raw = JSON.parse(readFileSync(join(server.dir, 'auth.json'), 'utf8'));
    const stored = raw.users.find((item) => item.id === userId);
    expect(stored.status).toBe('DELETED');
    expect(stored.name).toBe('已注销用户');
    expect(stored.realname).toBeFalsy();
    expect(stored.passwordHash).toBe('!purged');
    expect(stored.deletionScheduledAt).toBeNull();
    expect(stored.deletionCompletedAt).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(user.email);

    // 旧会话失效，旧密码不能再登录
    expect((await getJson(server.base, '/api/auth/me', user.cookie)).status).toBe(401);
    const relogin = await postJson(server.base, '/api/auth/login', { email: user.email, password: TEST_PASSWORD });
    expect(relogin.status).toBe(401);

    // 用户列表显示已注销，重复清理 409
    const listAfter = await (await getJson(server.base, '/api/admin/users', adminCookie)).json();
    expect(listAfter.users.find((item) => item.id === userId).status).toBe('DELETED');
    const again = await postJson(server.base, `/api/admin/users/${userId}/purge`, {}, adminCookie);
    expect(again.status).toBe(409);

    // 原邮箱已释放，可重新注册
    const reRegister = await registerUser(server.base, { name: '新用户', email: user.email });
    expect(reRegister.response.status).toBe(201);
  });

  it('非 ACTIVE 状态的旧会话立即失效（即使会话记录还残留）', async () => {
    const user = await registerUser(server.base, { name: '状态兜底甲' });
    expect((await getJson(server.base, '/api/auth/me', user.cookie)).status).toBe(200);

    // 模拟：账号已被标记注销，但会话吊销那一步没成功。
    const file = join(server.dir, 'auth.json');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.users.find((item) => item.id === user.payload.user.id).status = 'DELETED';
    writeFileSync(file, JSON.stringify(data, null, 2));

    expect((await getJson(server.base, '/api/auth/me', user.cookie)).status).toBe(401);
    const write = await postJson(server.base, '/api/forum/threads', { boardSlug: 'chat', title: '失效会话发帖', content: '这条不应该发出来，用来验证旧会话已经失效。' }, user.cookie);
    expect(write.status).toBe(401);
  });

  it('管理员账号不能被清理', async () => {
    const adminMe = await (await getJson(server.base, '/api/auth/me', adminCookie)).json();
    const self = await postJson(server.base, `/api/admin/users/${adminMe.user.id}/purge`, {}, adminCookie);
    expect(self.status).toBe(400);
  });
});
