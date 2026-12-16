#!/usr/bin/env node
// scripts/seed.mjs —— 演示数据种子，可重复执行。
//
// 用途：新机器 / 清空 data/ 后，一条命令得到「有内容」的站点：
//   2 个演示账号（发单方 + 服务商）、5 笔订单（待接/服务中/已完成/已取消）、
//   论坛帖子与回复、私信对话、已完成订单的双向评价。
//
// 用法：
//   node scripts/seed.mjs --yes                 # 写入当前配置的数据文件（默认 data/）
//   node scripts/seed.mjs --yes --data-dir DIR  # 写入指定目录（演示/演练更安全）
//
// 幂等：按 email / 订单标题去重，重复执行不会产生重复数据，也不会覆盖已有密码。
// 安全：不加 --yes 只打印计划不落盘；不会删除任何已有数据。
//
// 退出码：0 成功 / 1 数据损坏或写入失败 / 2 用法错误。

import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { checkPasswordPolicy, hashPassword } from '../src/auth/password.mjs';
import { approveRealnameDirect } from '../src/auth/realname.mjs';
import { mutateStore as mutateAuth, readStore as readAuth } from '../src/auth/store.mjs';
import { createReply, createThread, listThreads } from '../src/forum/service.mjs';
import { readStore as readForum } from '../src/forum/store.mjs';
import { getThread as getMessageThread, sendMessage } from '../src/messages/service.mjs';
import {
  cancelOrder,
  completeOrder,
  createOrder,
  startOrder,
} from '../src/orders/service.mjs';
import { readStore as readOrders } from '../src/orders/store.mjs';
import { submitReview } from '../src/reviews/service.mjs';
import { ensureBuyerDeposit, claimWithDeposit } from './lib/deposits.mjs';
import { makeIdNumber } from './lib/uniq-id.mjs';

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const option = (name, fallback = null) => {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
};

if (hasFlag('--help') || hasFlag('-h')) {
  console.log('用法: node scripts/seed.mjs --yes [--data-dir <dir>]');
  process.exit(0);
}

const dataDir = option('--data-dir');
if (dataDir) {
  const dir = isAbsolute(dataDir) ? dataDir : resolve(process.cwd(), dataDir);
  for (const [key, file] of [
    ['AUTH_DATA_FILE', 'auth.json'],
    ['FORUM_DATA_FILE', 'forum.json'],
    ['ORDERS_DATA_FILE', 'orders.json'],
    ['MESSAGES_DATA_FILE', 'messages.json'],
    ['REVIEWS_DATA_FILE', 'reviews.json'],
    ['REPORTS_DATA_FILE', 'reports.json'],
    ['RISK_DATA_FILE', 'risk.json'],
    ['NOTIFICATIONS_DATA_FILE', 'notifications.json'],
    ['SOCIAL_DATA_FILE', 'social.json'],
    ['PROFILES_DATA_FILE', 'profiles.json'],
    ['PAYMENTS_DATA_FILE', 'payments.json'],
  ]) {
    process.env[key] = join(dir, file);
  }
}

const confirmed = hasFlag('--yes');
const stats = { users: 0, realnames: 0, orders: 0, reviews: 0, threads: 0, replies: 0, messages: 0, skipped: 0 };

// 演示账号与 deploy/demo-data 保持一致，方便直接在登录页试。
// realName / idSeq 用于实名认证：不发单接单的演示账号也得实名，
// 否则 v26 的门禁会先把种子脚本自己拦住。
const ACCOUNTS = [
  { email: 'demo@example.com', password: 'Demo#2026a', name: '演示买家', role: 'USER', realName: '演示买家', idSeq: '901' },
  { email: 'runner@example.com', password: 'Demo#2026b', name: '演示服务商', role: 'USER', realName: '演示服务商', idSeq: '902' },
];

async function ensureUser(account) {
  const existing = readAuth().users.find((user) => user.email === account.email);
  if (existing) return { id: existing.id, created: false };

  const problem = checkPasswordPolicy(account.password, account.email);
  if (problem) throw new Error(`账号 ${account.email} 的口令不符合策略：${problem}`);

  const passwordHash = await hashPassword(account.password);
  const now = new Date().toISOString();
  const user = await mutateAuth((data) => {
    const again = data.users.find((item) => item.email === account.email);
    if (again) return again;
    const record = {
      id: `usr_${randomBytes(9).toString('base64url')}`,
      email: account.email,
      name: account.name,
      passwordHash,
      role: account.role,
      createdAt: now,
      updatedAt: now,
    };
    data.users.push(record);
    return record;
  });
  return { id: user.id, created: true };
}

// 订单标题是去重键：标题带「演示」标记，重复执行不会重复创建。
async function ensureOrder({ buyerId, title, body }) {
  const existing = readOrders().orders.find(
    (order) => order.title === title && order.status !== 'DELETED'
  );
  if (existing) return { order: existing, created: false };
  const order = await createOrder({ buyerId, body: { ...body, title } });
  return { order, created: true };
}

async function ensureRealname(account, userId) {
  const user = readAuth().users.find((item) => item.id === userId);
  if (user && user.realname && user.realname.status === 'APPROVED') return false;
  await approveRealnameDirect({
    userId,
    name: account.realName,
    idNumber: makeIdNumber({ birth: '19900301', seq: account.idSeq }),
  });
  return true;
}

async function run() {
  const created = [];
  for (const account of ACCOUNTS) {
    const result = await ensureUser(account);
    created.push(result);
    if (!result.created) stats.skipped += 1;
    // 实名通过：v26 起发单/接单都要过这一关，种子数据得先把自己弄成合法参与方。
    if (await ensureRealname(account, result.id)) stats.realnames += 1;
  }
  const buyerId = created[0].id;
  const runnerId = created[1].id;
  stats.users += created.filter((item) => item.created).length;

  const orders = [
    {
      key: 'open',
      title: '演示：图书馆代取快递到 3 号楼',
      body: {
        description: '两个小包裹，取件码稍后私信发你，送到 3 号楼 502 门口即可。',
        location: '上海徐汇 · 3 号楼',
        category: 'ERRAND',
        priceCents: 800,
      },
    },
    {
      key: 'open2',
      title: '演示：宿舍打印机卡纸维修',
      body: {
        description: '惠普 1136 一直卡纸，拆开看过没找到碎纸，希望今晚能修好。',
        location: '上海徐汇 · 6 号楼',
        category: 'TECH',
        priceCents: 4500,
      },
    },
    {
      key: 'claimed',
      title: '演示：帮忙搬一个书架到 4 楼',
      body: {
        description: '书架 1.8 米高，需要两个人抬，楼下有电梯但要走 20 米。',
        location: '上海徐汇 · 4 号楼',
        category: 'LIFE',
        priceCents: 6000,
      },
    },
    {
      key: 'done',
      title: '演示：打印装订毕业论文两本',
      body: {
        description: 'A4 双面打印，胶装两本，封面用学校模板，明早要交。',
        location: '上海徐汇 · 图书馆打印店',
        category: 'PRINT',
        priceCents: 3200,
      },
    },
    {
      key: 'cancelled',
      title: '演示：代跑 800 米体测',
      body: {
        description: '周四下午体育课，需要按学生卡代跑，仅限同校。',
        location: '上海徐汇 · 操场',
        category: 'OTHER',
        priceCents: 5000,
      },
    },
  ];

  const byKey = {};
  for (const plan of orders) {
    const result = await ensureOrder({ buyerId, title: plan.title, body: plan.body });
    // 发完单先缴发布保证金，订单才会进大厅；种子数据也走这条真实链路。
    const ready = await ensureBuyerDeposit({ orderId: result.order.id, userId: buyerId });
    byKey[plan.key] = ready || result.order;
    if (result.created) stats.orders += 1;
    else stats.skipped += 1;
  }

  // 服务中：缴接单保证金 → 接单 → 开始
  if (byKey.claimed.status === 'OPEN') {
    await claimWithDeposit({ orderId: byKey.claimed.id, userId: runnerId });
    await startOrder({ orderId: byKey.claimed.id, userId: runnerId });
  }

  // 已完成：缴接单保证金 → 接单 → 开始 → 完成 → 双向评价
  if (byKey.done.status === 'OPEN') {
    await claimWithDeposit({ orderId: byKey.done.id, userId: runnerId });
    await startOrder({ orderId: byKey.done.id, userId: runnerId });
    await completeOrder({ orderId: byKey.done.id, userId: buyerId });
  }
  // 上面的 byKey 是创建/读取时的快照，状态要用 store 里的最新值判断。
  const doneOrder = readOrders().orders.find((order) => order.id === byKey.done.id);
  if (doneOrder && doneOrder.status === 'COMPLETED') {
    for (const review of [
      { userId: buyerId, rating: 5, comment: '打印清晰，装订整齐，还提前送到了，下次还找他。' },
      { userId: runnerId, rating: 4, comment: '需求写得很清楚，沟通顺畅。' },
    ]) {
      try {
        await submitReview({ orderId: byKey.done.id, ...review });
        stats.reviews += 1;
      } catch (error) {
        // 已经评价过（orderId + fromId 唯一）时跳过，保证可重复执行。
        if (!/已经评价|重复/.test(String(error && error.message))) throw error;
        stats.skipped += 1;
      }
    }
  }

  // 已取消
  if (byKey.cancelled.status === 'OPEN') {
    await cancelOrder({
      orderId: byKey.cancelled.id,
      userId: buyerId,
      reason: '课程改期，暂时不需要了。',
    });
  }

  // 论坛：一条技术帖 + 一条回复（帖子列表按标题去重）
  const seededThread = (await listThreads({ boardSlug: 'tech', pageSize: 20 })).items.find(
    (thread) => thread.title === '演示帖：第一次用发单平台，怎么确认对方靠不靠谱？'
  );
  let threadId = seededThread && seededThread.id;
  if (!threadId) {
    const thread = await createThread({
      boardSlug: 'tech',
      title: '演示帖：第一次用发单平台，怎么确认对方靠不靠谱？',
      content: '看了信用分和评价还是有点犹豫，大家一般会先私信确认哪些细节？',
      authorId: buyerId,
    });
    threadId = thread.id;
    stats.threads += 1;
  } else {
    stats.skipped += 1;
  }

  const replyExists = readForum().replies.some(
    (reply) => reply.threadId === threadId && reply.authorId === runnerId
  );
  if (!replyExists) {
    await createReply({
      threadId,
      authorId: runnerId,
      content: '先看已完成订单的评价，再私信问清时间、地点和验收标准，最好在订单里写清楚。',
    });
    stats.replies += 1;
  } else {
    stats.skipped += 1;
  }

  // 私信：买家先问一句（已有对话则跳过）
  const conversation = await getMessageThread({ userId: buyerId, peerId: runnerId, markRead: false });
  if (conversation.messages.length === 0) {
    await sendMessage({
      userId: buyerId,
      peerId: runnerId,
      body: '你好，明天下午三点方便取快递吗？',
    });
    await sendMessage({
      userId: runnerId,
      peerId: buyerId,
      body: '可以的，到楼下我提前十分钟给你发消息。',
    });
    stats.messages += 2;
  } else {
    stats.skipped += 1;
  }

  return { buyerId, runnerId };
}

if (!confirmed) {
  console.log('将要写入演示数据（用户 2、订单 5、帖子 1、回复 1、私信 2、评价 2）：');
  console.log(`  AUTH      ${process.env.AUTH_DATA_FILE || 'data/auth.json'}`);
  console.log(`  FORUM     ${process.env.FORUM_DATA_FILE || 'data/forum.json'}`);
  console.log(`  ORDERS    ${process.env.ORDERS_DATA_FILE || 'data/orders.json'}`);
  console.log(`  MESSAGES  ${process.env.MESSAGES_DATA_FILE || 'data/messages.json'}`);
  console.log(`  REVIEWS   ${process.env.REVIEWS_DATA_FILE || 'data/reviews.json'}`);
  console.log(`  RISK      ${process.env.RISK_DATA_FILE || 'data/risk.json'}`);
  console.log(`  SOCIAL    ${process.env.SOCIAL_DATA_FILE || 'data/social.json'}`);
  console.log(`  PAYMENTS  ${process.env.PAYMENTS_DATA_FILE || 'data/payments.json'}`);
  console.log('未做任何修改。确认执行请加 --yes。');
  process.exit(0);
}

try {
  await run();
  console.log('演示数据就绪：');
  console.log(`  账号     demo@example.com / Demo#2026a（买家）`);
  console.log(`           runner@example.com / Demo#2026b（服务商）`);
  console.log(
    `  新增     用户 ${stats.users}、实名 ${stats.realnames}、订单 ${stats.orders}、评价 ${stats.reviews}、帖子 ${stats.threads}、回复 ${stats.replies}、私信 ${stats.messages}`
  );
  console.log(`  跳过     ${stats.skipped} 条已存在的数据`);
} catch (error) {
  console.error('[seed] 写入失败:', error && error.stack ? error.stack : error);
  process.exit(1);
}
