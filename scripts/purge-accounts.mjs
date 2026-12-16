#!/usr/bin/env node
// scripts/purge-accounts.mjs —— 批量清理注销冷静期已届满的账号（与后台「完成注销清理」同一套逻辑）。
//
// 规则见 src/auth/purge.mjs：
//   - 只处理 deletionScheduledAt <= now 且尚未清理的普通账号；
//   - 邮箱、称呼、密码、实名、主页装扮、关注、收藏被清除或匿名化，订单 / 帖子 / 评价匿名保留；
//   - 在途订单按封禁清理口径收尾，会话全部失效。
//
// 用法：
//   node scripts/purge-accounts.mjs          # 只预览到期的注销申请，不写文件
//   node scripts/purge-accounts.mjs --yes    # 先调用 scripts/backup.mjs 备份，再逐个清理

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readStore } from '../src/auth/store.mjs';
import { isPurgeDue, purgeAccount } from '../src/auth/purge.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APPLY = process.argv.includes('--yes');

async function main() {
  const auth = readStore();
  const due = auth.users.filter((user) => isPurgeDue(user));
  if (due.length === 0) {
    console.log('没有到期的注销申请。');
    return;
  }

  console.log(`到期的注销申请 ${due.length} 个：`);
  for (const user of due) {
    console.log(`  - ${user.id}  ${user.email}  ${user.name || ''}  冷静期至 ${user.deletionScheduledAt.slice(0, 10)}`);
  }
  if (!APPLY) {
    console.log('\n当前为预览模式，未修改任何数据；确认后加 --yes 执行（会先自动备份到 backups/）。');
    return;
  }

  const backup = spawnSync(process.execPath, ['scripts/backup.mjs'], { cwd: ROOT, stdio: 'inherit' });
  if (backup.status !== 0) {
    console.error('备份失败，已中止清理。');
    process.exitCode = 1;
    return;
  }

  for (const user of due) {
    try {
      const result = await purgeAccount({ userId: user.id });
      console.log(`已清理 ${user.id} → ${result.email}`);
    } catch (error) {
      console.error(`清理 ${user.id} 失败：${error && error.message ? error.message : error}`);
      process.exitCode = 1;
    }
  }
}

await main();
