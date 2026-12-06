#!/usr/bin/env node
// scripts/mail-check.mjs —— 邮件通道自检（上线前跑一次，别等用户收不到验证邮件才发现）。
//
// 两种用法：
//   node scripts/mail-check.mjs --self-test
//     起一个本地 SMTP sink（自签证书），跑「EHLO → STARTTLS → AUTH LOGIN → DATA」全链路，
//     不需要真实邮箱，验证的是协议实现本身。
//   node scripts/mail-check.mjs --to you@example.com
//     用当前 SMTP_* 环境变量真发一封，验证服务商配置（口令、端口、证书、发件人权限）。
//   不带参数：只打印生效配置（口令打码），不发信。
//
// 环境变量：SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS / SMTP_FROM
//           SMTP_TLS_INSECURE（仅内网自签证书）/ MAIL_OUTBOX_DIR（未配 SMTP 时的落盘目录）
//
// 退出码：0 通过 / 1 失败 / 2 用法错误。

import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { startSink } from './smtp-sink.mjs';

const argv = process.argv.slice(2);
const value = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : fallback;
};

if (argv.includes('--help') || argv.includes('-h')) {
  console.log('用法: node scripts/mail-check.mjs [--self-test | --to <邮箱>]');
  process.exit(0);
}

const mask = (input) => {
  const text = String(input || '');
  if (!text) return '(未设置)';
  if (text.length <= 4) return '****';
  return `${text.slice(0, 2)}****${text.slice(-2)}`;
};

function describe() {
  const host = process.env.SMTP_HOST || '';
  const port = process.env.SMTP_PORT || (process.env.SMTP_SECURE === '1' ? '465' : '587');
  const secure = process.env.SMTP_SECURE === '1' || String(port) === '465';
  const outbox = process.env.MAIL_OUTBOX_DIR || 'data/outbox';
  return {
    host,
    port,
    mode: host ? (secure ? 'implicit TLS' : '明文 + STARTTLS') : 'outbox（未配 SMTP，只落盘不投递）',
    user: process.env.SMTP_USER || '(匿名)',
    pass: mask(process.env.SMTP_PASS),
    from: process.env.SMTP_FROM || 'no-reply@localhost',
    outbox: isAbsolute(outbox) ? outbox : resolve(process.cwd(), outbox),
    insecure: process.env.SMTP_TLS_INSECURE === '1',
  };
}

function printConfig() {
  const info = describe();
  console.log('[mail-check] 生效配置');
  console.log(`  SMTP_HOST      ${info.host || '(未设置)'}`);
  console.log(`  SMTP_PORT      ${info.port}`);
  console.log(`  通道           ${info.mode}`);
  console.log(`  SMTP_USER      ${info.user}`);
  console.log(`  SMTP_PASS      ${info.pass}`);
  console.log(`  SMTP_FROM      ${info.from}`);
  console.log(`  不校验证书     ${info.insecure ? '是（SMTP_TLS_INSECURE=1）' : '否'}`);
  console.log(`  outbox 目录    ${info.outbox}`);
  return info;
}

async function selfTest() {
  console.log('[mail-check] --self-test：起本地 sink 跑完整握手，不投递真实邮件');
  const sink = await startSink({ user: 'check-user', pass: 'check-pass' });
  const saved = { ...process.env };
  Object.assign(process.env, {
    SMTP_HOST: sink.host,
    SMTP_PORT: String(sink.port),
    SMTP_SECURE: '0',
    SMTP_USER: sink.user,
    SMTP_PASS: sink.pass,
    SMTP_FROM: 'no-reply@mail-check.local',
    SMTP_TLS_INSECURE: '1',
    SMTP_HELO: 'mail-check.local',
  });

  const { sendMail } = await import('../src/auth/mailer.mjs');
  let code = 0;
  try {
    printConfig();
    const started = Date.now();
    await sendMail({ to: 'self-test@local', subject: 'mail-check 自检', text: '如果你看到这封，说明 SMTP 链路正常。' });
    const elapsed = Date.now() - started;
    const message = sink.received.at(-1);
    const checks = [
      ['握手升级到 TLS', Boolean(message?.secure)],
      ['AUTH 通过', Boolean(message)],
      ['收件人正确', message?.to?.includes('<self-test@local>')],
      ['正文完整', Boolean(message?.data?.includes('SMTP 链路正常'))],
    ];
    for (const [name, ok] of checks) {
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
      if (!ok) code = 1;
    }
    console.log(`[mail-check] ${code === 0 ? '协议链路通过' : '协议链路失败'}（${elapsed} ms）`);
  } finally {
    await sink.close();
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
  return code;
}

async function sendReal(to) {
  const info = printConfig();
  const { sendMail } = await import('../src/auth/mailer.mjs');
  const started = Date.now();
  try {
    const result = await sendMail({
      to,
      subject: 'mail-check 投递测试',
      text: `这是一封上线前的通道验证邮件。\n时间：${new Date().toISOString()}\n发件人：${info.from}`,
    });
    const elapsed = Date.now() - started;
    if (result.delivered === 'outbox') {
      console.log(`[mail-check] 未配置 SMTP_HOST，邮件写入 outbox：${result.file}`);
      console.log('[mail-check] 这只是落盘，不代表能投递；要验真实通道请先配 SMTP_*');
      console.log(`  outbox 现有 ${existsSync(info.outbox) ? readdirSync(info.outbox).length : 0} 封`);
      return 0;
    }
    console.log(`[mail-check] 已通过 ${info.host}:${info.port} 投递（${elapsed} ms），请到 ${to} 收件箱确认`);
    return 0;
  } catch (error) {
    console.error(`[mail-check] 投递失败：${error.message}`);
    console.error('[mail-check] 排查顺序：端口口径（465 用 SMTP_SECURE=1）→ 口令/授权码 → 发件人域名被拒 → 证书');
    return 1;
  }
}

async function main() {
  if (argv.includes('--self-test')) return selfTest();
  const to = value('--to');
  if (to) return sendReal(to);
  printConfig();
  console.log('[mail-check] 未发信。加 --self-test 验协议，或 --to <邮箱> 验真实投递');
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`[mail-check] ${error.message}`);
    process.exitCode = 1;
  }
);
