// scripts/lib/backup-sources.mjs —— 备份源清单的唯一维护处。
//
// backup.mjs（打包）、backup-check.mjs（校验归档是否漏文件）、restore-drill.mjs（恢复演练）
// 共用这一份清单：以后新增数据文件只改这里和 src/health.mjs，三处脚本自动跟上。
//
// 返回值按顺序给出 [name, 绝对路径]：13 份业务 JSON + uploads.json（上传配额账本）。

import { authFilePath } from '../../src/auth/store.mjs';
import { forumFilePath } from '../../src/forum/store.mjs';
import { messagesFilePath } from '../../src/messages/store.mjs';
import { ordersFilePath } from '../../src/orders/store.mjs';
import { reportsFilePath } from '../../src/reports/store.mjs';
import { reviewsFilePath } from '../../src/reviews/store.mjs';
import { riskFilePath } from '../../src/risk/store.mjs';
import { socialFilePath } from '../../src/social/store.mjs';
import { notificationsFilePath } from '../../src/notify/store.mjs';
import { profilesFilePath } from '../../src/profile/store.mjs';
import { sharesFilePath } from '../../src/share/store.mjs';
import { paymentsFilePath } from '../../src/payments/store.mjs';
import { favoritesFilePath } from '../../src/favorites/store.mjs';
import { indexFilePath as uploadsIndexFilePath } from '../../src/uploads/quota.mjs';

export const BUSINESS_FILES = [
  'auth.json',
  'forum.json',
  'orders.json',
  'messages.json',
  'reviews.json',
  'reports.json',
  'risk.json',
  'notifications.json',
  'social.json',
  'favorites.json',
  'profiles.json',
  'shares.json',
  'payments.json',
];

export function dataSources() {
  return [
    ['auth.json', authFilePath()],
    ['forum.json', forumFilePath()],
    ['orders.json', ordersFilePath()],
    ['messages.json', messagesFilePath()],
    ['reviews.json', reviewsFilePath()],
    ['reports.json', reportsFilePath()],
    ['risk.json', riskFilePath()],
    ['notifications.json', notificationsFilePath()],
    ['social.json', socialFilePath()],
    // v37：收藏是用户自己的数据，漏备份会在恢复后凭空清零。
    ['favorites.json', favoritesFilePath()],
    // v26 / v27：转发记录与主页装扮也要一起备份，否则恢复后转发数清零、皮肤全丢。
    ['profiles.json', profilesFilePath()],
    ['shares.json', sharesFilePath()],
    // v32：保证金流水是钱账，丢了就查不清谁缴过、退没退。
    ['payments.json', paymentsFilePath()],
    // v37：上传配额账本（不属于 /api/health 的 13 份业务数据，丢了只影响每用户配额记账）。
    ['uploads.json', uploadsIndexFilePath()],
  ];
}
