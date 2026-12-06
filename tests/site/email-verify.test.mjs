// tests/site/email-verify.test.mjs —— 邮箱验证（第二批 B2-7）。
//
// 覆盖：
//   1. 注册后 outbox 出现验证邮件，token 可完成验证，/api/auth/me 返回 emailVerified=true；
//   2. 同一 token 第二次使用 400；伪造 token 400；
//   3. 重新发送会作废旧 token，新 token 可用；已验证用户重发 409。

import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

function outboxFiles(server) {
  try {
    return readdirSync(server.outboxDir).sort();
  } catch {
    return [];
  }
}

function latestMail(server, keyword) {
  const files = outboxFiles(server);
  for (let index = files.length - 1; index >= 0; index -= 1) {
    const text = readFileSync(`${server.outboxDir}/${files[index]}`, 'utf8');
    if (text.includes(keyword)) return text;
  }
  return null;
}

function tokenOf(mail, path) {
  const match = new RegExp(`${path}\\?token=([A-Za-z0-9_-]+)`).exec(mail || '');
  return match ? match[1] : '';
}

describe('邮箱验证', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('验证成功、令牌一次性、重发作废旧链接', async () => {
    server = await startServer();
    server.outboxDir = `${server.dir}/outbox`;

    const alice = await registerUser(server.base, { name: '验证用户甲' });
    expect(alice.response.status).toBe(201);
    expect(alice.payload.verificationSent).toBe(true);

    const firstMail = latestMail(server, '验证你的邮箱');
    expect(firstMail).toBeTruthy();
    expect(firstMail).toContain('24 小时内有效');
    const token = tokenOf(firstMail, '/verify-email');
    expect(token).toBeTruthy();

    const verified = await postJson(server.base, '/api/auth/verify-email', { token }, alice.cookie);
    const verifiedBody = await verified.json();
    expect(verified.status, JSON.stringify(verifiedBody)).toBe(200);
    expect(verifiedBody.user.emailVerified).toBe(true);

    const me = await (await getJson(server.base, '/api/auth/me', alice.cookie)).json();
    expect(me.user.emailVerified).toBe(true);

    const reuse = await postJson(server.base, '/api/auth/verify-email', { token }, alice.cookie);
    expect(reuse.status).toBe(400);

    const forged = await postJson(server.base, '/api/auth/verify-email', { token: 'forged-token-value' });
    expect(forged.status).toBe(400);

    // 已验用户重发 → 409
    const resendVerified = await postJson(server.base, '/api/auth/resend-verification', {}, alice.cookie);
    expect(resendVerified.status).toBe(409);

    // 新用户：重发会作废旧 token
    const bob = await registerUser(server.base, { name: '验证用户乙' });
    const oldToken = tokenOf(latestMail(server, bob.email), '/verify-email');
    expect(oldToken).toBeTruthy();

    const resend = await postJson(server.base, '/api/auth/resend-verification', {}, bob.cookie);
    expect(resend.status).toBe(200);

    const newToken = tokenOf(latestMail(server, bob.email), '/verify-email');
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);

    const oldNow = await postJson(server.base, '/api/auth/verify-email', { token: oldToken });
    expect(oldNow.status).toBe(400);

    const newNow = await postJson(server.base, '/api/auth/verify-email', { token: newToken });
    expect(newNow.status).toBe(200);
  }, 40000);
});
