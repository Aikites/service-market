#!/usr/bin/env node
// scripts/log-rotate.mjs —— 日志切割（v38）：超限日志「复制后清空」，不破坏正在写的进程。
//
// 为什么不 mv 改名：watchdog 用 `nohup node server.js >> app.log` 启动，进程一直持有旧文件描述符；
// 改名后新日志还是写进旧 inode（新 app.log 反而空着）。复制到 .1 后把原文件截断为 0，
// O_APPEND 写入的进程会自然接着写到新文件头，不需要重启服务。
//
// 用法：
//   node scripts/log-rotate.mjs --files ~/app.log,~/watchdog.log,~/backup.log --max-bytes 5242880 --keep 3
//   node scripts/log-rotate.mjs --files a.log --dry-run
// 环境变量默认值：LOG_ROTATE_FILES（逗号分隔）、LOG_ROTATE_MAX_BYTES（默认 5MB）、LOG_ROTATE_KEEP（默认 3）。
// 未超过阈值的文件不动；.1 最新、数字越大越旧，超过 keep 的旧份删除。
//
// 退出码：0 成功 / 1 有文件处理失败 / 2 用法错误。

import { copyFileSync, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function positiveInt(raw, fallback) {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function rotateFile(file, { maxBytes = 5 * 1024 * 1024, keep = 3, dryRun = false } = {}) {
  if (!existsSync(file)) return { file, action: 'missing', size: 0 };
  const stats = statSync(file);
  if (!stats.isFile()) return { file, action: 'skipped-not-file', size: 0 };
  if (stats.size <= maxBytes) return { file, action: 'under-limit', size: stats.size };
  if (dryRun) return { file, action: 'would-rotate', size: stats.size };

  // 旧份整体后移：.keep 删掉，.keep-1 → .keep，……，.1 覆盖为当前内容。
  for (let index = keep; index >= 2; index -= 1) {
    const from = `${file}.${index - 1}`;
    const to = `${file}.${index}`;
    if (existsSync(from)) {
      if (existsSync(to)) rmSync(to, { force: true });
      copyFileSync(from, to);
    }
  }
  if (existsSync(`${file}.1`)) rmSync(`${file}.1`, { force: true });
  copyFileSync(file, `${file}.1`);
  // 截断原文件（保留 inode，写进程的 O_APPEND fd 继续有效）。
  writeFileSync(file, '');
  return { file, action: 'rotated', size: stats.size };
}

export function rotateFiles(files, options = {}) {
  return files.map((file) => rotateFile(file, options));
}

function main() {
  const argv = process.argv.slice(2);
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name, fallback = null) => {
    const index = argv.indexOf(name);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : fallback;
  };
  if (hasFlag('--help') || hasFlag('-h')) {
    console.log('用法: node scripts/log-rotate.mjs --files <a.log,b.log> [--max-bytes <n>] [--keep <n>] [--dry-run]');
    process.exit(0);
  }
  const rawFiles = option('--files', process.env.LOG_ROTATE_FILES || '');
  const files = String(rawFiles)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => resolve(process.cwd(), item.replace(/^~(?=[\\/])/, process.env.HOME || process.env.USERPROFILE || '~')));
  if (files.length === 0) {
    console.error('[log-rotate] 没有指定日志文件（--files a.log,b.log 或 LOG_ROTATE_FILES）');
    process.exit(2);
  }
  const maxBytes = positiveInt(option('--max-bytes', process.env.LOG_ROTATE_MAX_BYTES), 5 * 1024 * 1024);
  const keep = positiveInt(option('--keep', process.env.LOG_ROTATE_KEEP), 3);
  const dryRun = hasFlag('--dry-run');

  let failed = 0;
  for (const file of files) {
    try {
      const result = rotateFile(file, { maxBytes, keep, dryRun });
      const name = basename(file);
      if (result.action === 'rotated') {
        console.log(`[log-rotate] 已切割 ${name}（${result.size} B → ${name}.1，保留 ${keep} 份）`);
      } else if (result.action === 'would-rotate') {
        console.log(`[log-rotate] 将切割 ${name}（${result.size} B，--dry-run 未执行）`);
      } else if (result.action === 'missing') {
        console.log(`[log-rotate] 跳过不存在的日志 ${file}`);
      }
    } catch (error) {
      failed += 1;
      console.error(`[log-rotate] 处理失败 ${file}：${error && error.message ? error.message : error}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();

