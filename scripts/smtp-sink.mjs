#!/usr/bin/env node
// scripts/smtp-sink.mjs —— 本地 SMTP 接收器（联调与测试用，不投递任何真实邮件）。
//
// 为什么需要它：src/auth/mailer.mjs 走的是手写 SMTP，最容易错的不是「发没发出去」，
// 而是 STARTTLS 升级那一刻的字节归属、AUTH LOGIN 的分步应答、DATA 里单独一行的点。
// 这些只能对着一个可控的服务端跑，真服务商出错时只回一句 530，看不出卡在哪一步。
//
// 行为：
//   - 明文 EHLO 时宣告 STARTTLS；未升级就 AUTH → 回 530（和真实服务商一致）
//   - STARTTLS 后在同一连接上换 TLS（自签证书，客户端需 SMTP_TLS_INSECURE=1）
//   - AUTH LOGIN 校验 user/pass，成功 235、失败 535
//   - DATA 收正文，存进 received 数组（也可 --out 落盘）
//
// 用法：
//   node scripts/smtp-sink.mjs --port 2525            # 前台起一个
//   node scripts/smtp-sink.mjs --self-test            # 起临时端口跑一遍完整握手后退出
//   import { startSink } from './scripts/smtp-sink.mjs'  # 测试里直接用

import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 自签证书：只在测试/内网联调用，客户端必须显式关掉证书校验。
export function ensureCert() {
  const dir = mkdtempSync(join(os.tmpdir(), 'smtp-sink-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const result = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost'],
    { encoding: 'utf8' }
  );
  if (result.error || result.status !== 0) {
    throw new Error(`生成自签证书失败（需要 openssl）：${(result.stderr || result.error?.message || '').trim()}`);
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

const B64_USER = 'VXNlcm5hbWU6'; // Username:
const B64_PASS = 'UGFzc3dvcmQ6'; // Password:

export function startSink({ port = 0, host = '127.0.0.1', user = 'sink-user', pass = 'sink-pass', outDir = null } = {}) {
  const { key, cert } = ensureCert();
  const context = tls.createSecureContext({ key, cert });
  const received = [];

  const server = net.createServer((raw) => {
    let socket = raw;
    let buffer = '';
    let secure = false;
    let stage = 'command'; // command | user | pass | data
    let authUser = '';
    let envelope = { from: null, to: [], data: '' };
    let dataLines = [];

    const send = (line) => socket.write(`${line}\r\n`);

    function attach(target) {
      // 不用 setEncoding：STARTTLS 升级时同一连接要按字节交给 TLS，设过编码会把
      // 握手字节当 utf8 文本吞掉，表现为客户端一直等到超时。
      target.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (;;) {
          const end = buffer.indexOf('\r\n');
          if (end < 0) break;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          handle(line);
        }
      });
      target.on('error', () => target.destroy());
    }

    function handle(line) {
      if (stage === 'data') {
        if (line === '.') {
          envelope.data = dataLines.join('\r\n');
          envelope.secure = secure;
          received.push(envelope);
          if (outDir) {
            mkdirSync(outDir, { recursive: true });
            writeFileSync(join(outDir, `sink-${Date.now()}-${received.length}.eml`), envelope.data, 'utf8');
          }
          envelope = { from: null, to: [], data: '' };
          dataLines = [];
          stage = 'command';
          send('250 2.0.0 Ok: queued');
        } else {
          // 客户端会把正文里以 '.' 开头的行转义成 '..'，收端按 SMTP 规则还原
          dataLines.push(line.startsWith('..') ? line.slice(1) : line);
        }
        return;
      }

      if (stage === 'user') {
        authUser = Buffer.from(line, 'base64').toString('utf8');
        stage = 'pass';
        send(`334 ${B64_PASS}`);
        return;
      }

      if (stage === 'pass') {
        const secret = Buffer.from(line, 'base64').toString('utf8');
        stage = 'command';
        if (authUser === user && secret === pass) send('235 2.7.0 Authentication successful');
        else send('535 5.7.8 Authentication credentials invalid');
        return;
      }

      const [verb, ...rest] = line.split(' ');
      const arg = rest.join(' ');
      switch ((verb || '').toUpperCase()) {
        case 'EHLO':
        case 'HELO':
          if (secure) {
            send('250-sink');
            send('250-AUTH LOGIN');
            send('250 8BITMIME');
          } else {
            send('250-sink');
            send('250-STARTTLS');
            send('250 8BITMIME');
          }
          return;
        case 'STARTTLS': {
          if (secure) {
            send('503 5.5.1 Already in TLS');
            return;
          }
          send('220 2.0.0 Ready to start TLS');
          raw.removeAllListeners('data');
          buffer = '';
          socket = new tls.TLSSocket(raw, { isServer: true, secureContext: context });
          secure = true;
          attach(socket);
          return;
        }
        case 'AUTH': {
          if (!secure) {
            send('530 5.7.0 Must issue a STARTTLS command first');
            return;
          }
          if ((arg || '').toUpperCase() !== 'LOGIN') {
            send('504 5.5.4 Unrecognized authentication type');
            return;
          }
          stage = 'user';
          send(`334 ${B64_USER}`);
          return;
        }
        case 'MAIL': {
          const match = /from:\s*(.*)$/i.exec(line);
          envelope.from = (match?.[1] || arg).trim();
          send('250 2.1.0 Ok');
          return;
        }
        case 'RCPT': {
          const match = /to:\s*(.*)$/i.exec(line);
          envelope.to.push((match?.[1] || arg).trim());
          send('250 2.1.5 Ok');
          return;
        }
        case 'DATA':
          stage = 'data';
          send('354 End data with <CR><LF>.<CR><LF>');
          return;
        case 'QUIT':
          send('221 2.0.0 Bye');
          socket.end();
          return;
        case 'RSET':
          envelope = { from: null, to: [], data: '' };
          dataLines = [];
          send('250 2.0.0 Ok');
          return;
        default:
          send('502 5.5.2 Command not implemented');
      }
    }

    attach(raw);
    send('220 sink ESMTP ready');
  });

  return new Promise((resolvePromise) => {
    server.listen(port, host, () => {
      resolvePromise({
        server,
        port: server.address().port,
        host,
        user,
        pass,
        received,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  const value = (name, fallback) => {
    const index = argv.indexOf(name);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const sink = await startSink({
    port: Number(value('--port', '0')),
    outDir: value('--out', null),
  });
  console.log(`[smtp-sink] 监听 ${sink.host}:${sink.port}  账号 ${sink.user} / ${sink.pass}`);
  console.log('[smtp-sink] 客户端需设 SMTP_TLS_INSECURE=1（自签证书），Ctrl+C 退出');
  const timer = setInterval(() => {
    if (sink.received.length) {
      const last = sink.received.at(-1);
      console.log(`[smtp-sink] 收到 ${sink.received.length} 封，最近一封 secure=${last.secure} ${last.from} → ${last.to.join(',')}`);
    }
  }, 2000);
  timer.unref();
}
