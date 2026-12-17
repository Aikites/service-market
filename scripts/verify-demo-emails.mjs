#!/usr/bin/env node
// scripts/verify-demo-emails.mjs —— 给文档里的演示账号补「邮箱已验证」标记（v40）。
//
// 用途：答辩/演示前统一补齐演示账号的邮箱验证状态，避免打开 EMAIL_VERIFY_REQUIRED=1 后
// 演示账号被门禁拦住；也方便 email-verify-report.mjs 统计覆盖率时区分演示号与历史测试号。
//
// 只处理固定的演示邮箱白名单（见 DEMO_EMAILS）：真实注册用户仍需走邮件验证流程，脚本不会顺手改。
//
// 用法：
//   node scripts/verify-demo-emails.mjs                    # 只预览会改哪些账号，不写文件
//   node scripts/verify-demo-emails.mjs --yes              # 备份 auth.json 后写入
//   node scripts/verify-demo-emails.mjs --yes --backup-dir ~/backups
//
// 只改 auth.json（emailVerified / emailVerifiedAt / updatedAt），并清理这些账号未用的验证 token；
// 不新建账号、不改密码与其它数据。退出码：0 成功 / 1 写入失败 / 2 用法错误。

import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authFilePath, mutateStore, readStore } from '../src/auth/store.mjs';

export const DEMO_EMAILS = [
  'admin@qq.com',
  'demo-admin@example.com',
  '1744590013@qq.com',
  'liming@qq.com',
  'wangfang@qq.com',
  'chenjie@qq.com',
  'zhaomin@qq.com',
  'demo@example.com',
  'runner@example.com',
];

const WHITELIST = new Set(DEMO_EMAILS.map((email) => email.toLowerCase()));

function parseArgs(argv) {
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name, fallback = '') => {
    const index = argv.indexOf(name);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : fallback;
  };
  return {
    yes: hasFlag('--yes'),
    help: hasFlag('--help') || hasFlag('-h'),
    backupDir: option('--backup-dir', resolve(process.cwd(), 'backups')),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/verify-demo-emails.mjs [--yes] [--backup-dir <dir>]');
    return;
  }
  const before = readStore();
  const targets = (before.users || []).filter(
    (user) =>
      user &&
      user.status === 'ACTIVE' &&
      user.emailVerified !== true &&
      WHITELIST.has(String(user.email || '').toLowerCase())
  );
  if (!targets.length) {
    console.log('[verify-demo-emails] 白名单里的演示账号都已标记邮箱已验证，无需处理。');
    return;
  }
  console.log(`[verify-demo-emails] 待标记 ${targets.length} 个演示账号：`);
  for (const user of targets) console.log(`  - ${user.id}  ${user.email}  ${user.name || ''}`);
  if (!args.yes) {
    console.log('未加 --yes：只预览，不写文件。确认后重跑并加 --yes（会先备份 auth.json）。');
    return;
  }

  const file = authFilePath();
  mkdirSync(args.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backup = join(args.backupDir, `auth.pre-demo-email-verify-${stamp}.json`);
  if (existsSync(file)) {
    copyFileSync(file, backup);
    try {
      chmodSync(backup, 0o600);
    } catch {
      /* Windows 可忽略 */
    }
    console.log(`[verify-demo-emails] 已备份 auth.json → ${backup}`);
  }

  const now = new Date().toISOString();
  let updated = 0;
  const changedIds = new Set();
  await mutateStore((data) => {
    for (const user of data.users || []) {
      if (
        user &&
        user.status === 'ACTIVE' &&
        user.emailVerified !== true &&
        WHITELIST.has(String(user.email || '').toLowerCase())
      ) {
        user.emailVerified = true;
        user.emailVerifiedAt = now;
        user.updatedAt = now;
        updated += 1;
        changedIds.add(user.id);
      }
    }
    data.emailTokens = (data.emailTokens || []).filter((token) => !changedIds.has(token.userId));
  });

  const after = readStore().users || [];
  const active = after.filter((user) => user.status === 'ACTIVE');
  const verified = active.filter((user) => user.emailVerified === true);
  const coverage = active.length ? Math.round((verified.length / active.length) * 1000) / 10 : 100;
  console.log(
    `[verify-demo-emails] 已标记 ${updated} 个演示账号；ACTIVE 账号 ${active.length} 个，已验证 ${verified.length}（覆盖率 ${coverage}%）。`
  );
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error('[verify-demo-emails] 失败：', error && error.message ? error.message : error);
    process.exitCode = 1;
  });
}
