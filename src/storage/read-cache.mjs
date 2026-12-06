// src/storage/read-cache.mjs —— JSON 数据文件的解析结果缓存。
//
// 为什么需要：每次请求都 JSON.parse 整个文件，数据量上来后是主要开销
// （2 万单 ≈ 8MB，单次解析 ~100ms，一个请求还可能解析两次）。
//
// 做法：以「文件路径 → 最近一次 stat 的 ino + mtimeMs + size」为键，
// 命中就复用上次的解析结果，一个 statSync 替代整段 JSON.parse。
//
// 边界（重要）：
//   - 只缓存「只读快照」。写路径（mutateStore）必须走不带缓存的解析，
//     否则会被就地修改的对象会留在缓存里，污染并发读；
//   - 每次 writeStore 落盘后调用 forget(file)，下一次读必然重新解析；
//   - 文件不存在或解析失败都不缓存，语义仍由调用方决定（空库或抛错）；
//   - 外部进程替换文件时，ino/mtime/size 变化会自动失效；
//     唯一漏判的情况是「同 inode + 同 mtime + 同字节数」的外部改写，单实例部署可接受。

import { statSync } from 'node:fs';

const entries = new Map();

export function readCached(file, load) {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    entries.delete(file);
    return load(file);
  }

  const stamp = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  const hit = entries.get(file);
  if (hit && hit.stamp === stamp) return hit.value;

  // loader 必须收到同一个路径：各 store 的 parse 函数都以 (file) 为参数。
  const value = load(file);
  entries.set(file, { stamp, value });
  return value;
}

// 写入后必须调用：文件已换，缓存必须作废。
export function forget(file) {
  entries.delete(file);
}

export function forgetAll() {
  entries.clear();
}

export function cacheSize() {
  return entries.size;
}
