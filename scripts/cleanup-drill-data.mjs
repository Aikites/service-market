// scripts/cleanup-drill-data.mjs —— 清理演习 / 测试残留账号及其关联数据（页面痕迹清理）。
//
// 清理范围：
//   1. 演习账号（@drill.example）、协议探针（legal-probe-*@example.com）、demo-buyer@example.com；
//   2. 这些账号的：主页资料、帖子（含回复、点赞）、订单（含保证金流水、评价、通知、风控记录、凭证/图片）、
//      会话与消息、转发、收藏、举报；
//   3. 标题带「（探针已清除）」的旧探针订单 / 帖子；
//   4. demo-admin 的昵称从「演示值守」改为「站点管理员」。
//
// 用法：
//   node scripts/cleanup-drill-data.mjs          # 只预览，不写文件
//   node scripts/cleanup-drill-data.mjs --yes    # 备份后执行
//
// 备份目录：data/.cleanup-<时间戳>/（改动的 JSON 原件 + 被删的上传文件）。

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DATA_DIR = process.env.DATA_DIR || 'data';
const UPLOAD_DIR = process.env.UPLOAD_DIR || join(DATA_DIR, 'uploads');
const APPLY = process.argv.includes('--yes');

const DATA_FILES = [
  'auth', 'forum', 'orders', 'payments', 'messages', 'reviews', 'notifications',
  'risk', 'profiles', 'favorites', 'reports', 'shares', 'uploads',
];

function readJson(name) {
  const file = join(DATA_DIR, `${name}.json`);
  // 线上某些可选数据文件可能从未生成（例如没人收藏过就没有 favorites.json），按空结构处理。
  if (!existsSync(file)) return JSON.parse(JSON.stringify(DEFAULTS[name] || {}));
  existed.add(name);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeJson(name, payload) {
  // 原本不存在的文件不凭空创建；没有相关改动时它本来也不会被调用到。
  if (!existed.has(name)) return;
  const file = join(DATA_DIR, `${name}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

const DEFAULTS = {
  auth: { version: 1, users: [], sessions: [], emailTokens: [] },
  forum: { version: 1, boards: [], threads: [], replies: [], likes: [] },
  orders: { version: 1, orders: [] },
  payments: { version: 1, payments: [] },
  messages: { version: 1, conversations: [], messages: [], blocks: [] },
  reviews: { version: 1, reviews: [] },
  notifications: { version: 1, items: [] },
  risk: { version: 1, penalties: [], logs: [], flags: [], allowlist: [] },
  profiles: { version: 1, profiles: [] },
  favorites: { version: 1, items: [] },
  reports: { version: 1, reports: [] },
  shares: { version: 1, shares: [] },
  uploads: { version: 1, files: [] },
};
const existed = new Set();

const isTargetUser = (user) =>
  /@drill\.example$/i.test(user.email || '') ||
  /^legal-probe-/i.test(user.email || '') ||
  user.email === 'demo-buyer@example.com';

const auth = readJson('auth');
const forum = readJson('forum');
const ordersStore = readJson('orders');
const paymentsStore = readJson('payments');
const messagesStore = readJson('messages');
const reviewsStore = readJson('reviews');
const notificationsStore = readJson('notifications');
const riskStore = readJson('risk');
const profilesStore = readJson('profiles');
const favoritesStore = readJson('favorites');
const reportsStore = readJson('reports');
const sharesStore = readJson('shares');
const uploadsStore = readJson('uploads');

// ---------- 1. 目标账号 ----------
const targets = auth.users.filter(isTargetUser);
const userIds = new Set(targets.map((u) => u.id));

// 非目标账号名下仍残留的「演习帖：」「演习：」标题（如管理员发的演习种子帖）：只去前缀，不删内容。
const titleFixThreads = forum.threads.filter((t) => /^演习帖：/.test(t.title || '') && !userIds.has(t.authorId));
const titleFixOrders = ordersStore.orders.filter((o) => /^演习：/.test(o.title || ''));
// 通知正文里的演示/演习类残留（已删测试账号的注销申请、演习回复等）。
const demoNoticeIds = new Set(
  (notificationsStore.items || [])
    .filter((n) => /演示|演习|demo-buyer|协议探针/.test(n.body || ''))
    .map((n) => n.id)
);
if (!userIds.size && !titleFixThreads.length && !titleFixOrders.length && !demoNoticeIds.size) {
  console.log('没有需要清理的演习/测试痕迹。');
  process.exit(0);
}

// ---------- 2. 关联的订单 / 帖子 ----------
const probeOrderIds = new Set(
  ordersStore.orders.filter((o) => /（探针已清除）/.test(o.title || '')).map((o) => o.id)
);
const removedOrders = ordersStore.orders.filter(
  (o) => userIds.has(o.buyerId) || userIds.has(o.providerId) || probeOrderIds.has(o.id)
);
const orderIds = new Set(removedOrders.map((o) => o.id));

const probeThreadIds = new Set(
  forum.threads.filter((t) => /（探针已清除）/.test(t.title || '')).map((t) => t.id)
);
const removedThreads = forum.threads.filter((t) => userIds.has(t.authorId) || probeThreadIds.has(t.id));
const threadIds = new Set(removedThreads.map((t) => t.id));

const removedReplies = (forum.replies || []).filter(
  (r) => userIds.has(r.authorId) || threadIds.has(r.threadId)
);
const removedLikes = (forum.likes || []).filter(
  (l) => userIds.has(l.userId) || threadIds.has(l.threadId)
);

const removedPayments = paymentsStore.payments.filter(
  (p) => userIds.has(p.userId) || orderIds.has(p.orderId)
);
const removedConversations = (messagesStore.conversations || []).filter((c) =>
  (c.participants || []).some((id) => userIds.has(id))
);
const convIds = new Set(removedConversations.map((c) => c.id));
const removedMessages = (messagesStore.messages || []).filter(
  (m) => convIds.has(m.conversationId) || userIds.has(m.fromId) || userIds.has(m.toId)
);
const removedReviews = (reviewsStore.reviews || []).filter(
  (r) => userIds.has(r.fromId) || userIds.has(r.toId) || orderIds.has(r.orderId)
);
const hitOrder = (text) => {
  for (const id of orderIds) if (String(text || '').includes(id)) return true;
  return false;
};
const removedNotifications = (notificationsStore.items || []).filter(
  (n) => userIds.has(n.userId) || hitOrder(n.link) || hitOrder(JSON.stringify(n.meta || {})) || demoNoticeIds.has(n.id)
);
const removedPenalties = (riskStore.penalties || []).filter(
  (p) => userIds.has(p.userId) || orderIds.has(p.orderId)
);
const removedLogs = (riskStore.logs || []).filter(
  (l) => userIds.has(l.userId) || orderIds.has(l.orderId) || orderIds.has(l.detail && l.detail.orderId)
);
const removedFlags = (riskStore.flags || []).filter(
  (f) => orderIds.has(f.orderId) || userIds.has(f.userId) || userIds.has(f.peerId)
);
const removedProfiles = (profilesStore.profiles || []).filter((p) => userIds.has(p.userId));
const removedFavorites = (favoritesStore.items || []).filter(
  (f) => userIds.has(f.userId) || orderIds.has(f.targetId) || threadIds.has(f.targetId)
);
const removedReports = (reportsStore.reports || []).filter((r) => {
  const text = JSON.stringify(r);
  for (const id of [...userIds, ...orderIds, ...threadIds]) if (text.includes(id)) return true;
  return false;
});
const removedShares = (sharesStore.shares || []).filter(
  (s) => userIds.has(s.userId) || orderIds.has(s.targetId) || threadIds.has(s.targetId)
);
const removedSessions = (auth.sessions || []).filter((s) => userIds.has(s.userId));
const removedEmailTokens = (auth.emailTokens || []).filter((t) => userIds.has(t.userId));

// 被删订单引用的图片 / 凭证：仅当没有其它数据继续引用时才回收。
const uploadNames = new Set();
for (const order of removedOrders) {
  for (const url of [...(order.images || []), ...(order.proofs || []).map((p) => p && p.url)]) {
    const name = String(url || '').split('/').pop();
    if (name) uploadNames.add(name);
  }
}
const keepFiles = new Set([...(uploadsStore.files || []).map((f) => f.name)]);
for (const name of uploadNames) keepFiles.delete(name);
const remainingText = JSON.stringify({
  forum,
  orders: ordersStore.orders.filter((o) => !orderIds.has(o.id)),
  profiles: profilesStore.profiles.filter((p) => !userIds.has(p.userId)),
  threads: forum.threads.filter((t) => !threadIds.has(t.id)),
  replies: (forum.replies || []).filter((r) => !removedReplies.includes(r)),
});
const removableUploads = (uploadsStore.files || []).filter(
  (f) => uploadNames.has(f.name) && !remainingText.includes(f.name)
);

// ---------- 3. 输出预览 ----------
console.log(APPLY ? '执行清理（先备份）\n' : '预览（dry-run，不写任何文件）\n');
console.log('账号', targets.length, '个：');
for (const u of targets) console.log(`  - ${u.id} ${u.email} ${u.name}`);
console.log('\n将删除：');
console.log(`  订单 ${removedOrders.length}：${removedOrders.map((o) => `${o.id}(${o.status})`).join(', ') || '-'}`);
console.log(`  帖子 ${removedThreads.length}：${removedThreads.map((t) => `${t.id}(${t.status})`).join(', ') || '-'}`);
console.log(`  回复 ${removedReplies.length} / 点赞 ${removedLikes.length}`);
console.log(`  支付流水 ${removedPayments.length} / 评价 ${removedReviews.length}`);
console.log(`  会话 ${removedConversations.length} / 消息 ${removedMessages.length}`);
console.log(`  通知 ${removedNotifications.length} / 处罚 ${removedPenalties.length} / 风控日志 ${removedLogs.length} / 标记 ${removedFlags.length}`);
console.log(`  主页资料 ${removedProfiles.length} / 收藏 ${removedFavorites.length} / 举报 ${removedReports.length} / 转发 ${removedShares.length}`);
console.log(`  会话凭据 ${removedSessions.length} / 邮件令牌 ${removedEmailTokens.length}`);
console.log(`  上传文件 ${removableUploads.length}：${removableUploads.map((f) => f.name).join(', ') || '-'}`);
console.log(`  标题去前缀：帖子 ${titleFixThreads.length} / 订单 ${titleFixOrders.length}（不含上面已删的）`);

const demoAdmin = auth.users.find((u) => u.email === 'demo-admin@example.com');
const renameAdmin = Boolean(demoAdmin && demoAdmin.name === '演示值守');
if (renameAdmin) console.log('\n管理员昵称：演示值守 → 站点管理员');

if (!APPLY) {
  console.log('\n加 --yes 执行。');
  process.exit(0);
}

// ---------- 4. 备份 ----------
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = join(DATA_DIR, `.cleanup-${stamp}`);
mkdirSync(backupDir, { recursive: true });
for (const name of DATA_FILES) {
  const file = join(DATA_DIR, `${name}.json`);
  if (existsSync(file)) copyFileSync(file, join(backupDir, `${name}.json`));
}
if (removableUploads.length) {
  mkdirSync(join(backupDir, 'uploads'), { recursive: true });
  for (const f of removableUploads) {
    const src = join(UPLOAD_DIR, f.name);
    if (existsSync(src)) copyFileSync(src, join(backupDir, 'uploads', f.name));
  }
}
console.log('\n已备份到', backupDir);

// ---------- 5. 写入 ----------
writeJson('auth', {
  ...auth,
  users: auth.users.filter((u) => !userIds.has(u.id)).map((u) => (renameAdmin && u.id === demoAdmin.id ? { ...u, name: '站点管理员' } : u)),
  sessions: (auth.sessions || []).filter((s) => !removedSessions.includes(s)),
  emailTokens: (auth.emailTokens || []).filter((t) => !removedEmailTokens.includes(t)),
});
writeJson('forum', {
  ...forum,
  threads: forum.threads
    .filter((t) => !removedThreads.includes(t))
    .map((t) => (/^演习帖：/.test(t.title || '') ? { ...t, title: t.title.replace(/^演习帖：/, '') } : t)),
  replies: (forum.replies || []).filter((r) => !removedReplies.includes(r)),
  likes: (forum.likes || []).filter((l) => !removedLikes.includes(l)),
});
writeJson('orders', {
  ...ordersStore,
  orders: ordersStore.orders
    .filter((o) => !removedOrders.includes(o))
    .map((o) => (/^演习：/.test(o.title || '') ? { ...o, title: o.title.replace(/^演习：/, '') } : o)),
});
writeJson('payments', {
  ...paymentsStore,
  payments: paymentsStore.payments.filter((p) => !removedPayments.includes(p)),
});
writeJson('messages', {
  ...messagesStore,
  conversations: (messagesStore.conversations || []).filter((c) => !removedConversations.includes(c)),
  messages: (messagesStore.messages || []).filter((m) => !removedMessages.includes(m)),
});
writeJson('reviews', {
  ...reviewsStore,
  reviews: (reviewsStore.reviews || []).filter((r) => !removedReviews.includes(r)),
});
writeJson('notifications', {
  ...notificationsStore,
  items: (notificationsStore.items || []).filter((n) => !removedNotifications.includes(n)),
});
writeJson('risk', {
  ...riskStore,
  penalties: (riskStore.penalties || []).filter((p) => !removedPenalties.includes(p)),
  logs: (riskStore.logs || []).filter((l) => !removedLogs.includes(l)),
  flags: (riskStore.flags || []).filter((f) => !removedFlags.includes(f)),
});
writeJson('profiles', {
  ...profilesStore,
  profiles: (profilesStore.profiles || []).filter((p) => !removedProfiles.includes(p)),
});
writeJson('favorites', {
  ...favoritesStore,
  items: (favoritesStore.items || []).filter((f) => !removedFavorites.includes(f)),
});
writeJson('reports', {
  ...reportsStore,
  reports: (reportsStore.reports || []).filter((r) => !removedReports.includes(r)),
});
writeJson('shares', {
  ...sharesStore,
  shares: (sharesStore.shares || []).filter((s) => !removedShares.includes(s)),
});
writeJson('uploads', {
  ...uploadsStore,
  files: (uploadsStore.files || []).filter((f) => !removableUploads.includes(f)),
});
for (const f of removableUploads) {
  const file = join(UPLOAD_DIR, f.name);
  if (existsSync(file)) {
    try {
      unlinkSync(file);
    } catch (error) {
      console.error('删除上传文件失败', f.name, error.message);
    }
  }
}

// ---------- 6. 残留检查 ----------
const leftovers = [];
for (const name of DATA_FILES) {
  const parsed = readJson(name);
  const text = JSON.stringify(parsed);
  for (const id of userIds) if (text.includes(id)) leftovers.push(`${name}.json 仍引用 ${id}`);
  for (const id of orderIds) if (name !== 'orders' && text.includes(id)) leftovers.push(`${name}.json 仍引用 ${id}`);
}
console.log(leftovers.length ? `\n残留引用：\n  ${leftovers.join('\n  ')}` : '\n残留引用检查：0 处');
console.log('清理完成。');
