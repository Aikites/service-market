// tests/site/password-reset.test.mjs —— 找回密码（第二批 B2-7）。
//
// 覆盖：
//   1. 忘记密码恒返回 200，已注册邮箱会写信，未注册邮箱不写；
//   2. 弱密码 400 且令牌不烧掉；合规密码重置成功；
//   3. 重置后旧密码 401、新密码 200，且旧会话失效；
//   4. 伪造令牌 400。

import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { cookieOf, getJson, postJson, registerUser, startServer } from './helpers.mjs';

function outboxFiles(server) {
  try {
    return readdirSync(server.outboxDir);
  } catch {
    return [];
  }
}

function latestResetMail(server) {
  const files = outboxFiles(server).sort();
  for (let index = files.length - 1; index >= 0; index -= 1) {
    const text = readFileSync(`${server.outboxDir}/${files[index]}`, 'utf8');
    if (text.includes('重置你的登录密码')) return text;
  }
  return '';
}

function tokenOf(mail) {
  const match = /\/reset-password\?token=([A-Za-z0-9_-]+)/.exec(mail);
  return match ? match[1] : '';
}

describe('找回密码', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('发信、重置、旧密码与旧会话失效；未注册邮箱不发信', async () => {
    server = await startServer();
    server.outboxDir = `${server.dir}/outbox`;

    const user = await registerUser(server.base, { name: '重置用户', email: 'reset_target@example.com' });

    const before = outboxFiles(server).length;
    const unknown = await postJson(server.base, '/api/auth/forgot-password', { email: 'nobody@example.com' });
    expect(unknown.status).toBe(200);
    expect((await unknown.json()).ok).toBe(true);
    expect(outboxFiles(server).length).toBe(before);

    const forgot = await postJson(server.base, '/api/auth/forgot-password', { email: 'reset_target@example.com' });
    expect(forgot.status).toBe(200);
    const mail = latestResetMail(server);
    expect(mail).toContain('30 分钟内有效');
    const token = tokenOf(mail);
    expect(token).toBeTruthy();

    // 弱密码：400，且链接仍可用（先验密码再消费令牌）
    const weak = await postJson(server.base, '/api/auth/reset-password', { token, password: '123' });
    expect(weak.status).toBe(400);

    const reset = await postJson(server.base, '/api/auth/reset-password', {
      token,
      password: 'NewPass#2026x',
    });
    expect(reset.status, JSON.stringify(await reset.clone().json())).toBe(200);

    const reused = await postJson(server.base, '/api/auth/reset-password', {
      token,
      password: 'Another#2026y',
    });
    expect(reused.status).toBe(400);

    const forged = await postJson(server.base, '/api/auth/reset-password', {
      token: 'forged-token',
      password: 'NewPass#2026x',
    });
    expect(forged.status).toBe(400);

    // 旧会话已撤销
    const oldSession = await getJson(server.base, '/api/auth/me', user.cookie);
    expect(oldSession.status).toBe(401);

    const oldLogin = await postJson(server.base, '/api/auth/login', {
      email: 'reset_target@example.com',
      password: 'correct-horse-9',
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await postJson(server.base, '/api/auth/login', {
      email: 'reset_target@example.com',
      password: 'NewPass#2026x',
    });
    expect(newLogin.status).toBe(200);
    expect(cookieOf(newLogin)).toBeTruthy();
  }, 40000);
});
