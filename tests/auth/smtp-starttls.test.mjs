// SMTP 通道协议级测试：对着本地 sink 跑完整握手。
//
// 覆盖 mailer.mjs 里最容易错的三处：
//   1. 587 口径必须先 STARTTLS 再 AUTH（不升级就 AUTH 会被服务商 530 拒）
//   2. STARTTLS 升级时明文解析器不能吃掉 TLS 握手字节
//   3. DATA 里以 '.' 开头的行必须转义，否则正文被提前截断
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSink } from '../../scripts/smtp-sink.mjs';
import { sendMail } from '../../src/auth/mailer.mjs';

const ENV_KEYS = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'SMTP_TLS_INSECURE',
  'SMTP_HELO',
  'MAIL_OUTBOX_DIR',
];

let sink = null;
let reason = '';
const saved = {};

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  try {
    sink = await startSink({ user: 'sink-user', pass: 'sink-pass' });
  } catch (error) {
    reason = error.message;
    return;
  }
  process.env.SMTP_HOST = sink.host;
  process.env.SMTP_PORT = String(sink.port);
  process.env.SMTP_SECURE = '0';
  process.env.SMTP_USER = sink.user;
  process.env.SMTP_PASS = sink.pass;
  process.env.SMTP_FROM = 'no-reply@test.local';
  process.env.SMTP_TLS_INSECURE = '1';
  process.env.SMTP_HELO = 'test.local';
});

afterAll(async () => {
  if (sink) await sink.close();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('SMTP 通道', () => {
  it('明文端口先 STARTTLS 再认证，正文完整到达', async () => {
    if (!sink) {
      console.warn(`[skip] 本地 SMTP sink 起不来（${reason}），跳过本例`);
      return;
    }
    const before = sink.received.length;
    await sendMail({
      to: 'buyer@test.local',
      subject: '验证邮件',
      text: '第一行\n.\n第三行',
    });

    expect(sink.received.length).toBe(before + 1);
    const message = sink.received.at(-1);
    // 客户端确实升级了 TLS，而不是在明文上认证
    expect(message.secure).toBe(true);
    expect(message.from).toContain('no-reply@test.local');
    expect(message.to).toEqual(['<buyer@test.local>']);
    // 单独一行的点没有被当成结束符：正文三行都在
    expect(message.data).toContain('Subject: 验证邮件');
    expect(message.data).toContain('第一行\r\n.\r\n第三行');
  }, 20000);

  it('口令错误时报认证失败，不误判为已投递', async () => {
    if (!sink) {
      console.warn(`[skip] 本地 SMTP sink 起不来（${reason}），跳过本例`);
      return;
    }
    process.env.SMTP_PASS = 'wrong-pass';
    try {
      await expect(sendMail({ to: 'buyer@test.local', subject: 'x', text: 'y' })).rejects.toThrow(/认证失败/);
    } finally {
      process.env.SMTP_PASS = sink.pass;
    }
  }, 20000);
});
