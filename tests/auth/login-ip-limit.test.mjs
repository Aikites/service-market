// tests/auth/login-ip-limit.test.mjs —— 登录的「IP 总闸」。
//
// 背景：原先只按「IP + 邮箱」限流，同一个 IP 换邮箱就能无限撞库。
// 这里验证第二道闸：同一 IP 的失败总数达到阈值后，即使密码正确也先 429。

import { describe, expect, it } from 'vitest';
import { postJson, registerUser, startServer, TEST_PASSWORD } from '../site/helpers.mjs';

const WRONG = 'wrong-password-1';

async function withServer(env, run) {
  const server = await startServer(env);
  try {
    await run(server);
  } finally {
    await server.stop();
  }
}

describe('登录 IP 总闸', () => {
  it('同一 IP 用不同邮箱连续失败到阈值后，正确密码也被 429 拦下', async () => {
    await withServer({ LOGIN_IP_MAX_FAILURES: '4' }, async (server) => {
      const victim = await registerUser(server.base);
      expect(victim.response.status).toBe(201);

      // 4 个不同邮箱各失败 1 次：单邮箱桶（5 次/分钟）不会被触发，只有 IP 桶在涨。
      for (let index = 0; index < 4; index += 1) {
        const response = await postJson(server.base, '/api/auth/login', {
          email: `ghost${index}-${Date.now()}@example.com`,
          password: WRONG,
        });
        expect(response.status).toBe(401);
      }

      const blocked = await postJson(server.base, '/api/auth/login', {
        email: victim.email,
        password: TEST_PASSWORD,
      });
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBeTruthy();
      const payload = await blocked.json();
      expect(payload.ok).toBe(false);
      expect(payload.error).toContain('频繁');
    });
  });

  it('成功登录不会清零 IP 桶，换邮箱也绕不过去', async () => {
    await withServer({ LOGIN_IP_MAX_FAILURES: '4' }, async (server) => {
      const victim = await registerUser(server.base);

      expect(
        (await postJson(server.base, '/api/auth/login', { email: victim.email, password: WRONG })).status
      ).toBe(401);
      expect(
        (
          await postJson(server.base, '/api/auth/login', {
            email: victim.email,
            password: TEST_PASSWORD,
          })
        ).status
      ).toBe(200);

      // 成功一次后继续失败：IP 桶累计 1 → 3，还没到 4。
      for (let index = 0; index < 2; index += 1) {
        const response = await postJson(server.base, '/api/auth/login', {
          email: `other${index}-${Date.now()}@example.com`,
          password: WRONG,
        });
        expect(response.status).toBe(401);
      }

      // 正向确认：还没到阈值时正确密码仍可登录（不是把正常用户一起锁死）。
      expect(
        (
          await postJson(server.base, '/api/auth/login', {
            email: victim.email,
            password: TEST_PASSWORD,
          })
        ).status
      ).toBe(200);

      // 再失败一次到阈值 4，之后正确密码也被拦。
      expect(
        (
          await postJson(server.base, '/api/auth/login', {
            email: `last-${Date.now()}@example.com`,
            password: WRONG,
          })
        ).status
      ).toBe(401);

      expect(
        (
          await postJson(server.base, '/api/auth/login', {
            email: victim.email,
            password: TEST_PASSWORD,
          })
        ).status
      ).toBe(429);
    });
  });
});
