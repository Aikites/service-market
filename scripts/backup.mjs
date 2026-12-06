#!/usr/bin/env node
// scripts/backup.mjs —— 数据备份（data/*.json → backups/data-<时间戳>.tar.gz）。
//
// 只读源数据，不改任何 data 文件；归档里放 auth/forum/orders/messages/reviews/reports/risk 七份 JSON，
// 外加一份 manifest.json（生成时间、文件大小、sha256），方便确认备份是否完整。
//
// 用法：
//   node scripts/backup.mjs                  # 写到 backups/，保留最近 10 份
//   node scripts/backup.mjs --out D:\bk     # 指定输出目录
//   node scripts/backup.mjs --keep 30       # 调整保留份数（0 表示不清理）
//   node scripts/backup.mjs --dry-run       # 只打印将要打包的文件
//
// 恢复（先停服务，再执行）：
//   tar -xzf backups/data-20261204-235000.tar.gz -C data
//
// 退出码：0 成功 / 1 无数据或打包失败 / 2 用法错误。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authFilePath } from '../src/auth/store.mjs';
import { forumFilePath } from '../src/forum/store.mjs';
import { messagesFilePath } from '../src/messages/store.mjs';
import { ordersFilePath } from '../src/orders/store.mjs';
import { reportsFilePath } from '../src/reports/store.mjs';
import { reviewsFilePath } from '../src/reviews/store.mjs';
import { riskFilePath } from '../src/risk/store.mjs';
import { socialFilePath } from '../src/social/store.mjs';
import { notificationsFilePath } from '../src/notify/store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const option = (name, fallback = null) => {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
};

if (hasFlag('--help') || hasFlag('-h')) {
  console.log('用法: node scripts/backup.mjs [--out <dir>] [--keep <n>] [--dry-run]');
  process.exit(0);
}

const KEEP = (() => {
  const raw = option('--keep', '10');
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`[backup] --keep 需要 0 或正整数，收到：${raw}`);
    process.exit(2);
  }
  return value;
})();

const outDir = resolve(process.cwd(), option('--out', join(ROOT, 'backups')));
const dryRun = hasFlag('--dry-run');

const SOURCES = [
  ['auth.json', authFilePath()],
  ['forum.json', forumFilePath()],
  ['orders.json', ordersFilePath()],
  ['messages.json', messagesFilePath()],
  ['reviews.json', reviewsFilePath()],
  ['reports.json', reportsFilePath()],
  ['risk.json', riskFilePath()],
  ['notifications.json', notificationsFilePath()],
  ['social.json', socialFilePath()],
];

function stamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function run() {
  const existing = SOURCES.filter(([, file]) => existsSync(file));
  if (existing.length === 0) {
    console.error('[backup] 没有可备份的数据文件（data/ 为空？）');
    process.exit(1);
  }

  for (const [name, file] of existing) {
    console.log(`  ${name.padEnd(14)} ${String(statSync(file).size).padStart(8)} B  ${file}`);
  }
  for (const [name, file] of SOURCES.filter(([, file]) => !existsSync(file))) {
    console.log(`  ${name.padEnd(14)}     缺失（跳过）  ${file}`);
  }

  if (dryRun) {
    console.log('[backup] --dry-run：未写入任何文件。');
    return;
  }

  const now = new Date();
  const archive = join(outDir, `data-${stamp(now)}.tar.gz`);
  if (existsSync(archive)) {
    console.error(`[backup] 目标已存在，避免覆盖：${archive}`);
    process.exit(1);
  }

  const staging = mkdtempSync(join(tmpdir(), 'sm-backup-'));
  try {
    const manifest = {
      createdAt: now.toISOString(),
      archive: basename(archive),
      files: [],
    };
    for (const [name, file] of existing) {
      copyFileSync(file, join(staging, name));
      manifest.files.push({
        name,
        size: statSync(file).size,
        sha256: sha256(file),
      });
    }
    writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    mkdirSync(dirname(archive), { recursive: true });
    // 归档名用相对名 + cwd：Windows 路径带盘符冒号，GNU tar 会误判成远程主机，
    // 用绝对路径会报 "Cannot connect to C: resolve failed"。
    const packed = spawnSync('tar', ['-czf', basename(archive), '-C', staging, '.'], {
      cwd: outDir,
      encoding: 'utf8',
    });
    if (packed.error) {
      console.error('[backup] 调用 tar 失败（系统可能没有 tar）：', packed.error.message);
      process.exit(1);
    }
    if (packed.status !== 0) {
      console.error('[backup] tar 打包失败：', (packed.stderr || '').trim());
      process.exit(1);
    }

    // 回读校验：条目数 = 数据文件数 + manifest + 目录项，避免产出坏包。
    const listed = spawnSync('tar', ['-tzf', basename(archive)], { cwd: outDir, encoding: 'utf8' });
    if (listed.status !== 0) {
      console.error('[backup] 归档回读失败：', (listed.stderr || '').trim());
      process.exit(1);
    }
    const entries = listed.stdout.split('\n').filter(Boolean);
    for (const [name] of existing) {
      if (!entries.some((entry) => entry.replace(/^\.\//, '') === name)) {
        console.error(`[backup] 归档缺少 ${name}，备份不可用`);
        process.exit(1);
      }
    }
    if (!entries.some((entry) => entry.replace(/^\.\//, '') === 'manifest.json')) {
      console.error('[backup] 归档缺少 manifest.json，备份不可用');
      process.exit(1);
    }

    console.log(`[backup] 已生成 ${archive}（${statSync(archive).size} B，${existing.length} 个数据文件）`);
    console.log(`[backup] 恢复：先停服务，再执行 tar -xzf ${basename(archive)} -C data`);

    if (KEEP > 0) {
      const archives = readdirSync(outDir)
        .filter((name) => /^data-\d{8}-\d{6}\.tar\.gz$/.test(name))
        .sort()
        .reverse();
      for (const stale of archives.slice(KEEP)) {
        rmSync(join(outDir, stale), { force: true });
        console.log(`[backup] 清理旧备份 ${stale}`);
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

run();
