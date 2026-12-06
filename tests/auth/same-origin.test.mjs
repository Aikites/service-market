import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

const BAD_LOGIN = { email: 'nobody@example.com', password: 'wrong-password-1' };

describe('写接口同源校验', () => {
  it('没有 Origin 也没有 Sec-Fetch-Site 时放行（脚本/命令行客户端）', async () => {
    const response = await postJson(server.base, '/api/auth/login', BAD_LOGIN);
    // 放行后走到登录逻辑，密码错误返回 401，而不是同源拦截的 403。
    expect(response.status).toBe(401);
  });

  it('Origin 与 Host 不同源时 403，且不泄露原因细节', async () => {
    const response = await postJson(server.base, '/api/auth/login', BAD_LOGIN, {
      origin: 'https://evil.example',
    });
    expect(response.status).toBe(403);
    const payload = await response.json();
    expect(payload.ok).toBe(false);
  });

  it('缺 Origin 但 Sec-Fetch-Site: cross-site 时 403', async () => {
    const response = await postJson(server.base, '/api/auth/login', BAD_LOGIN, {
      'sec-fetch-site': 'cross-site',
    });
    expect(response.status).toBe(403);
  });

  it('Sec-Fetch-Site: same-origin 时不拦截', async () => {
    const response = await postJson(server.base, '/api/auth/login', BAD_LOGIN, {
      'sec-fetch-site': 'same-origin',
    });
    expect(response.status).toBe(401);
  });

  it('Origin 与 Host 同源（含端口）时放行', async () => {
    const response = await postJson(server.base, '/api/auth/login', BAD_LOGIN, {
      origin: server.base,
    });
    expect(response.status).toBe(401);
  });
});
