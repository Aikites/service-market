// tests/auth/site-origin.test.mjs —— 邮件链接必须用 SITE_ORIGIN，不跟随 Host 头。
//
// v21 实测过：不配 SITE_ORIGIN 时，伪造 Host: evil.example.com 就能让找回密码邮件
// 指向攻击者域名，令牌还是有效的。这里锁住「配了 SITE_ORIGIN 就绝不跟随 Host」。
//
// 注意：没配 SITE_ORIGIN 时仍会按 Host 推断（直连部署的兼容行为），
// 线上必须按 docs/runbook.md §2.3 配成实际访问地址。

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from '../site/helpers.mjs';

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

describe('邮件链接来源', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('SITE_ORIGIN 优先于请求 Host，伪造 Host 不会进链接', async () => {
    const origin = 'https://market.example';
    server = await startServer({ SITE_ORIGIN: origin });

    const response = await fetch(`${server.base}/api/auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        // 模拟攻击者伪造 Host；配了 SITE_ORIGIN 时服务端不该看这个头。
        host: 'evil.example.com',
      },
      body: JSON.stringify({
        name: '站点来源测试',
        acceptTerms: true,
        ageConfirmed: true,
        email: 'origin-check@example.com',
        password: 'correct-horse-9',
      }),
    });
    expect(response.status).toBe(201);

    const mail = latestMail(server, '验证你的邮箱');
    expect(mail, '验证邮件没有落盘');
    expect(mail.text).toContain(`${origin}/verify-email?token=`);
    expect(mail.text).not.toContain('evil.example.com');
  }, 40000);
});
