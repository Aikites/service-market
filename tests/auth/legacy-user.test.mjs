// tests/auth/legacy-user.test.mjs —— 没有 status 字段的历史账号也要能收信。
//
// 线上 5 个账号都建在 status 字段出现之前。forgot-password 只认 status === 'ACTIVE'，
// 结果接口返回 200、邮件永远不来：用户以为发了，实际被静默跳过。
// 这里锁住「缺 status 按 ACTIVE 处理」。

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../site/helpers.mjs';

describe('历史账号兼容', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('缺 status 的老账号仍能收到找回密码邮件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sm-legacy-'));
    const authFile = join(dir, 'auth.json');
    // 早期数据形态：没有 status，也没有 emailVerified。
    writeFileSync(
      authFile,
      JSON.stringify({
        version: 1,
        users: [
          {
            id: 'usr_legacy01',
            email: 'legacy@example.com',
            name: '历史账号',
            passwordHash: 'scrypt$16384$8$1$c2FsdHNhbHQ$aGFzaGhhc2g',
            role: 'USER',
            createdAt: '2025-01-01T00:00:00.000Z',
          },
        ],
        sessions: [],
        emailTokens: [],
      }),
      'utf8'
    );

    const outbox = join(dir, 'outbox');
    server = await startServer({ AUTH_DATA_FILE: authFile, MAIL_OUTBOX_DIR: outbox });

    const response = await fetch(`${server.base}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ email: 'legacy@example.com' }),
    });
    expect(response.status).toBe(200);

    expect(existsSync(outbox), 'outbox 目录没有生成').toBe(true);
    const mails = readdirSync(outbox).filter((name) => name.endsWith('.eml'));
    expect(mails.length, '老账号没有收到重置邮件').toBe(1);
    const text = readFileSync(join(outbox, mails[0]), 'utf8');
    expect(text).toContain('设置新密码');
    expect(text).toContain('/reset-password?token=');
  }, 40000);
});
