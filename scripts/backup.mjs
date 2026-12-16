#!/usr/bin/env node
// scripts/backup.mjs —— 数据备份（data/*.json + data/uploads/ → backups/data-<时间戳>.tar.gz）。
//
// 只读源数据，不改任何 data 文件；归档里放 auth/forum/orders/messages/reviews/reports/risk/
// notifications/social/profiles/shares/payments/favorites 十三份业务 JSON，外加 uploads.json
// （上传配额账本）与 uploads/ 图片目录，再加一份 manifest.json（生成时间、文件大小、sha256），
// 方便确认备份是否完整。共 14 份 JSON + uploads/ + manifest.json。
//
// 图片在 JSON 里只存 /uploads/<name> 这个 URL，文件本体必须一起打包，
// 否则恢复后帖子附图会变成 404——这是第二批 B2-6 上线时补的口子。
//
// 用法：
//   node scripts/backup.mjs                  # 写到 backups/，保留最近 10 份
//   node scripts/backup.mjs --out D:\bk     # 指定输出目录
//   node scripts/backup.mjs --keep 30       # 调整保留份数（0 表示不清理）
//   node scripts/backup.mjs --dry-run       # 只打印将要打包的文件
//
// 恢复（先停服务，再执行）：
//   tar -xzf backups/data-20261204-235000.tar.gz -C data
//   归档内 uploads/ 是相对路径：UPLOAD_DIR 用默认 data/uploads 时可直接这样恢复；
//   自定义过 UPLOAD_DIR 的，先解到临时目录再把 uploads/ 挪过去。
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
import { profilesFilePath } from '../src/profile/store.mjs';
import { sharesFilePath } from '../src/share/store.mjs';
import { paymentsFilePath } from '../src/payments/store.mjs';
import { favoritesFilePath } from '../src/favorites/store.mjs';
import { indexFilePath as uploadsIndexFilePath } from '../src/uploads/quota.mjs';
import { NAME_RE, uploadDir } from '../src/uploads/service.mjs';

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
  // v37：收藏是用户自己的数据，漏备份会在恢复后凭空清零。
  ['favorites.json', favoritesFilePath()],
  // v26 / v27：转发记录与主页装扮也要一起备份，否则恢复后转发数清零、皮肤全丢。
  ['profiles.json', profilesFilePath()],
  ['shares.json', sharesFilePath()],
  // v32：保证金流水是钱账，丢了就查不清谁缴过、退没退。
  ['payments.json', paymentsFilePath()],
  // v37：上传配额账本（不属于 /api/health 的 13 份业务数据，丢了只影响每用户配额记账）。
  ['uploads.json', uploadsIndexFilePath()],
];

// 只收符合命名规则、确实是普通文件的图片：上传目录里可能有误放的其他文件。
// 返回 null 表示目录不存在（还没人上传过图）。
function listUploads() {
  const dir = uploadDir();
  if (!existsSync(dir)) return null;
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const files = [];
  for (const name of names.sort()) {
    if (!NAME_RE.test(name)) continue;
    const file = join(dir, name);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      files.push({ name, size: stat.size, path: file });
    } catch {
      // 备份期间被删或被占用：跳过这一张，不让整包失败
    }
  }
  return { dir, files };
}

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
  const uploads = listUploads();
  const uploadFiles = uploads ? uploads.files : [];
  const uploadBytes = uploadFiles.reduce((sum, item) => sum + item.size, 0);

  if (existing.length === 0 && uploadFiles.length === 0) {
    console.error('[backup] 没有可备份的数据文件（data/ 为空？）');
    process.exit(1);
  }

  for (const [name, file] of existing) {
    console.log(`  ${name.padEnd(14)} ${String(statSync(file).size).padStart(8)} B  ${file}`);
  }
  for (const [name, file] of SOURCES.filter(([, file]) => !existsSync(file))) {
    console.log(`  ${name.padEnd(14)}     缺失（跳过）  ${file}`);
  }
  if (!uploads) {
    console.log(`  ${'uploads/'.padEnd(14)}     缺失（跳过）  ${uploadDir()}`);
  } else if (uploadFiles.length === 0) {
    console.log(`  ${'uploads/'.padEnd(14)}     空目录（跳过）  ${uploads.dir}`);
  } else {
    console.log(
      `  ${'uploads/'.padEnd(14)} ${String(uploadBytes).padStart(8)} B  ${uploads.dir}（${uploadFiles.length} 张）`
    );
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
      uploads: {
        dir: uploads ? uploads.dir : null,
        count: 0,
        bytes: 0,
        files: [],
        skipped: [],
      },
    };
    for (const [name, file] of existing) {
      copyFileSync(file, join(staging, name));
      manifest.files.push({
        name,
        size: statSync(file).size,
        sha256: sha256(file),
      });
    }

    // 图片本体：manifest 里 JSON 的文件字段保持「只有 JSON」的口径，图片另开 uploads 段，
    // 免得调用方按 files.length 判断数据文件数的既有语义被打乱。
    const uploadStaging = join(staging, 'uploads');
    for (const item of uploadFiles) {
      try {
        mkdirSync(uploadStaging, { recursive: true });
        copyFileSync(item.path, join(uploadStaging, item.name));
        manifest.uploads.files.push({
          name: item.name,
          size: item.size,
          sha256: sha256(item.path),
        });
        manifest.uploads.count += 1;
        manifest.uploads.bytes += item.size;
      } catch (error) {
        manifest.uploads.skipped.push({ name: item.name, reason: error.code || 'copy_failed' });
        console.warn(`[backup] 跳过图片 ${item.name}：${error.code || error.message}`);
      }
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
    const flat = entries.map((entry) => entry.replace(/^\.\//, ''));
    for (const [name] of existing) {
      if (!flat.includes(name)) {
        console.error(`[backup] 归档缺少 ${name}，备份不可用`);
        process.exit(1);
      }
    }
    for (const item of manifest.uploads.files) {
      if (!flat.includes(`uploads/${item.name}`)) {
        console.error(`[backup] 归档缺少 uploads/${item.name}，备份不可用`);
        process.exit(1);
      }
    }
    if (!flat.includes('manifest.json')) {
      console.error('[backup] 归档缺少 manifest.json，备份不可用');
      process.exit(1);
    }

    console.log(
      `[backup] 已生成 ${archive}（${statSync(archive).size} B，${existing.length} 个数据文件，${manifest.uploads.count} 张图片）`
    );
    if (manifest.uploads.skipped.length) {
      console.log(`[backup] 有 ${manifest.uploads.skipped.length} 张图片未能打包，见 manifest.uploads.skipped`);
    }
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
