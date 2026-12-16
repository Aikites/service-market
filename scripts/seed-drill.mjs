#!/usr/bin/env node
// scripts/seed-drill.mjs —— 演习账号与演练数据，可重复执行。
//
// 与 seed.mjs 的分工：
//   seed.mjs       最小演示数据（2 账号 / 5 订单），给新机器一条命令看到「有内容」；
//   seed-drill.mjs 演习专用（6 账号 / 7 订单 / 全状态 + 凭证 + 评价 + 私信 + 论坛），
//                  给验收与对外演示用。两套账号邮箱不重叠，可以同时存在。
//
// 用法：
//   node scripts/seed-drill.mjs --yes                     # 写入当前配置的数据文件
//   node scripts/seed-drill.mjs --yes --data-dir DIR      # 写到指定目录，不碰正式数据
//   node scripts/seed-drill.mjs --yes --reset-password    # 已存在的演习账号重置成文档口令
//
// 幂等：按 email / 订单标题 / 帖子标题去重；状态推进前先读最新状态，重复执行不会重复推进。
// 安全：不加 --yes 只打印计划不落盘；不删除任何已有数据；--reset-password 只作用于本文件
//       的演习账号，不会改到真实用户。
//
// 退出码：0 成功 / 1 数据损坏或写入失败 / 2 用法错误。

import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { checkPasswordPolicy, hashPassword } from '../src/auth/password.mjs';
import { approveRealnameDirect } from '../src/auth/realname.mjs';
import { mutateStore as mutateAuth, readStore as readAuth } from '../src/auth/store.mjs';
import { createReply, createThread, listThreads } from '../src/forum/service.mjs';
import { readStore as readForum } from '../src/forum/store.mjs';
import { getThread as getMessageThread, sendMessage } from '../src/messages/service.mjs';
import {
  addOrderProof,
  cancelOrder,
  completeOrder,
  createOrder,
  startOrder,
} from '../src/orders/service.mjs';
import { readStore as readOrders } from '../src/orders/store.mjs';
import { claimWithDeposit, ensureBuyerDeposit } from './lib/deposits.mjs';
import { submitReview } from '../src/reviews/service.mjs';
import { readStore as readReviews } from '../src/reviews/store.mjs';
import { appearanceOf, updateAppearance } from '../src/profile/service.mjs';
import { saveImage } from '../src/uploads/service.mjs';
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
  console.log('用法: node scripts/seed-drill.mjs --yes [--data-dir <dir>] [--reset-password]');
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
    ['UPLOAD_INDEX_FILE', 'uploads-index.json'],
  ]) {
    process.env[key] = join(dir, file);
  }
  process.env.UPLOAD_DIR = join(dir, 'uploads');
}

if (!process.env.UPLOAD_DIR) process.env.UPLOAD_DIR = 'data/uploads';

const confirmed = hasFlag('--yes');
const resetPassword = hasFlag('--reset-password');
const stats = {
  users: 0,
  reset: 0,
  verified: 0,
  realnames: 0,
  appearances: 0,
  orders: 0,
  proofs: 0,
  reviews: 0,
  threads: 0,
  replies: 0,
  messages: 0,
  skipped: 0,
};

// 演习口令统一一个，方便现场演示；上线对外前应删掉这批账号（见文末提示）。
const DRILL_PASSWORD = 'Drill#2026';

// key 只在脚本内引用；email 决定幂等。
const ACCOUNTS = [
  {
    key: 'buyer1',
    email: '1744590013@qq.com',
    name: '演习买家·林',
    verified: false, // 故意不验证：现场演示「重发验证邮件」能真收到信
    note: '主演示号（真实邮箱，可收验证/找回密码信）',
    realName: '林晏',
    idSeq: '911',
    // 主演示号用一张自定义封面，展示「自己设计的背景」；其余账号用预设主题。
    theme: 'CUSTOM',
    cover: true,
    bio: '白天上班，晚上接单跑腿。浦东一带，两小时能到。',
  },
  { key: 'buyer2', email: 'buyer2@drill.example', name: '演习买家·周', verified: true, realName: '周岚', idSeq: '912', theme: 'sunset', bio: '周末帮人排队、取号、代买，陆家嘴附近。' },
  { key: 'runner1', email: 'runner1@drill.example', name: '演习服务商·陈', verified: true, realName: '陈牧', idSeq: '913', theme: 'ocean', bio: '跑腿五年，熟悉浦东每一条小路。' },
  { key: 'runner2', email: 'runner2@drill.example', name: '演习服务商·吴', verified: true, realName: '吴桐', idSeq: '914', theme: 'forest', bio: '搬家、装卸、代驾，按小时算。' },
  {
    key: 'newbie',
    email: 'newbie@drill.example',
    name: '演习新人·赵',
    verified: false, // 零数据、未验证：演示新人第一次进站的空状态
  },
];

// ---------- 造一张「现场照片」占位图（不依赖任何素材文件）----------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function drillPhoto({ width = 640, height = 420, label = 0 } = {}) {
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const frame = x < 14 || y < 14 || x >= width - 14 || y >= height - 14;
      const band = Math.floor((x + label * 90) / 96) % 2 === 0;
      let rgb;
      if (frame) rgb = [246, 248, 251];
      else if (band) rgb = [214, 226, 240];
      else rgb = [232, 238, 246];
      // 中间压一块深色，看起来像被拍的物体
      if (!frame && x > width * 0.32 && x < width * 0.68 && y > height * 0.3 && y < height * 0.72) {
        rgb = [96, 122, 158];
      }
      const offset = 1 + x * 3;
      row[offset] = rgb[0];
      row[offset + 1] = rgb[1];
      row[offset + 2] = rgb[2];
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// 主页封面：柔和的对角三色渐变 + 暗角，比「占位图」更像一张壁纸。
// 色相按 seed 旋转，不同账号的封面不会撞色。
function coverPhoto({ width = 960, height = 540, seed = 0 } = {}) {
  const hsl = (h, s, l) => {
    const hue = ((h % 360) + 360) % 360 / 360;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p2 = 2 * l - q;
    const channel = (t) => {
      let value = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
      if (value < 1 / 6) return p2 + (q - p2) * 6 * value;
      if (value < 1 / 2) return q;
      if (value < 2 / 3) return p2 + (q - p2) * (2 / 3 - value) * 6;
      return p2;
    };
    return [channel(hue + 1 / 3), channel(hue), channel(hue - 1 / 3)].map((v) => Math.round(v * 255));
  };

  const base = 196 + (seed % 5) * 34;
  const stops = [hsl(base, 0.52, 0.24), hsl(base + 34, 0.48, 0.34), hsl(base + 74, 0.42, 0.46)];
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x += 1) {
      const t = Math.min(0.999, x / width * 0.62 + y / height * 0.38);
      const index = t < 0.5 ? 0 : 1;
      const local = t < 0.5 ? t * 2 : (t - 0.5) * 2;
      const from = stops[index];
      const to = stops[index + 1];
      // 暗角：离中心越远越暗，让封面上的白字更好读
      const dx = x / width - 0.5;
      const dy = y / height - 0.5;
      const vignette = 1 - Math.min(0.34, (dx * dx + dy * dy) * 0.9);
      const offset = 1 + x * 3;
      row[offset] = Math.round((from[0] + (to[0] - from[0]) * local) * vignette);
      row[offset + 1] = Math.round((from[1] + (to[1] - from[1]) * local) * vignette);
      row[offset + 2] = Math.round((from[2] + (to[2] - from[2]) * local) * vignette);
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function uploadPhoto(userId, label) {
  const result = saveImage({ userId, data: drillPhoto({ label }).toString('base64') });
  return result.url;
}

// ---------- 账号 ----------
async function ensureUser(account) {
  const existing = readAuth().users.find((user) => user.email === account.email);
  if (existing) {
    if (resetPassword) {
      const passwordHash = await hashPassword(DRILL_PASSWORD);
      await mutateAuth((data) => {
        const target = data.users.find((user) => user.email === account.email);
        if (!target) return null;
        target.passwordHash = passwordHash;
        target.updatedAt = new Date().toISOString();
        return target;
      });
      stats.reset += 1;
      return { id: existing.id, created: false, reset: true };
    }
    return { id: existing.id, created: false, reset: false };
  }

  const problem = checkPasswordPolicy(DRILL_PASSWORD, account.email);
  if (problem) throw new Error(`口令不符合策略：${problem}`);

  const passwordHash = await hashPassword(DRILL_PASSWORD);
  const now = new Date().toISOString();
  const user = await mutateAuth((data) => {
    const again = data.users.find((item) => item.email === account.email);
    if (again) return again;
    const record = {
      id: `usr_${randomBytes(9).toString('base64url')}`,
      email: account.email,
      name: account.name,
      passwordHash,
      role: 'USER',
      status: 'ACTIVE',
      emailVerifiedAt: account.verified ? now : null,
      createdAt: now,
      updatedAt: now,
    };
    data.users.push(record);
    return record;
  });
  stats.users += 1;
  return { id: user.id, created: true, reset: false };
}

// 演习账号里除新人外都实名通过：v26 起没实名不能发单/接单，种子数据自己也得过关。
// 新人故意不实名——用于演示「发单被拦 → 去实名 → 审核中 → 通过」这条链路。
async function ensureRealname(account, userId) {
  if (!account.realName) return false;
  const user = readAuth().users.find((item) => item.id === userId);
  if (user && user.realname && user.realname.status === 'APPROVED') return false;
  await approveRealnameDirect({
    userId,
    name: account.realName,
    idNumber: makeIdNumber({ birth: '19920405', seq: account.idSeq }),
  });
  stats.realnames += 1;
  return true;
}

// 主页装扮：给演示账号一套能看的皮肤，新账号保持默认（用来对比「没装扮」的样子）。
async function ensureAppearance(account, userId) {
  if (!account.theme) return false;
  const current = appearanceOf(userId);
  const targetTheme = account.cover ? 'CUSTOM' : account.theme;
  if (current.customized && current.theme === targetTheme && current.bio === (account.bio || '')) return false;

  const body = { theme: targetTheme, bio: account.bio || '', overlay: 0.32 };
  if (account.cover) {
    // 用壁纸生成器，别让演示主页顶着一张方框占位图。
    const seed = account.idSeq ? Number(account.idSeq) % 5 : 0;
    body.coverUrl = saveImage({ userId, data: coverPhoto({ seed }).toString('base64') }).url;
  }
  await updateAppearance({ userId, body });
  stats.appearances += 1;
  return true;
}

async function markVerified(userId) {
  const user = readAuth().users.find((item) => item.id === userId);
  if (!user || user.emailVerifiedAt) return false;
  const changed = await mutateAuth((data) => {
    const target = data.users.find((item) => item.id === userId);
    if (!target || target.emailVerifiedAt) return null;
    target.emailVerifiedAt = new Date().toISOString();
    return target;
  });
  if (changed) stats.verified += 1;
  return Boolean(changed);
}

// ---------- 订单 ----------
const ORDER_PLAN = [
  {
    key: 'open-errand',
    buyer: 'buyer1',
    title: '演习：图书馆代取快递送到 3 号楼',
    body: {
      description: '两个小包裹，取件码私信发你，送到 3 号楼 502 门口即可。带一张附图说明包裹长什么样。',
      location: '上海徐汇 · 3 号楼',
      category: 'ERRAND',
      priceCents: 800,
    },
    image: true,
    steps: [],
  },
  {
    key: 'open-tech',
    buyer: 'buyer2',
    title: '演习：宿舍打印机卡纸维修',
    body: {
      description: '惠普 1136 一直卡纸，拆开看过没找到碎纸，希望今晚能修好。',
      location: '上海徐汇 · 6 号楼',
      category: 'TECH',
      priceCents: 4500,
    },
    steps: [],
  },
  {
    key: 'claimed',
    buyer: 'buyer2',
    title: '演习：帮忙搬一个书架到 4 楼',
    body: {
      description: '书架 1.8 米高，需要两个人抬，楼下有电梯但要走 20 米。已接单、还没开始。',
      location: '上海徐汇 · 4 号楼',
      category: 'LIFE',
      priceCents: 6000,
    },
    steps: ['claim:runner1'],
  },
  {
    key: 'in-progress',
    buyer: 'buyer1',
    title: '演习：打印装订毕业论文两本',
    body: {
      description: 'A4 双面打印，胶装两本，封面用学校模板，明早要交。接单人已上传到场凭证。',
      location: '上海徐汇 · 图书馆打印店',
      category: 'PRINT',
      priceCents: 3200,
    },
    steps: ['claim:runner1', 'start:runner1', 'proof:runner1'],
  },
  {
    key: 'done',
    buyer: 'buyer1',
    title: '演习：代买两杯冰美式送到实验楼',
    body: {
      description: '少冰、不加糖，送到实验楼 B 座 302，完成后双方已互评。',
      location: '上海徐汇 · 实验楼 B 座',
      category: 'ERRAND',
      priceCents: 1500,
    },
    steps: ['claim:runner2', 'start:runner2', 'complete:buyer1', 'review'],
  },
  {
    key: 'cancelled',
    buyer: 'buyer2',
    title: '演习：代跑 800 米体测',
    body: {
      description: '周四下午体育课，需要按学生卡代跑，仅限同校。发单后被取消。',
      location: '上海徐汇 · 操场',
      category: 'OTHER',
      priceCents: 5000,
    },
    steps: ['cancel:buyer2'],
  },
  {
    key: 'open-other',
    buyer: 'runner2', // 服务商也能发单：演示角色不互斥
    title: '演习：出手一台闲置显示器（27 寸）',
    body: {
      description: '自用两年，无坏点，附 HDMI 线，校内自提。',
      location: '上海徐汇 · 8 号楼',
      category: 'OTHER',
      priceCents: 38000,
    },
    steps: [],
  },
];

async function ensureOrder({ buyerId, plan }) {
  const existing = readOrders().orders.find(
    (order) => order.title === plan.title && order.status !== 'DELETED'
  );
  if (existing) return { order: existing, created: false };

  const body = { ...plan.body, title: plan.title };
  if (plan.image) {
    body.images = [uploadPhoto(buyerId, 1)];
  }
  const order = await createOrder({ buyerId, body });
  stats.orders += 1;
  return { order, created: true };
}

function currentOrder(orderId) {
  return readOrders().orders.find((order) => order.id === orderId) || null;
}

async function run() {
  const ids = {};
  for (const account of ACCOUNTS) {
    const result = await ensureUser(account);
    ids[account.key] = result.id;
    if (!result.created) stats.skipped += 1;
    if (account.verified) await markVerified(result.id);
    await ensureRealname(account, result.id);
    await ensureAppearance(account, result.id);
  }
  const created = [];
  for (const plan of ORDER_PLAN) {
    const result = await ensureOrder({ buyerId: ids[plan.buyer], plan });
    // 缴发布保证金，订单才会进大厅；否则后面的 claim 步骤会因为状态不是 OPEN 被跳过。
    await ensureBuyerDeposit({ orderId: result.order.id, userId: ids[plan.buyer] });
    created.push({ plan, orderId: result.order.id });
  }

  for (const { plan, orderId } of created) {
    for (const step of plan.steps) {
      const [action, actorKey] = step.split(':');
      const actorId = ids[actorKey] || ids[plan.buyer];
      const snapshot = currentOrder(orderId);
      if (!snapshot) continue;

      if (action === 'claim' && snapshot.status === 'OPEN') {
        await claimWithDeposit({ orderId, userId: actorId });
      } else if (action === 'start' && snapshot.status === 'CLAIMED') {
        await startOrder({ orderId, userId: actorId });
      } else if (action === 'proof') {
        const latest = currentOrder(orderId);
        if (latest && (latest.status === 'CLAIMED' || latest.status === 'IN_PROGRESS')) {
          const proofs = Array.isArray(latest.proofs) ? latest.proofs : [];
          if (proofs.length === 0) {
            await addOrderProof({ orderId, userId: actorId, images: [uploadPhoto(actorId, 2)] });
            stats.proofs += 1;
          }
        }
      } else if (action === 'complete' && snapshot.status === 'IN_PROGRESS') {
        await completeOrder({ orderId, userId: actorId });
      } else if (action === 'cancel' && snapshot.status === 'OPEN') {
        await cancelOrder({ orderId, userId: actorId, reason: '课程改期，暂时不需要了。' });
      } else if (action === 'review') {
        const latest = currentOrder(orderId);
        if (latest && latest.status === 'COMPLETED') {
          const existing = readReviews().reviews.filter((review) => review.orderId === orderId);
          const plans = [
            { userId: latest.buyerId, rating: 5, comment: '送得很快，咖啡没洒，态度也好。' },
            { userId: latest.providerId, rating: 4, comment: '需求写得很清楚，楼下就能取，沟通顺畅。' },
          ];
          for (const review of plans) {
            if (!review.userId) continue;
            if (existing.some((item) => item.fromId === review.userId)) {
              stats.skipped += 1;
              continue;
            }
            try {
              await submitReview({ orderId, ...review });
              stats.reviews += 1;
            } catch (error) {
              if (!/已经评价|重复/.test(String(error && error.message))) throw error;
              stats.skipped += 1;
            }
          }
        }
      }
    }
  }

  // 论坛：两个板块各一帖，各带一条回复
  const threads = [
    {
      boardSlug: 'chat',
      author: 'buyer1',
      title: '演习帖：第一次用发单平台，怎么确认对方靠不靠谱？',
      content: '看了信用分和评价还是有点犹豫，大家一般会先私信确认哪些细节？',
      reply: {
        author: 'runner1',
        content: '先看已完成订单的评价，再私信问清时间、地点和验收标准，最好在订单里写清楚。',
      },
    },
    {
      boardSlug: 'tech',
      author: 'runner2',
      title: '演习帖：上传服务凭证有什么用？',
      content: '接单后拍的现场图会进订单详情，发单方能看到，超时或者扯皮的时候算证据吗？',
      reply: {
        author: 'buyer2',
        content: '算举证材料。完成或取消之后就不能再删了，双方都能回看。',
      },
    },
  ];

  for (const plan of threads) {
    const authorId = ids[plan.author];
    const found = (await listThreads({ boardSlug: plan.boardSlug, pageSize: 50 })).items.find(
      (thread) => thread.title === plan.title
    );
    let threadId = found && found.id;
    if (!threadId) {
      const thread = await createThread({
        boardSlug: plan.boardSlug,
        title: plan.title,
        content: plan.content,
        authorId,
      });
      threadId = thread.id;
      stats.threads += 1;
    } else {
      stats.skipped += 1;
    }

    const replyAuthorId = ids[plan.reply.author];
    const exists = readForum().replies.some(
      (reply) => reply.threadId === threadId && reply.authorId === replyAuthorId
    );
    if (!exists) {
      await createReply({ threadId, authorId: replyAuthorId, content: plan.reply.content });
      stats.replies += 1;
    } else {
      stats.skipped += 1;
    }
  }

  // 私信：买家与接单人一轮对话
  const peerId = ids.runner1;
  const conversation = await getMessageThread({
    userId: ids.buyer1,
    peerId,
    markRead: false,
  });
  if (conversation.messages.length === 0) {
    for (const [from, to, body] of [
      ['buyer1', 'runner1', '你好，明天下午三点方便取快递吗？'],
      ['runner1', 'buyer1', '可以的，到楼下我提前十分钟给你发消息。'],
      ['buyer1', 'runner1', '好，取件码我一会儿发你。'],
    ]) {
      await sendMessage({ userId: ids[from], peerId: ids[to], body });
      stats.messages += 1;
    }
  } else {
    stats.skipped += 1;
  }

  return ids;
}

if (!confirmed) {
  console.log('将要写入演习账号与演练数据：');
  console.log(`  账号 ${ACCOUNTS.length} 个（口令统一 ${DRILL_PASSWORD}）`);
  for (const account of ACCOUNTS) {
    console.log(
      `    ${account.email.padEnd(26)} ${account.name}  ${account.verified ? '邮箱已验证' : '邮箱未验证'}  ` +
        `${account.realName ? '已实名' : '未实名'}  ${account.theme ? (account.cover ? '自定义封面' : account.theme + ' 主题') : '默认皮肤'}`
    );
  }
  console.log(`  订单 ${ORDER_PLAN.length} 笔（待接 3 / 已接单 1 / 服务中 1 / 已完成 1 / 已取消 1）`);
  console.log('  另有：服务凭证 1 张、双向评价 2 条、论坛帖 2 个、回复 2 条、私信 3 条');
  console.log(`  AUTH      ${process.env.AUTH_DATA_FILE || 'data/auth.json'}`);
  console.log(`  ORDERS    ${process.env.ORDERS_DATA_FILE || 'data/orders.json'}`);
  console.log(`  UPLOAD    ${process.env.UPLOAD_DIR}`);
  console.log('未做任何修改。确认执行请加 --yes。');
  process.exit(0);
}

try {
  await run();
  console.log('演习数据就绪：');
  console.log('  账号（口令统一 ' + DRILL_PASSWORD + '）');
  for (const account of ACCOUNTS) {
    console.log(
      `    ${account.email.padEnd(26)} ${account.name}  ${account.verified ? '已验证' : '未验证'}  ` +
        `${account.theme ? (account.cover ? '自定义封面' : account.theme + ' 主题') : '默认皮肤'}`
    );
  }
  console.log(
    `  新增 用户 ${stats.users}、实名 ${stats.realnames}、装扮 ${stats.appearances}、订单 ${stats.orders}、凭证 ${stats.proofs}、评价 ${stats.reviews}、` +
      `帖子 ${stats.threads}、回复 ${stats.replies}、私信 ${stats.messages}`
  );
  if (stats.reset) console.log(`  重置口令 ${stats.reset} 个已存在的演习账号`);
  if (stats.verified) console.log(`  补标记已验证 ${stats.verified} 个`);
  console.log(`  跳过 ${stats.skipped} 条已存在的数据`);
  console.log('  提示：这批账号口令是公开的，正式对外前用管理员后台封禁或删除。');
} catch (error) {
  console.error('[seed-drill] 写入失败:', error && error.stack ? error.stack : error);
  process.exit(1);
}
