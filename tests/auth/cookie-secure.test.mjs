import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextEmail, postJson, startServer, TEST_PASSWORD } from './helpers.mjs';

let server;

beforeAll(async () => {
  // 线上最常见的坑：设了 NODE_ENV=production，但站点还是 HTTP。
  server = await startServer({ NODE_ENV: 'production' });
});

afterAll(async () => {
  await server.stop();
});

describe('Cookie 的 Secure 标记', () => {
  it('NODE_ENV=production 但走 HTTP 时不加 Secure，登录不会被浏览器丢弃', async () => {
    const email = nextEmail('secure');
    const response = await postJson(server.base, '/api/auth/register', {
      name: 'Cookie 测试用户',
      email,
      password: TEST_PASSWORD,
      acceptTerms: true,
      ageConfirmed: true,
    });
    expect(response.status).toBe(201);
    const cookie = response.headers.get('set-cookie');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).not.toContain('Secure');
  });

  it('请求声明 X-Forwarded-Proto: https 时加 Secure', async () => {
    const email = nextEmail('securehttps');
    await postJson(server.base, '/api/auth/register', {
      name: 'Cookie 加密用户',
      email,
      password: TEST_PASSWORD,
      acceptTerms: true,
      ageConfirmed: true,
    });

    // 认证测试的 postJson 第 4 个参数是自定义头。
    const login = await postJson(
      server.base,
      '/api/auth/login',
      { email, password: TEST_PASSWORD },
      { 'x-forwarded-proto': 'https' }
    );
    expect(login.status).toBe(200);
    expect(login.headers.get('set-cookie')).toContain('Secure');
  });
});
