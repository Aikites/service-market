// tests/site/admin-bootstrap.test.mjs —— 管理员引导（ADMIN_EMAIL）的边界。
// 核心回归：2026-12-10 线上事故 —— 管理员邮箱改绑后环境变量还写着旧邮箱，
// 任何一次注册都会补建一个「旧邮箱 + 配置文件明文口令」的 ADMIN。
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { postJson, registerUser, startServer } from './helpers.mjs';

let server;

afterEach(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
});

const usersOf = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).users : []);
const adminsOf = (file) => usersOf(file).filter((user) => user.role === 'ADMIN');

describe('管理员引导', () => {
  it('空库 + ADMIN_EMAIL：注册时引导出一个 ADMIN，且能用该口令登录', async () => {
    server = await startServer({ ADMIN_EMAIL: 'boot@example.com', ADMIN_PASSWORD: 'Boot-pass-123' });
    const { response } = await registerUser(server.base, { name: '首个用户' });
    expect(response.status).toBe(201);

    const admins = adminsOf(server.authFile);
    expect(admins).toHaveLength(1);
    expect(admins[0].email).toBe('boot@example.com');

    const login = await postJson(server.base, '/api/auth/login', {
      email: 'boot@example.com',
      password: 'Boot-pass-123',
    });
    expect(login.status).toBe(200);
  });

  it('库里已有 ADMIN 时，ADMIN_EMAIL 指向别的邮箱也不补建（改绑邮箱的回归）', async () => {
    server = await startServer({ ADMIN_EMAIL: 'old@example.com', ADMIN_PASSWORD: 'Old-pass-123' });
    await registerUser(server.base, { name: '引导用' });
    expect(adminsOf(server.authFile)).toHaveLength(1);

    // 模拟「管理员改绑了邮箱，但环境变量 ADMIN_EMAIL 还写着旧邮箱」：
    // 直接改数据文件，保持 role=ADMIN 不变。读缓存按 inode+mtime+size 失效，外部改写也会生效。
    const store = JSON.parse(readFileSync(server.authFile, 'utf8'));
    store.users.find((user) => user.email === 'old@example.com').email = 'new@qq.com';
    writeFileSync(server.authFile, JSON.stringify(store, null, 2), 'utf8');

    // 一次普通注册会触发 ensureAdminUser()：修复前这里会凭空多出一个 ADMIN。
    const { response } = await registerUser(server.base, { name: '触发引导' });
    expect(response.status).toBe(201);

    const admins = adminsOf(server.authFile);
    expect(admins).toHaveLength(1);
    expect(admins[0].email).toBe('new@qq.com');
    expect(usersOf(server.authFile).some((user) => user.email === 'old@example.com')).toBe(false);

    // 旧邮箱不该能用配置文件里的口令登进来（这正是事故里被利用的入口）。
    const login = await postJson(server.base, '/api/auth/login', {
      email: 'old@example.com',
      password: 'Old-pass-123',
    });
    expect(login.status).toBe(401);
  });
});
