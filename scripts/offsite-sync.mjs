#!/usr/bin/env node
// scripts/offsite-sync.mjs —— 异地/NAS 备份同步（v41）。
//
// 把主备份目录里最新一份 data-*.tar.gz 推到另一个故障域，支持三种目标：
//   --to /mnt/nas/backup            本地/挂载的 NAS 目录/SMB 共享（复制后逐字节 sha256 校验 + 清理旧副本）
//   --to rclone:nas:backup          rclone 远端（copyto 后 size 校验；保留策略交给远端 bucket/版本控制）
//   --to rsync:user@host:/path      rsync over SSH（-a --partial --checksum；保留策略交给远端）
// 也可用环境变量 OPS_OFFSITE_TARGET 提供目标；--to 优先。
//
// 用法：
//   node scripts/offsite-sync.mjs --from backups --to /mnt/nas/backup --keep 14
//   node scripts/offsite-sync.mjs --from backups --archive backups/data-20261218-014553.tar.gz --to rclone:nas:backup
//   node scripts/offsite-sync.mjs --from backups --to /mnt/nas/backup --dry-run
//
// 退出码：0 成功 / 1 同步或校验失败 / 2 用法或源归档缺失。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const ARCHIVE_RE = /^data-\d{8}-\d{6}\.tar\.gz$/;

export function newestArchiveIn(dir) {
  if (!dir || !existsSync(dir)) return null;
  const names = readdirSync(dir).filter((name) => ARCHIVE_RE.test(name)).sort();
  return names.length ? join(dir, names[names.length - 1]) : null;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function option(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

export function parseTarget(raw) {
  const text = String(raw || '').trim();
  if (!text) return { kind: 'none', target: '' };
  if (text.startsWith('rclone:')) {
    const target = text.slice('rclone:'.length).trim();
    if (!target || !target.includes(':')) throw new Error('rclone 目标格式应为 rclone:<remote>:<path>');
    return { kind: 'rclone', target };
  }
  if (text.startsWith('rsync:')) {
    const target = text.slice('rsync:'.length).trim();
    if (!target || !target.includes(':')) throw new Error('rsync 目标格式应为 rsync:<user@host>:<path>');
    return { kind: 'rsync', target };
  }
  return { kind: 'local', target: resolve(process.cwd(), text) };
}

function copyLocal(archive, destDir, keep) {
  mkdirSync(destDir, { recursive: true });
  const name = basename(archive);
  const target = join(destDir, name);
  const sourceHash = sha256(archive);
  if (existsSync(target) && sha256(target) === sourceHash) {
    return { target, verified: 'already-present', pruned: 0 };
  }
  const temp = `${target}.part`;
  try {
    copyFileSync(archive, temp);
    const copiedHash = sha256(temp);
    if (copiedHash !== sourceHash) throw new Error(`复制后 sha256 不一致（源 ${sourceHash.slice(0, 12)}… 目标 ${copiedHash.slice(0, 12)}…）`);
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  let pruned = 0;
  if (keep > 0) {
    const archives = readdirSync(destDir)
      .filter((item) => ARCHIVE_RE.test(item))
      .sort()
      .reverse();
    for (const stale of archives.slice(keep)) {
      rmSync(join(destDir, stale), { force: true });
      pruned += 1;
    }
  }
  return { target, verified: 'sha256', pruned };
}

function runChecked(command, args, label) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`${label} 调用失败：${result.error.code === 'ENOENT' ? `系统未安装 ${label}` : result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} 退出 ${result.status}：${String(result.stderr || result.stdout || '').trim().slice(0, 300)}`);
  }
  return result;
}

function copyRclone(archive, remotePath) {
  const name = basename(archive);
  const remoteFile = `${remotePath.replace(/\/+$/, '')}/${name}`;
  runChecked('rclone', ['copyto', archive, remoteFile], 'rclone');
  const sized = runChecked('rclone', ['size', remoteFile, '--json'], 'rclone');
  let remoteBytes = NaN;
  try {
    remoteBytes = Number(JSON.parse(sized.stdout).bytes);
  } catch {
    remoteBytes = NaN;
  }
  const localBytes = statSync(archive).size;
  if (remoteBytes !== localBytes) throw new Error(`rclone 远端大小校验失败（本地 ${localBytes} B，远端 ${remoteBytes} B）`);
  return { target: `rclone:${remoteFile}`, verified: 'size', pruned: 0 };
}

function copyRsync(archive, remotePath) {
  const name = basename(archive);
  const remoteFile = `${remotePath.replace(/\/+$/, '')}/${name}`;
  runChecked('rsync', ['-a', '--partial', '--checksum', archive, remoteFile], 'rsync');
  return { target: `rsync:${remoteFile}`, verified: 'rsync', pruned: 0 };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法: node scripts/offsite-sync.mjs --from <备份目录> (--to <目录|rclone:remote:path|rsync:host:path> | --archive <归档>) [--keep 14] [--dry-run] [--json]');
    process.exit(0);
  }
  const fromDir = resolve(process.cwd(), option(argv, '--from', join(ROOT, 'backups')));
  const archiveArg = option(argv, '--archive', '');
  const archive = archiveArg ? resolve(process.cwd(), archiveArg) : newestArchiveIn(fromDir);
  if (!archive || !existsSync(archive)) {
    console.error(`[offsite-sync] 找不到源归档（目录 ${fromDir}${archiveArg ? `，指定 ${archiveArg}` : ''}）`);
    process.exit(2);
  }
  const source = statSync(archive);
  if (!source.isFile() || !ARCHIVE_RE.test(basename(archive))) {
    console.error(`[offsite-sync] 源归档命名或类型不合法：${basename(archive)}`);
    process.exit(2);
  }
  const rawKeep = option(argv, '--keep', '14');
  const keep = Number(rawKeep);
  if (!Number.isInteger(keep) || keep < 0) {
    console.error(`[offsite-sync] --keep 需要 0 或正整数，收到 ${rawKeep}`);
    process.exit(2);
  }
  let target;
  try {
    target = parseTarget(option(argv, '--to', process.env.OPS_OFFSITE_TARGET || ''));
  } catch (error) {
    console.error(`[offsite-sync] ${error.message}`);
    process.exit(2);
  }
  if (target.kind === 'none') {
    console.error('[offsite-sync] 缺少目标：用 --to 或环境变量 OPS_OFFSITE_TARGET 指定 NAS 挂载目录 / rclone: / rsync:');
    process.exit(2);
  }
  const dryRun = argv.includes('--dry-run');
  if (dryRun) {
    const payload = { ok: true, dryRun: true, archive, bytes: source.size, target };
    console.log(argv.includes('--json') ? JSON.stringify(payload, null, 2) : `[offsite-sync] 预览：${basename(archive)}（${source.size} B）→ ${target.kind === 'local' ? target.target : `${target.kind}:${target.target}`}`);
    return;
  }

  try {
    const result =
      target.kind === 'local'
        ? copyLocal(archive, target.target, keep)
        : target.kind === 'rclone'
          ? copyRclone(archive, target.target)
          : copyRsync(archive, target.target);
    const payload = { ok: true, dryRun: false, archive, bytes: source.size, kind: target.kind, ...result };
    if (argv.includes('--json')) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(
        `[offsite-sync] PASS ${basename(archive)} → ${result.target}（校验方式 ${result.verified}${result.pruned ? `，清理旧副本 ${result.pruned} 份` : ''}）`
      );
    }
  } catch (error) {
    console.error(`[offsite-sync] FAIL ${error && error.message ? error.message : error}`);
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
