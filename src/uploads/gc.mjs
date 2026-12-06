// src/uploads/gc.mjs —— 上传目录垃圾回收。
//
// 背景：图片一旦上传就占着配额，用户删帖 / 删单 / 删凭证后引用虽然没了，
// 文件却还在磁盘上。只靠「删的时候顺手删图」会漏掉三类情况：
//   - 表单传到一半没提交（上传成功但从未被引用）；
//   - 历史版本留下的、当时还没有回收逻辑的文件；
//   - 进程在删除文件前退出。
//
// 这里做兜底：扫描全站仍然被引用的文件名，把「没被引用 + 超过宽限期」的文件删掉。
// 宽限期（默认 24 小时）是给「刚上传、还没点发布」的表单留的窗口。
//
// 安全约束：
//   - 引用扫描失败就整体放弃，不删任何文件；
//   - 只处理严格命名规则内的文件，不碰目录里的其它东西；
//   - 配额账本同步清理（含「账本有、磁盘没有」的漂移记录）；
//   - dryRun 只统计不动手，脚本默认就是 dryRun。

import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { forgetFiles, readIndex } from './quota.mjs';
import { referencedUploads } from './refs.mjs';
import { NAME_RE, uploadDir } from './service.mjs';

function hoursFromEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const DEFAULT_GRACE_MS = hoursFromEnv('UPLOADS_GC_GRACE_HOURS', 24) * 3600 * 1000;
export const DEFAULT_INTERVAL_MS = hoursFromEnv('UPLOADS_GC_INTERVAL_HOURS', 12) * 3600 * 1000;

export function collectUploadsGarbage({ graceMs = DEFAULT_GRACE_MS, dryRun = false, now = Date.now() } = {}) {
  const dir = uploadDir();
  const summary = {
    scanned: 0,
    referenced: 0,
    removed: 0,
    freedBytes: 0,
    young: 0,
    indexed: 0,
    droppedIndex: 0,
    dryRun: Boolean(dryRun),
  };
  if (!existsSync(dir)) return summary;

  let names;
  try {
    names = readdirSync(dir).filter((name) => NAME_RE.test(name));
  } catch (error) {
    console.error('[uploads] 读取图片目录失败，跳过回收:', error && error.message ? error.message : error);
    return summary;
  }

  // 读不出来就抛：调用方会捕获并放弃，绝不在「不知道谁被引用」的情况下删文件。
  const referenced = referencedUploads();
  const onDisk = new Set(names);
  summary.scanned = names.length;

  const gone = [];
  for (const name of names) {
    if (referenced.has(name)) {
      summary.referenced += 1;
      continue;
    }
    const file = join(dir, name);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (now - stat.mtimeMs < graceMs) {
      summary.young += 1;
      continue;
    }
    if (!dryRun) {
      try {
        unlinkSync(file);
      } catch (error) {
        console.error('[uploads] 回收删除失败:', name, error && error.message ? error.message : error);
        continue;
      }
    }
    summary.removed += 1;
    summary.freedBytes += stat.size;
    gone.push(name);
  }

  // 账本漂移：文件已经不在了（手工删、恢复备份只回了 JSON），记录也该清掉。
  let drift = [];
  try {
    const index = readIndex();
    summary.indexed = index.files.length;
    drift = index.files.map((item) => item.name).filter((name) => !onDisk.has(name));
  } catch {
    drift = [];
  }

  if (!dryRun) {
    const drop = gone.concat(drift);
    if (drop.length) summary.droppedIndex = forgetFiles(drop);
  }
  return summary;
}
