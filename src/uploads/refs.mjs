// src/uploads/refs.mjs —— 上传文件引用扫描。
//
// 用途：判断某个 /uploads/ 文件是否还被「仍然有效」的业务数据引用。
//   - 已软删除的帖子 / 订单不算引用：删掉的内容不该继续占着磁盘和配额；
//   - 只扫描白名单字段（帖子附图、订单附图、服务凭证、头像、主页背景与头像），
//     不把整份 JSON 当字符串搜——描述里写一个 URL 不代表那真的是引用；
//   - 任一数据文件读不出来就抛错，由调用方放弃回收：
//     宁可少删，也不能因为一次读盘失败把全站图片清空。

import { readStore as readAuthStore } from '../auth/store.mjs';
import { readStore as readForumStore, THREAD_STATUS } from '../forum/store.mjs';
import { readStore as readOrdersStore } from '../orders/store.mjs';
import { readStore as readProfileStore } from '../profile/store.mjs';

// 与 src/uploads/service.mjs 的 URL_RE 同一口径；这里只取文件名，不 import 避免循环。
const URL_RE = /^\/uploads\/([A-Za-z0-9_-]{16,64}\.(?:jpg|png|webp|gif))$/;

export function fileNameOf(url) {
  const match = typeof url === 'string' ? URL_RE.exec(url.trim()) : null;
  return match ? match[1] : null;
}

// 返回仍然被引用的文件名集合。读盘失败会抛出，调用方必须当作「未知」而非「无引用」。
export function referencedUploads() {
  const names = new Set();
  const add = (url) => {
    const name = fileNameOf(url);
    if (name) names.add(name);
  };

  const auth = readAuthStore();
  for (const user of auth.users || []) {
    if (user && typeof user === 'object') add(user.avatarUrl);
  }

  const forum = readForumStore();
  for (const thread of forum.threads || []) {
    if (!thread || thread.status === THREAD_STATUS.DELETED) continue;
    for (const url of thread.images || []) add(url);
  }

  // 主页装扮：背景图与头像是长期引用，不能因为「不在订单/帖子里」被 GC 清掉。
  const profiles = readProfileStore();
  for (const row of profiles.profiles || []) {
    if (!row || typeof row !== 'object') continue;
    add(row.coverUrl);
    add(row.avatarUrl);
  }

  const orders = readOrdersStore();
  for (const order of orders.orders || []) {
    if (!order || order.status === 'DELETED') continue;
    for (const url of order.images || []) add(url);
    for (const proof of order.proofs || []) add(proof && proof.url);
  }

  return names;
}
