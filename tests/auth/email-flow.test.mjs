// tests/auth/email-flow.test.mjs —— 邮箱验证与找回密码的完整链路（v23 P2）。
//
// 之前这两条链路是"哑"的：接口齐全、令牌也会生成，但从来没验证过
// 邮件能不能真的发出去、令牌能不能从邮件里取出来用掉。
// 这里用 outbox 通道（未配 SMTP 时的落盘实现）走完：
//   注册 → 读邮件 → 验证邮箱 → 通知；
//   忘记密码 → 读邮件 → 重置 → 旧会话失效 → 新密码登录 → 安全通知 + 确认邮件。

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getJson, nextEmail, postJson, registerUser, startServer, TEST_PASSWORD } from '../site/helpers.mjs';

function latestMail(server, needle) {
  const dir = join(server.dir, 'outbox');
  if (!existsSync(dir)) return null;
  const rows = readdirSync(dir)
    .filter((name) => name.endsWith('.eml'))
    .map((name) => {
      const file = join(dir, name);
      return { file, mtime: statSync(file).mtimeMs, text: readFileSync(file, 'utf8') };
    })
    .filter((row) => row.text.includes(needle))
    .sort((a, b) => b.mtime - a.mtime);
  return rows[0] || null;
}

function tokenFrom(text, path) {
  const match = new RegExp(`${path}\\?token=([A-Za-z0-9_-]+)`).exec(text || '');
  return match ? match[1] : null;
}

describe('邮箱验证', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('注册后能收到验证邮件，令牌可用且只能用一次', async () => {
    server = await startServer();
    const email = nextEmail('verify');
    const user = await registerUser(server.base, { name: '验证邮箱用户', email });

    expect(user.response.status, JSON.stringify(user.payload)).toBe(201);
    expect(user.payload.user.emailVerified).toBe(false);
    expect(user.payload.verificationSent).toBe(true);

    const mail = latestMail(server, '验证你的邮箱');
    expect(mail, '验证邮件没有写进 outbox').toBeTruthy();
    expect(mail.text).toContain(email);
    const token = tokenFrom(mail.text, '/verify-email');
    expect(token).toBeTruthy();

    const verified = await postJson(server.base, '/api/auth/verify-email', { token }, '');
    const verifiedBody = await verified.json();
    expect(verified.status, JSON.stringify(verifiedBody)).toBe(200);
    expect(verifiedBody.user.emailVerified).toBe(true);

    const me = await (await getJson(server.base, '/api/auth/me', user.cookie)).json();
    expect(me.user.emailVerified).toBe(true);

    const notices = await (await getJson(server.base, '/api/notifications?limit=20', user.cookie)).json();
    expect(notices.items.some((item) => item.type === 'ACCOUNT_VERIFIED')).toBe(true);

    // 一次性：同一个令牌再用一次 400。
    const replay = await postJson(server.base, '/api/auth/verify-email', { token }, '');
    expect(replay.status).toBe(400);
  }, 40000);
});

describe('找回密码', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('邮件令牌重置密码，旧会话失效并留下安全通知', async () => {
    server = await startServer();
    const email = nextEmail('reset');
    const user = await registerUser(server.base, { name: '找回密码用户', email });

    const forgot = await postJson(server.base, '/api/auth/forgot-password', { email }, '');
    expect(forgot.status).toBe(200);
    expect((await forgot.json()).sent).toBe(true);

    const mail = latestMail(server, '重置你的登录密码');
    expect(mail, '重置邮件没有写进 outbox').toBeTruthy();
    const token = tokenFrom(mail.text, '/reset-password');
    expect(token).toBeTruthy();

    const newPassword = 'quartz-lantern-42';
    const reset = await postJson(server.base, '/api/auth/reset-password', { token, password: newPassword }, '');
    expect(reset.status).toBe(200);

    // 旧会话被吊销，旧密码不能再用，新密码可以登录。
    expect((await getJson(server.base, '/api/auth/me', user.cookie)).status).toBe(401);
    const oldLogin = await postJson(server.base, '/api/auth/login', { email, password: TEST_PASSWORD }, '');
    expect(oldLogin.status).toBe(401);

    const login = await postJson(server.base, '/api/auth/login', { email, password: newPassword }, '');
    expect(login.status).toBe(200);
    const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];

    const notices = await (await getJson(server.base, '/api/notifications?limit=20', cookie)).json();
    expect(notices.items.some((item) => item.type === 'PASSWORD_CHANGED')).toBe(true);

    // 改密确认邮件也真的发出去了。
    const confirm = latestMail(server, '你的登录密码已修改');
    expect(confirm).toBeTruthy();
  }, 40000);
});
