// src/health.mjs —— 健康检查里的数据自检。
//
// /api/health 不只回答「进程还活着」，还要确认 13 个 JSON 数据文件能读、能解析：
//   - 文件不存在 = 尚未写入，按空库处理（首次启动/测试实例都这样）；
//   - 文件存在但解析失败、结构不合法 = 503，交给 watchdog 记录并停止自动重启。
// 只返回「哪类数据异常」，不把文件路径或原始内容回给客户端。

import { readStore as readAuthStore } from './auth/store.mjs';
import { readStore as readForumStore } from './forum/store.mjs';
import { readStore as readOrdersStore } from './orders/store.mjs';
import { readStore as readMessagesStore } from './messages/store.mjs';
import { readStore as readReportsStore } from './reports/store.mjs';
import { readStore as readReviewsStore } from './reviews/store.mjs';
import { readStore as readRiskStore } from './risk/store.mjs';
import { readStore as readNotificationsStore } from './notify/store.mjs';
import { readStore as readSocialStore } from './social/store.mjs';
import { readStore as readShareStore } from './share/store.mjs';
import { readStore as readProfileStore } from './profile/store.mjs';
import { readStore as readFavoritesStore } from './favorites/store.mjs';
import { readStore as readPaymentsStore } from './payments/store.mjs';

const READERS = [
  ['auth', readAuthStore],
  ['forum', readForumStore],
  ['orders', readOrdersStore],
  ['messages', readMessagesStore],
  ['reviews', readReviewsStore],
  ['reports', readReportsStore],
  ['risk', readRiskStore],
  ['notifications', readNotificationsStore],
  ['social', readSocialStore],
  ['shares', readShareStore],
  ['profiles', readProfileStore],
  ['favorites', readFavoritesStore],
  ['payments', readPaymentsStore],
];

export function checkDataHealth() {
  const broken = [];

  for (const [name, read] of READERS) {
    try {
      read();
    } catch {
      broken.push(name);
    }
  }

  return broken.length ? { ok: false, broken } : { ok: true, broken: [] };
}
