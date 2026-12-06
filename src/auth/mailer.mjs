// src/auth/mailer.mjs —— 邮件发送（第二批 B2-7）。
//
// 两种通道：
//   1. 未配置 SMTP_HOST → 写入 outbox 目录（MAIL_OUTBOX_DIR，默认 data/outbox）+ 控制台一行日志；
//      开发、测试、演示都用这个，接口照常返回成功。
//   2. 配置 SMTP_HOST → 用 node:net / node:tls 走最小 SMTP，不引 nodemailer（仓库零运行时依赖）。
//
// 端口口径（与主流服务商一致，别再靠 465/587 猜）：
//   - SMTP_SECURE=1 或端口 465 → 一开始就 TLS（implicit TLS）
//   - 其他端口 → 明文建连，若 EHLO 宣告 STARTTLS 就升级（587 必须走这条，否则服务商直接拒收）
//   - SMTP_TLS_INSECURE=1 → 不校验证书，仅用于内网自签证书；公网禁用，启动时会打一行警告
//
// 协议链路自检：node scripts/mail-check.mjs --self-test（本地起 SMTP sink，跑完整握手）
// 真实投递自检：node scripts/mail-check.mjs --to 你的邮箱

import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { connect as netConnect, isIP as isIp } from 'node:net';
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

// 一条连接 + 响应解析。SMTP 是严格的一问一答，这里只排一个等待者就够；
// 多行响应（250-XXX 若干行 + 250 END）按「三位码 + 空格」结尾判定。
class SmtpChannel {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.pending = null;
    this.failure = null;
    this.onData = (chunk) => {
      this.buffer += chunk;
      this.settle();
    };
    this.onError = (error) => {
      this.failure = this.failure || error;
      this.settle();
    };
    this.onClose = () => {
      this.failure = this.failure || new Error('SMTP 连接提前关闭');
      this.settle();
    };
    socket.setEncoding('utf8');
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
  }

  settle() {
    const waiter = this.pending;
    if (!waiter) return;
    const response = this.take();
    if (response) {
      this.pending = null;
      waiter.resolve(response);
    } else if (this.failure) {
      this.pending = null;
      waiter.reject(this.failure);
    }
  }

  take() {
    let cursor = 0;
    const lines = [];
    for (;;) {
      const end = this.buffer.indexOf('\r\n', cursor);
      if (end < 0) return null;
      const line = this.buffer.slice(cursor, end);
      lines.push(line);
      if (/^\d{3} /.test(line)) {
        this.buffer = this.buffer.slice(end + 2);
        return { code: Number(line.slice(0, 3)), lines };
      }
      cursor = end + 2;
    }
  }

  response() {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending = { resolve: resolvePromise, reject: rejectPromise };
      this.settle();
    });
  }

  write(line) {
    this.socket.write(`${line}\r\n`);
  }
}

async function expectCode(channel, code) {
  const response = await channel.response();
  if (response.code !== code) {
    throw new Error(`SMTP 期望 ${code}，收到 ${response.code}`);
  }
  return response;
}

function tlsOptions(host, extra = {}) {
  const insecure = String(process.env.SMTP_TLS_INSECURE || '') === '1';
  if (insecure && !tlsOptions.warned) {
    tlsOptions.warned = true;
    console.warn('[mail] SMTP_TLS_INSECURE=1：不校验服务端证书，仅限内网自签证书，公网请关掉');
  }
  // servername 只对域名有意义：对 IP 设置会触发 RFC 6066 告警且被忽略。
  const servername = isIp(host) ? {} : { servername: host };
  return { host, rejectUnauthorized: !insecure, ...servername, ...extra };
}

// 最小 SMTP：EHLO →（STARTTLS）→ AUTH LOGIN → MAIL FROM → RCPT TO → DATA → QUIT。
// 返回 Promise；超时、协议不符、服务端 4xx/5xx 都 reject。
function sendSmtp({ host, port, secure, user, pass, from, to, subject, text }) {
  const helo = process.env.SMTP_HELO || 'localhost';
  let socket = secure ? tlsConnect(tlsOptions(host, { port })) : netConnect({ host, port });
  let channel = new SmtpChannel(socket);
  let done = false;

  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => fail(new Error('SMTP 超时')), SMTP_TIMEOUT_MS);

    function fail(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      channel.detach();
      socket.destroy();
      rejectPromise(error);
    }

    async function body() {
      await expectCode(channel, 220);

      channel.write(`EHLO ${helo}`);
      let ehlo = await expectCode(channel, 250);

      // 明文连接下，服务商基本都要求先 STARTTLS 再认证，否则 530 直接拒。
      const advertised = ehlo.lines.join('\n');
      if (!secure && /^250[- ]STARTTLS\b/im.test(advertised)) {
        channel.write('STARTTLS');
        await expectCode(channel, 220);
        // 换到 TLS 之前必须摘掉旧 channel 的监听，否则明文解析器会吃掉握手字节。
        channel.detach();
        socket = tlsConnect(tlsOptions(host, { socket }));
        channel = new SmtpChannel(socket);
        await new Promise((resolveSecure, rejectSecure) => {
          socket.once('secureConnect', resolveSecure);
          socket.once('error', rejectSecure);
        });
        channel.write(`EHLO ${helo}`);
        ehlo = await expectCode(channel, 250);
      }

      if (user) {
        channel.write('AUTH LOGIN');
        await expectCode(channel, 334);
        channel.write(Buffer.from(user, 'utf8').toString('base64'));
        await expectCode(channel, 334);
        channel.write(Buffer.from(pass, 'utf8').toString('base64'));
        // 认证成功：235（RFC 4954），个别服务商返 334；其余一律当失败，别把 535 当成功。
        const authResult = await channel.response();
        if (authResult.code !== 235 && authResult.code !== 334) {
          throw new Error(`SMTP 认证失败：${authResult.code} ${authResult.lines.at(-1) || ''}`.trim());
        }
      }

      channel.write(`MAIL FROM:<${cleanHeader(from)}>`);
      await expectCode(channel, 250);
      channel.write(`RCPT TO:<${cleanHeader(to)}>`);
      await expectCode(channel, 250);
      channel.write('DATA');
      await expectCode(channel, 354);

      const payload = [
        `From: ${cleanHeader(from)}`,
        `To: ${cleanHeader(to)}`,
        `Subject: ${cleanHeader(subject)}`,
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${Date.now()}.${randomBytes(4).toString('hex')}@${helo}>`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        text.replace(/\r?\n/g, '\r\n'),
      ].join('\r\n');
      // 正文里单独一行的点必须转义成两个点，否则会被当成结束符提前截断。
      channel.socket.write(`${payload.replace(/^\./gm, '..')}\r\n.\r\n`);
      await expectCode(channel, 250);

      channel.write('QUIT');
      await channel.response().catch(() => ({ code: 0 }));
    }

    body().then(
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.end();
        resolvePromise();
      },
      (error) => fail(error)
    );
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

export const __test__ = { sendSmtp };
