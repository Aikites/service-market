#!/usr/bin/env node
// scripts/uploads-gc.mjs —— 手动回收未被引用的上传图片。
//
// 用法：
//   node scripts/uploads-gc.mjs                  # 预演，只统计不删
//   node scripts/uploads-gc.mjs --apply          # 真删（按默认 24 小时宽限）
//   node scripts/uploads-gc.mjs --apply --grace-hours=0   # 连刚上传的孤儿也删（谨慎）
//
// 服务进程本身每 12 小时会自动跑一次同样的逻辑（见 server.js 的 [uploads] 诊断）。
// 这个脚本用于：上线后核对磁盘、恢复备份后对齐配额账本、处理历史遗留孤图。

import { collectUploadsGarbage, DEFAULT_GRACE_MS } from '../src/uploads/gc.mjs';
import { uploadDir } from '../src/uploads/service.mjs';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const graceArg = args.find((item) => item.startsWith('--grace-hours='));
const graceHours = graceArg ? Number(graceArg.split('=')[1]) : null;
const graceMs = Number.isFinite(graceHours) && graceHours >= 0 ? graceHours * 3600 * 1000 : DEFAULT_GRACE_MS;

console.log(`目录：${uploadDir()}`);
console.log(`模式：${apply ? '真删' : '预演（加 --apply 才删除）'}，宽限：${(graceMs / 3600000).toFixed(1)} 小时`);

try {
  const summary = collectUploadsGarbage({ graceMs, dryRun: !apply });
  console.log(
    [
      `扫描 ${summary.scanned} 个文件`,
      `仍被引用 ${summary.referenced}`,
      `${summary.dryRun ? '可回收' : '已回收'} ${summary.removed}`,
      `释放 ${(summary.freedBytes / 1024 / 1024).toFixed(2)}MB`,
      `宽限期内跳过 ${summary.young}`,
      `配额记录 ${summary.indexed} 条`,
      `${summary.dryRun ? '将清理' : '已清理'}账本 ${summary.droppedIndex} 条`,
    ].join('，')
  );
} catch (error) {
  console.error('回收失败（未删除任何文件）：', error && error.message ? error.message : error);
  process.exitCode = 1;
}
