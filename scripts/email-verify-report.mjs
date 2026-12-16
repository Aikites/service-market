#!/usr/bin/env node
// scripts/email-verify-report.mjs —— 邮箱验证覆盖情况报告（只读，v38）。
//
// 用途：打开 EMAIL_VERIFY_REQUIRED=1 之前，先看清还有哪些 ACTIVE 账号没验证邮箱，
// 发一封提醒或让他们在个人中心重新发送验证邮件，避免上线门禁后突然不能发单/接单。
//
// 用法：
//   node scripts/email-verify-report.mjs            # 打印汇总与未验证名单（脱敏：只显示首尾字符）
//   node scripts/email-verify-report.mjs --json     # 机器可读
//   node scripts/email-verify-report.mjs --full     # 显示完整邮箱（仅限管理员本机排查用）
//
// 只读，不改任何数据；退出码 0。

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readStore } from '../src/auth/store.mjs';

export function maskEmail(email) {
  const value = String(email || '');
  const at = value.indexOf('@');
  if (at <= 1) return value.replace(/^(.)./, '$1***');
  return `${value[0]}***${value.slice(at - 1)}`;
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const full = argv.includes('--full');
  const users = readStore().users || [];
  const active = users.filter((user) => user.status === 'ACTIVE');
  const verified = active.filter((user) => user.emailVerified === true);
  const unverified = active
    .filter((user) => user.emailVerified !== true)
    .map((user) => ({
      id: user.id,
      email: full ? user.email : maskEmail(user.email),
      name: user.name,
      role: user.role,
      createdAt: user.createdAt || null,
    }));
  const summary = {
    total: users.length,
    active: active.length,
    verified: verified.length,
    unverified: unverified.length,
    coveragePct: active.length ? Math.round((verified.length / active.length) * 1000) / 10 : 100,
  };
  if (json) {
    console.log(JSON.stringify({ summary, unverified }, null, 2));
    return;
  }
  console.log(`[email-verify] ACTIVE 账号 ${summary.active} 个：已验证 ${summary.verified}，未验证 ${summary.unverified}（覆盖率 ${summary.coveragePct}%）`);
  if (unverified.length) {
    console.log('未验证邮箱的 ACTIVE 账号：');
    for (const user of unverified) {
      console.log(`  - ${user.id}  ${user.email}  ${user.name}${user.role === 'ADMIN' ? '（管理员，不受门禁限制）' : ''}`);
    }
  }
  console.log('提示：门禁开关 EMAIL_VERIFY_REQUIRED=1 默认关闭；确认名单可接受后再打开（docs/runbook.md §2.6）。');
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
