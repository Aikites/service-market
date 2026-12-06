// src/orders/store.mjs —— v0 订单数据文件（data/orders.json）。
//
// 约束（tasks/T-004.md §3）：
//   - 默认 data/orders.json，可用 ORDERS_DATA_FILE 覆盖（测试必须用临时文件）；
//   - 目录不存在时创建；tmp + rename 原子替换；同进程写操作用 Promise 队列串行；
//   - 读取时不做状态迁移，状态机由 service 层负责；
//   - 只读读取走 src/storage/read-cache.mjs 的解析缓存（按 mtime/size 失效），
//     写路径不走缓存，落盘后主动忘掉缓存；
//   - 这是单实例文件存储，不是生产数据库。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/orders.json';
export const ORDERS_VERSION = 1;

export function ordersFilePath() {
  const custom = process.env.ORDERS_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function newOrderId() {
  return `ord_${randomBytes(9).toString('base64url')}`;
}

export function emptyStore() {
  return { version: ORDERS_VERSION, orders: [] };
}

export function readStore() {
  return readCached(ordersFilePath(), parseStoreFile);
}

// 不走缓存的解析：写路径专用（读到的对象会被就地修改，不能留在缓存里）。
function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();

  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return emptyStore();

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DataError('订单');
  }

  return {
    version: ORDERS_VERSION,
    orders: Array.isArray(parsed && parsed.orders) ? parsed.orders.filter((item) => item && typeof item === 'object') : [],
  };
}

export function writeStore(data) {
  const file = ordersFilePath();
  mkdirSync(dirname(file), { recursive: true });

  const payload = {
    version: ORDERS_VERSION,
    orders: Array.isArray(data.orders) ? data.orders : [],
  };

  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上 chmod 可能无效，忽略 */
  }
  renameSync(tmp, file);
  forget(file);
  return payload;
}

let writeQueue = Promise.resolve();

export function mutateStore(mutator) {
  const task = writeQueue.then(async () => {
    const data = parseStoreFile(ordersFilePath());
    const result = await mutator(data);
    writeStore(data);
    return result;
  });
  writeQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}
