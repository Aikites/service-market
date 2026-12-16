import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_PASSWORD, cookieOf, getJson, postJson, registerUser, startServer } from './helpers.mjs';

// 账号安全：登录状态下改密（含旧密码校验、会话轮换）与注销申请（30 天冷静期、可撤销）。
let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('修改密码', () => {
  it('未登录返回 401', async () => {
    const response = await postJson(server.base, '/api/auth/change-password', {
      currentPassword: 'x',
      newPassword: 'y',
    }, '');
    expect(response.status).toBe(401);
  });

  it('当前密码不对返回 400，且原密码仍然可用', async () => {
    const user = await registerUser(server.base, { name: '改密甲' });
    const bad = await postJson(server.base, '/api/auth/change-password', {
      currentPassword: 'wrong-pass-123',
      newPassword: 'brand-new-pass-1',
    }, user.cookie);
    expect(bad.status).toBe(400);

    // 原密码还能登录，说明没有被误改。
    const login = await postJson(server.base, '/api/auth/login', {
      email: user.email,
      password: TEST_PASSWORD,
    });
    expect(login.status).toBe(200);
  });

  it('新密码与旧密码相同、或命中弱口令，都被拒', async () => {
    const user = await registerUser(server.base, { name: '改密乙' });
    const same = await postJson(server.base, '/api/auth/change-password', {
      currentPassword: TEST_PASSWORD,
      newPassword: TEST_PASSWORD,
    }, user.cookie);
    expect(same.status).toBe(400);

    const weak = await postJson(server.base, '/api/auth/change-password', {
      currentPassword: TEST_PASSWORD,
      newPassword: '12345678',
    }, user.cookie);
    expect(weak.status).toBe(400);
  });

  it('改密成功：旧会话失效、新会话可用、旧密码不能再登录', async () => {
    const user = await registerUser(server.base, { name: '改密丙' });
    const changed = await postJson(server.base, '/api/auth/change-password', {
      currentPassword: TEST_PASSWORD,
      newPassword: 'fresh-pass-9876',
    }, user.cookie);

    expect(changed.status).toBe(200);
    const newCookie = cookieOf(changed);
    expect(newCookie).toContain('sm_session=');

    // 旧 Cookie 已被吊销。
    expect((await getJson(server.base, '/api/auth/me', user.cookie)).status).toBe(401);
    // 新 Cookie 仍然登录着，用户不用重新登录。
    expect((await getJson(server.base, '/api/auth/me', newCookie)).status).toBe(200);

    const oldLogin = await postJson(server.base, '/api/auth/login', {
      email: user.email,
      password: TEST_PASSWORD,
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await postJson(server.base, '/api/auth/login', {
      email: user.email,
      password: 'fresh-pass-9876',
    });
    expect(newLogin.status).toBe(200);
  });
});

describe('注销申请', () => {
  it('密码错误时不写入申请', async () => {
    const user = await registerUser(server.base, { name: '注销甲' });
    const bad = await postJson(server.base, '/api/auth/deletion-request', { password: 'nope-nope-123' }, user.cookie);
    expect(bad.status).toBe(400);

    const me = await (await getJson(server.base, '/api/auth/me', user.cookie)).json();
    expect(me.user.deletionScheduledAt).toBeNull();
  });

  it('提交后记录 30 天冷静期，重复提交 409，撤销后恢复', async () => {
    const user = await registerUser(server.base, { name: '注销乙' });
    const created = await postJson(
      server.base,
      '/api/auth/deletion-request',
      { password: TEST_PASSWORD, reason: '不再需要这个账号' },
      user.cookie
    );
    expect(created.status).toBe(200);
    const payload = await created.json();
    expect(payload.user.deletionScheduledAt).toBeTruthy();

    const days = (Date.parse(payload.user.deletionScheduledAt) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThanOrEqual(30);

    const me = await (await getJson(server.base, '/api/auth/me', user.cookie)).json();
    expect(me.user.deletionScheduledAt).toBe(payload.user.deletionScheduledAt);

    const duplicate = await postJson(server.base, '/api/auth/deletion-request', { password: TEST_PASSWORD }, user.cookie);
    expect(duplicate.status).toBe(409);

    const cancelled = await postJson(server.base, '/api/auth/deletion-cancel', {}, user.cookie);
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).user.deletionScheduledAt).toBeNull();

    const after = await (await getJson(server.base, '/api/auth/me', user.cookie)).json();
    expect(after.user.deletionScheduledAt).toBeNull();

    // 撤销后可以再次申请。
    const again = await postJson(server.base, '/api/auth/deletion-request', { password: TEST_PASSWORD }, user.cookie);
    expect(again.status).toBe(200);
  });
});

describe('匿名 /api/auth/me', () => {
  it('不带会话 Cookie 时返回 200 + user:null，避免控制台必然报 401', async () => {
    const response = await getJson(server.base, '/api/auth/me');
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ok).toBe(true);
    expect(payload.user).toBeNull();
  });

  it('带着失效 Cookie 仍然返回 401（会话失效是要让前端知道的）', async () => {
    const response = await getJson(server.base, '/api/auth/me', 'sm_session=deadbeef');
    expect(response.status).toBe(401);
  });
});
