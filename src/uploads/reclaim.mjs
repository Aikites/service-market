// src/uploads/reclaim.mjs —— 立即回收不再被引用的图片。
//
// 用在「用户主动删除内容」的路径上（删帖、删单、删凭证）：
// 引用已经从事务里摘掉，但文件还在磁盘上、配额也还占着。
// 这里先重新扫一遍全局引用，确认没有别处再用同一张图，才 unlink 并从配额账本里删掉。
//
// 失败一律吞掉：内容删除已经落盘，回收只是附加动作，不能反过来让接口报错。

import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { forgetFiles } from './quota.mjs';
import { referencedUploads, fileNameOf } from './refs.mjs';
import { uploadDir } from './service.mjs';

export function reclaimUploads(urls, { dryRun = false } = {}) {
  const list = Array.isArray(urls) ? urls : [];
  const result = { removed: 0, kept: 0, missing: 0, skipped: false };

  const names = [];
  for (const url of list) {
    const name = fileNameOf(url);
    if (name && !names.includes(name)) names.push(name);
  }
  if (!names.length) return result;

  let referenced;
  try {
    referenced = referencedUploads();
  } catch (error) {
    result.skipped = true;
    console.error('[uploads] 引用扫描失败，本次不回收:', error && error.message ? error.message : error);
    return result;
  }

  const dir = uploadDir();
  const gone = [];
  for (const name of names) {
    if (referenced.has(name)) {
      result.kept += 1;
      continue;
    }
    const file = join(dir, name);
    if (!existsSync(file)) {
      result.missing += 1;
      gone.push(name);
      continue;
    }
    if (!dryRun) {
      try {
        unlinkSync(file);
      } catch (error) {
        console.error('[uploads] 删除文件失败:', name, error && error.message ? error.message : error);
        continue;
      }
    }
    result.removed += 1;
    gone.push(name);
  }

  if (!dryRun && gone.length) {
    try {
      forgetFiles(gone);
    } catch (error) {
      console.error('[uploads] 配额账本清理失败:', error && error.message ? error.message : error);
    }
  }
  return result;
}
