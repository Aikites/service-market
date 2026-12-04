import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let adminCookie;

beforeAll(async () => {
  server = await startServer({
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'Admin-pass-123',
  });
  // 注册普通用户会触发 ensureAdminUser，创建 ADMIN_EMAIL 对应的管理员。
  await registerUser(server.base, { name: '普通用户' });
  const login = await postJson(server.base, '/api/auth/login', {
    email: 'admin@example.com',
    password: 'Admin-pass-123',
  });
  expect(login.status).toBe(200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

afterAll(async () => {
  await server.stop();
});

describe('管理员接口', () => {
  it('ADMIN 能看总览/用户/订单；匿名 401，USER 403', async () => {
    const user = await registerUser(server.base, { name: '无权用户' });

    for (const path of ['/api/admin/overview', '/api/admin/users', '/api/admin/orders']) {
      const anonymous = await getJson(server.base, path);
      expect(anonymous.status).toBe(401);

      const denied = await getJson(server.base, path, user.cookie);
      expect(denied.status).toBe(403);

      const allowed = await getJson(server.base, path, adminCookie);
      expect(allowed.status).toBe(200);
    }
  });

  it('总览返回用户/帖子/订单数量', async () => {
    const response = await getJson(server.base, '/api/admin/overview', adminCookie);
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload).toHaveProperty('users');
    expect(payload).toHaveProperty('orders');
    expect(typeof payload.users.total).toBe('number');
    expect(typeof payload.orders.total).toBe('number');
  });
});
