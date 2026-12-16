// src/uploads/quota.mjs —— 上传归属索引与每用户配额。
//
// 为什么需要索引：图片文件名是随机的，磁盘上看不出是谁传的。
// 没有归属就无法做配额，也无法在清号时删掉他留下的文件。
//
// 存储：data/uploads.json（UPLOAD_INDEX_FILE 可覆盖）
//   { version: 1, files: [{ name, userId, bytes, createdAt }] }
//
// 约定：
//   - 索引只是配额账本，不是权限来源：读取仍靠文件存在性与严格命名规则；
//   - 索引损坏时按空账本处理并告警（配额暂时失效，但不影响上传可用性）；
//   - 历史文件（索引出现之前上传的）没有归属，不计入任何人配额。
//
// 限额可用 UPLOAD_USER_QUOTA_BYTES（默认 50MB）与 UPLOAD_USER_MAX_FILES（默认 200）调整。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from '../auth/http.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/uploads.json';

export const MAX_FILES_PER_USER = positiveInt(process.env.UPLOAD_USER_MAX_FILES, 200);
export const MAX_BYTES_PER_USER = positiveInt(process.env.UPLOAD_USER_QUOTA_BYTES, 50 * 1024 * 1024);

let warnedCorrupt = false;

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function indexFilePath() {
  const custom = process.env.UPLOAD_INDEX_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

function emptyIndex() {
  return { version: 1, files: [] };
}

export function readIndex() {
  const file = indexFilePath();
  if (!existsSync(file)) return emptyIndex();

  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return emptyIndex();
  }
  if (!text.trim()) return emptyIndex();

  try {
    const parsed = JSON.parse(text);
    const files = Array.isArray(parsed && parsed.files)
      ? parsed.files.filter(
          (item) =>
            item &&
            typeof item.name === 'string' &&
            typeof item.userId === 'string' &&
            Number.isInteger(item.bytes) &&
            item.bytes >= 0
        )
      : [];
    return { version: 1, files };
  } catch {
    if (!warnedCorrupt) {
      warnedCorrupt = true;
      console.error('[uploads] 归属索引损坏，本次按空账本处理（配额暂不生效）:', file);
    }
    return emptyIndex();
  }
}

function writeIndex(index) {
  const file = indexFilePath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上 chmod 可能无效，忽略 */
  }
  renameSync(tmp, file);
}

export function usageOf(userId) {
  const rows = readIndex().files.filter((item) => item.userId === userId);
  return {
    files: rows.length,
    bytes: rows.reduce((sum, item) => sum + item.bytes, 0),
  };
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

// 在写盘之前判：超限直接 413，不产生任何文件。
export function assertQuota({ userId, incomingBytes } = {}) {
  const usage = usageOf(userId);

  if (usage.files + 1 > MAX_FILES_PER_USER) {
    throw new HttpError(
      413,
      `图片数量已达上限（${MAX_FILES_PER_USER} 张），请删除旧图后再上传`
    );
  }
  if (usage.bytes + incomingBytes > MAX_BYTES_PER_USER) {
    throw new HttpError(
      413,
      `存储空间不足（已用 ${mb(usage.bytes)}MB / ${mb(MAX_BYTES_PER_USER)}MB），请删除旧图后再上传`
    );
  }
  return usage;
}

// 落盘成功后登记归属；索引写失败只告警，不回滚已保存的图片。
export function recordUpload({ name, userId, bytes } = {}) {
  try {
    const index = readIndex();
    index.files.push({ name, userId, bytes, createdAt: new Date().toISOString() });
    writeIndex(index);
    return true;
  } catch (error) {
    console.error('[uploads] 归属索引写入失败:', error && error.message ? error.message : error);
    return false;
  }
}

// 文件被删后把配额还回去。索引里本来就没有这条时静默返回 0，
// 让调用方可以安全地对历史文件（索引出现之前上传的）也调用一次。
export function forgetFiles(names) {
  const target = new Set(Array.isArray(names) ? names : [names]);
  if (!target.size) return 0;
  try {
    const index = readIndex();
    const before = index.files.length;
    index.files = index.files.filter((item) => !target.has(item.name));
    const dropped = before - index.files.length;
    if (dropped > 0) writeIndex(index);
    return dropped;
  } catch (error) {
    console.error('[uploads] 配额账本清理失败:', error && error.message ? error.message : error);
    return 0;
  }
}
