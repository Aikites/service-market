// src/auth/mailer.mjs —— 邮件发送（第二批 B2-7）。
//
// 两种通道：
//   1. 未配置 SMTP_HOST → 写入 outbox 目录（MAIL_OUTBOX_DIR，默认 data/outbox）+ 控制台一行日志；
//      开发、测试、演示都用这个，接口照常返回成功。
//   2. 配置 SMTP_HOST → 用 node:net / node:tls 走最小 SMTP（EHLO → AUTH LOGIN → MAIL FROM → RCPT → DATA）。
//      不引 nodemailer：仓库零运行时依赖是现有约束。
//
// 注意：SMTP 分支只做了协议最小实现，尚未对着真实邮件服务器联调；
// 上线前请先用测试邮箱验证，失败时上层会返回「邮件服务暂不可用」。

import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const SMTP_TIMEOUT_MS = 10000;

function outboxDir() {
  const custom = process.env.MAIL_OUTBOX_DIR;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return resolve(process.cwd(), 'data/outbox');
}

function cleanHeader(value) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function writeOutbox({ to, subject, text }) {
  const dir = outboxDir();
  mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-${randomBytes(4).toString('hex')}.eml`;
  const content = [
    `To: ${cleanHeader(to)}`,
    `From: ${cleanHeader(process.env.SMTP_FROM || 'no-reply@localhost')}`,
    `Subject: ${cleanHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
    '',
  ].join('\r\n');
  writeFileSync(join(dir, name), content, { encoding: 'utf8', mode: 0o600 });
  return join(dir, name);
}

// 最小 SMTP：返回 Promise，超时/协议不符都会 reject。
function sendSmtp({ host, port, secure, user, pass, from, to, subject, text }) {
  return new Promise((resolve, reject) => {
    const socket = secure ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port });
    let buffer = '';
    let step = 0;
    let done = false;

    const timer = setTimeout(() => fail(new Error('SMTP 超时')), SMTP_TIMEOUT_MS);

    function fail(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    }

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.end();
      resolve();
    }

    function rawWrite(line) {
      socket.write(`${line}\r\n`);
    }

    const steps = [
      { expect: 220, next: () => rawWrite(`EHLO ${process.env.SMTP_HELO || 'localhost'}`) },
      ...(user
        ? [
            { expect: 250, next: () => rawWrite('AUTH LOGIN') },
            { expect: 334, next: () => rawWrite(Buffer.from(user, 'utf8').toString('base64')) },
            { expect: 334, next: () => rawWrite(Buffer.from(pass, 'utf8').toString('base64')) },
          ]
        : []),
      { expect: 250, next: () => rawWrite(`MAIL FROM:<${cleanHeader(from)}>`) },
      { expect: 250, next: () => rawWrite(`RCPT TO:<${cleanHeader(to)}>`) },
      { expect: 354, next: () => rawWrite('DATA') },
      {
        expect: 250,
        next: () => {
          const body = [
            `From: ${cleanHeader(from)}`,
            `To: ${cleanHeader(to)}`,
            `Subject: ${cleanHeader(subject)}`,
            `Date: ${new Date().toUTCString()}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            text.replace(/\r?\n/g, '\r\n'),
            '.',
            '',
          ].join('\r\n');
          socket.write(body);
        },
      },
    ];

    // 取出一条完整响应（多行响应以「三位码 + 空格」结尾）。
    function takeResponse() {
      const end = buffer.lastIndexOf('\r\n');
      if (end < 0) return null;
      const lines = buffer.slice(0, end).split('\r\n');
      const last = lines[lines.length - 1] || '';
      const match = /^(\d{3}) /.exec(last);
      if (!match) return null;
      buffer = buffer.slice(end + 2);
      return { code: Number(match[1]) };
    }

    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const response = takeResponse();
        if (!response) return;
        if (response.code >= 400) {
          fail(new Error(`SMTP 返回 ${response.code}`));
          return;
        }
        const current = steps[step];
        if (!current) {
          if (response.code === 221) finish();
          return;
        }
        if (response.code !== current.expect) {
          fail(new Error(`SMTP 期望 ${current.expect}，收到 ${response.code}`));
          return;
        }
        step += 1;
        current.next();
        if (step >= steps.length) rawWrite('QUIT');
      }
    });
    socket.on('error', (error) => fail(error));
    socket.on('close', () => {
      if (!done) fail(new Error('SMTP 连接提前关闭'));
    });
  });
}

export async function sendMail({ to, subject, text } = {}) {
  const host = String(process.env.SMTP_HOST || '').trim();
  if (!host) {
    const file = writeOutbox({ to, subject, text });
    console.log(`[mail] 未配置 SMTP，已写入 outbox：${file}`);
    return { delivered: 'outbox', file };
  }

  const port = Number(process.env.SMTP_PORT) || (String(process.env.SMTP_SECURE) === '1' ? 465 : 587);
  await sendSmtp({
    host,
    port,
    secure: String(process.env.SMTP_SECURE) === '1' || port === 465,
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'no-reply@localhost',
    to,
    subject,
    text,
  });
  return { delivered: 'smtp' };
}
