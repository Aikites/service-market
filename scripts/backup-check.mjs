#!/usr/bin/env node
// scripts/backup-check.mjs —— 备份归档完整性校验（v38）。
//
// 为什么需要：归档能生成不代表能恢复。2026-12-16 第四轮检查发现线上旧版 backup.mjs
// 连 payments.json 都没打包，但每天 cron 照样退出 0、日志照样写「已生成」。
// 本脚本回读归档并逐项核对：
//   1. 归档里必须有 manifest.json，且每个条目 sha256 / 大小与归档内实际内容一致；
//   2. manifest.uploads 里的每张图片都要在归档里且 sha256 一致；
//   3. 当前 data/ 里「实际存在」的数据文件必须全部出现在归档 manifest.files 里
//      （刚生成的归档若漏了任何一个现存数据文件，直接判失败）。
//
// 用法：
//   node scripts/backup-check.mjs                    # 检查 --dir（默认 backups/）里最新一份归档
//   node scripts/backup-check.mjs --archive <file>   # 检查指定归档
//   node scripts/backup-check.mjs --dir ~/backups --no-live-check
//   node scripts/backup-check.mjs --json             # 机器可读输出
//
// 退出码：0 通过 / 1 发现问题 / 2 用法或环境错误（找不到归档等）。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataSources } from './lib/backup-sources.mjs';

export const ARCHIVE_RE = /^data-\d{8}-\d{6}\.tar\.gz$/;

export function normalizeEntries(stdout) {
  return String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^\.\//, '').replace(/\/$/, ''))
    .filter(Boolean);
}

export function newestArchive(dir) {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((name) => ARCHIVE_RE.test(name)).sort();
  return names.length ? join(dir, names[names.length - 1]) : null;
}

function tar(args, options = {}) {
  return spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
}

function sha256(file) {
  const listed = tar(['-xzOf', file.relative, `./${file.name}`], { cwd: file.cwd, encoding: 'buffer' });
  if (listed.status !== 0) return null;
  return createHash('sha256').update(listed.stdout).digest('hex');
}

// 检查一份归档：返回 { ok, issues, manifest, files, uploads, archives }。
export function inspectArchive(archive, { liveSources = [], liveCheck = true } = {}) {
  const issues = [];
  const result = { ok: false, issues, manifest: null, archive, fileCount: 0, uploadCount: 0 };

  if (!archive || !existsSync(archive)) {
    issues.push({ code: 'archive-missing', message: `找不到归档：${archive || '(未指定)'}` });
    return result;
  }

  // Windows 下 GNU tar 会把带盘符的绝对路径当成远程主机名，统一用「目录做 cwd + 文件名」调用。
  const archiveName = basename(archive);
  const archiveCwd = dirname(archive);
  const list = tar(['-tzf', archiveName], { cwd: archiveCwd });
  if (list.status !== 0) {
    issues.push({ code: 'tar-unreadable', message: `归档无法读取：${String(list.stderr || '').trim() || `tar 退出 ${list.status}`}` });
    return result;
  }
  const entries = normalizeEntries(list.stdout);
  const entrySet = new Set(entries);
  if (!entrySet.has('manifest.json')) {
    issues.push({ code: 'manifest-missing', message: '归档缺少 manifest.json，无法核对完整性' });
    return result;
  }

  const raw = tar(['-xzOf', archiveName, './manifest.json'], { cwd: archiveCwd });
  let manifest;
  try {
    manifest = JSON.parse(raw.stdout);
  } catch {
    issues.push({ code: 'manifest-invalid', message: 'manifest.json 不是合法 JSON' });
    return result;
  }
  result.manifest = manifest;
  const nameFrom = (entry) => (typeof entry === 'string' ? entry : entry && entry.name);
  const listedFiles = Array.isArray(manifest.files) ? manifest.files.map(nameFrom).filter(Boolean) : [];
  const listedUploads = manifest.uploads && Array.isArray(manifest.uploads.files)
    ? manifest.uploads.files.map(nameFrom).filter(Boolean)
    : [];
  result.fileCount = listedFiles.length;
  result.uploadCount = listedUploads.length;

  // manifest 里登记的文件：必须在归档里，且内容 sha256 与登记一致。
  for (const entry of manifest.files || []) {
    const name = nameFrom(entry);
    if (!name || !entrySet.has(name)) {
      issues.push({ code: 'file-missing', message: `归档缺少 manifest 登记的数据文件：${name || '(非法条目)'}` });
      continue;
    }
    const actual = sha256({ name, relative: archiveName, cwd: archiveCwd });
    if (actual !== entry.sha256) {
      issues.push({ code: 'file-sha-mismatch', message: `${name} 的 sha256 与 manifest 不一致` });
    }
  }

  // 图片：manifest.uploads.files 里每张都要在归档且 sha256 一致。
  for (const entry of (manifest.uploads && manifest.uploads.files) || []) {
    const name = nameFrom(entry);
    if (!name || !entrySet.has(`uploads/${name}`)) {
      issues.push({ code: 'upload-missing', message: `归档缺少 manifest 登记的图片：${name || '(非法条目)'}` });
      continue;
    }
    const actual = sha256({ name: `uploads/${name}`, relative: archiveName, cwd: archiveCwd });
    if (actual !== entry.sha256) {
      issues.push({ code: 'upload-sha-mismatch', message: `uploads/${name} 的 sha256 与 manifest 不一致` });
    }
  }
  if (manifest.uploads && Number.isInteger(manifest.uploads.count) && manifest.uploads.count !== listedUploads.length) {
    issues.push({
      code: 'upload-count-mismatch',
      message: `manifest.uploads.count=${manifest.uploads.count} 与 files 条数 ${listedUploads.length} 不一致`,
    });
  }

  // 对照当前 data/：现存的数据文件一个都不能漏（这正是旧版漏 payments.json 时能抓住的信号）。
  if (liveCheck) {
    const archived = new Set(listedFiles);
    for (const [name, file] of liveSources) {
      if (existsSync(file) && !archived.has(name)) {
        issues.push({
          code: 'live-file-not-archived',
          message: `当前数据文件 data/${name} 存在，但归档里没有它（备份清单落后或归档过旧）`,
        });
      }
    }
  }

  result.ok = issues.length === 0;
  if (result.ok) result.archive = archive;
  return result;
}

function parseArgs(argv) {
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name, fallback = null) => {
    const index = argv.indexOf(name);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : fallback;
  };
  return { hasFlag, option };
}

function main() {
  const { hasFlag, option } = parseArgs(process.argv.slice(2));
  if (hasFlag('--help') || hasFlag('-h')) {
    console.log('用法: node scripts/backup-check.mjs [--dir <备份目录>] [--archive <归档>] [--no-live-check] [--json]');
    process.exit(0);
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = resolve(process.cwd(), option('--dir', join(root, 'backups')));
  const archiveOpt = option('--archive', null);
  const archive = archiveOpt ? resolve(process.cwd(), archiveOpt) : newestArchive(dir);
  if (!archive) {
    console.error(`[backup-check] 在 ${dir} 找不到 data-*.tar.gz 归档`);
    process.exit(2);
  }
  const liveCheck = !hasFlag('--no-live-check');
  const result = inspectArchive(archive, { liveSources: dataSources(), liveCheck });

  if (hasFlag('--json')) {
    console.log(JSON.stringify({ archive, ok: result.ok, issues: result.issues, fileCount: result.fileCount, uploadCount: result.uploadCount }, null, 2));
  } else if (result.ok) {
    console.log(
      `[backup-check] PASS ${basename(archive)}（${result.fileCount} 个数据文件，${result.uploadCount} 张图片，sha256 全部一致${liveCheck ? '，当前数据文件无遗漏' : ''}）`
    );
  } else {
    console.error(`[backup-check] FAIL ${basename(archive)}：${result.issues.length} 项问题`);
    for (const issue of result.issues) console.error(`  - [${issue.code}] ${issue.message}`);
  }
  process.exit(result.ok ? 0 : 1);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
