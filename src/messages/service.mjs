// src/messages/service.mjs —— 私信业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则：
//   - 只能在两个已注册账号之间聊，不能给自己发；
//   - 会话按「两个人」唯一：谁先发都一样，第二次发直接复用；
//   - 读会话时把「对方发给我的未读」标记为已读；
//   - 正文去首尾空白后 1–1000 字（按字符数，不是字节）；
//   - 发送前过限流（5 秒 5 条 / 分钟 30 条），超限抛 429；
//   - 任一方拉黑后，双方都不能再发消息（双向静默），但历史记录仍可读；
//   - 私信可附带「自己发布的订单」卡片：只校验归属，不校验订单状态（已取消也能发，
//     订单永久留档，见 docs/risk-control.md §0.3）；卡片按 id 取最新状态渲染；
//   - 举报用户走 src/reports，与本模块的拉黑互补。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { assertClean } from '../moderation/sensitive.mjs';
import { readStore as readOrderStore } from '../orders/store.mjs';
import { createReport } from '../reports/service.mjs';
import { mutateStore, newId, readStore } from './store.mjs';
import { assertSendAllowed } from './ratelimit.mjs';

export const MESSAGE_MAX_CHARS = 1000;

function nowIso() {
  return new Date().toISOString();
}

function charLength(value) {
  return Array.from(value).length;
}

function userDirectory() {
  const directory = new Map();
  try {
    const store = readAuthStore();
    for (const user of store.users || []) directory.set(user.id, user);
  } catch {
    /* 认证文件读失败时只影响昵称显示 */
  }
  return directory;
}

function displayName(users, userId) {
  const user = users.get(userId);
  return user && typeof user.name === 'string' && user.name ? user.name : '已注销用户';
}

function isBanned(users, userId) {
  const user = users ? users.get(userId) : null;
  return Boolean(user && user.status === 'BANNED');
}

function assertUserId(value, label = '用户 id') {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, `${label}不合法`);
  return id;
}

function findConversation(store, a, b) {
  return store.conversations.find(
    (conv) =>
      conv.participants.length === 2 &&
      conv.participants.includes(a) &&
      conv.participants.includes(b)
  );
}

// 拉黑关系：任一方拉黑即视为「不可发送」，返回两个方向便于前端说明。
function blockRelation(store, me, peer) {
  const byMe = store.blocks.some((item) => item.userId === me && item.blockedId === peer);
  const byPeer = store.blocks.some((item) => item.userId === peer && item.blockedId === me);
  return { byMe, byPeer, any: byMe || byPeer };
}

// 时间戳数值化：解析不出来的按 0 处理，避免 NaN 把排序整体打乱。
function toEpoch(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function timeValue(message) {
  return toEpoch(message && message.createdAt);
}

// 严格按「发出先后」升序（早 → 晚）。
// 同一毫秒内的多条消息时间戳完全相同，此时退回写入顺序（数组下标）兜底，
// 保证连续快速发送时 bubble 顺序和实际发送顺序一致。
function chronological(list) {
  return list
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const diff = timeValue(a.message) - timeValue(b.message);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((entry) => entry.message);
}

function messagesOf(store, conversationId) {
  return chronological(store.messages.filter((message) => message.conversationId === conversationId));
}

// 订单卡片：优先用订单当前状态（订单只改状态、不物理删除），
// 万一订单缺失则退回发送时的快照，卡片不至于变成一张空白。
// 卡片快照规则（B1-7）：
//   - 订单还在：按最新状态取标题与金额；
//   - 订单被删除 / 查不到：**不再回退到消息里保存的原始标题与金额**，
//     否则发单方删单后，标题里的手机号、住址仍会通过历史私信泄露给对方。
//     这时候只保留「有这张卡」这一事实，标题统一为脱敏文案，金额置 null。
function orderCardFor(message, orderMap) {
  if (!message.orderId) return null;
  const order = orderMap
    ? orderMap.get(message.orderId)
    : readOrderStore().orders.find((item) => item.id === message.orderId);
  if (!order || order.status === 'DELETED') {
    return {
      id: message.orderId,
      title: order ? '订单已删除' : '订单已归档',
      priceCents: null,
      status: order ? 'DELETED' : null,
      archived: true,
    };
  }
  return {
    id: order.id,
    title: order.title,
    priceCents: order.priceCents,
    status: order.status,
    createdAt: order.createdAt,
    archived: false,
  };
}

function publicMessage(message, orderMap) {
  return {
    id: message.id,
    fromId: message.fromId,
    toId: message.toId,
    body: message.body,
    createdAt: message.createdAt,
    readAt: message.readAt || null,
    order: orderCardFor(message, orderMap),
  };
}

function orderMapOf() {
  return new Map(readOrderStore().orders.map((order) => [order.id, order]));
}

// 会话列表：对方昵称、最后一条、未读数，按最近活跃排序。
export async function listConversations({ userId } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const store = readStore();
  const users = userDirectory();

  const byConversation = new Map();
  for (const message of store.messages) {
    const list = byConversation.get(message.conversationId) || [];
    list.push(message);
    byConversation.set(message.conversationId, list);
  }

  return store.conversations
    .filter((conv) => conv.participants.includes(me))
    .map((conv) => {
      const peerId = conv.participants.find((id) => id !== me) || null;
      const list = chronological(byConversation.get(conv.id) || []);
      const last = list[list.length - 1] || null;
      const unreadCount = list.filter((message) => message.toId === me && !message.readAt).length;
      const blocked = peerId ? blockRelation(store, me, peerId) : { byMe: false, byPeer: false, any: false };
      return {
        id: conv.id,
        peerId,
        peerName: displayName(users, peerId),
        peerBanned: isBanned(users, peerId),
        blockedByMe: blocked.byMe,
        blockedByPeer: blocked.byPeer,
        blocked: blocked.any,
        lastMessage: last
          ? {
              id: last.id,
              body: last.body,
              createdAt: last.createdAt,
              fromMe: last.fromId === me,
              hasOrder: Boolean(last.orderId),
            }
          : null,
        lastMessageAt: conv.lastMessageAt || (last ? last.createdAt : conv.createdAt),
        unreadCount,
      };
    })
    .sort((a, b) => toEpoch(b.lastMessageAt) - toEpoch(a.lastMessageAt));
}

export async function totalUnread({ userId } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const store = readStore();
  return store.messages.filter((message) => message.toId === me && !message.readAt).length;
}

// 打开与某人的会话：默认把对方发来的未读标记为已读。
//
// 分页：一次只返回最近 limit 条（默认 50、上限 200）。翻更早的消息时传 before=<当前最早一条的 createdAt>，
// 返回以它为界的前一页；带 before 时不标记已读，避免"翻历史"把没看过的消息算成已读。
export const THREAD_PAGE_DEFAULT = 50;
export const THREAD_PAGE_MAX = 200;

export async function getThread({ userId, peerId, markRead = true, limit = THREAD_PAGE_DEFAULT, before = null } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const peer = assertUserId(peerId, '对方用户 id');
  if (me === peer) throw new HttpError(400, '不能和自己私信');

  const users = userDirectory();
  if (!users.has(peer)) throw new HttpError(404, '对方账号不存在');

  const peerBanned = isBanned(users, peer);
  const size = Math.min(Math.max(Number(limit) || THREAD_PAGE_DEFAULT, 1), THREAD_PAGE_MAX);
  const beforeAt = typeof before === 'string' && before ? Date.parse(before) : NaN;
  const pagingBack = Number.isFinite(beforeAt);

  const store = readStore();
  const conv = findConversation(store, me, peer);
  const blocked = blockRelation(store, me, peer);
  if (!conv) {
    return {
      conversationId: null,
      peer: { id: peer, name: displayName(users, peer) },
      messages: [],
      hasMore: false,
      oldestAt: null,
      blocked: blocked.any,
      blockedByMe: blocked.byMe,
      blockedByPeer: blocked.byPeer,
      peerBanned,
    };
  }

  let all = messagesOf(store, conv.id);
  const pool = pagingBack ? all.filter((message) => timeValue(message) < beforeAt) : all;
  let page = pool.slice(-size);
  const hasMore = pool.length > page.length;

  // 只在「打开会话」（没传 before）时标记已读，且只标记这一页里的未读。
  if (markRead && !pagingBack) {
    const pageIds = new Set(page.map((message) => message.id));
    const unread = page.filter((message) => message.toId === me && !message.readAt);
    if (unread.length > 0) {
      const at = nowIso();
      const marked = await mutateStore((data) => {
        const target = data.conversations.find((item) => item.id === conv.id);
        if (!target) return 0;
        let count = 0;
        for (const message of data.messages) {
          if (!pageIds.has(message.id)) continue;
          if (message.toId !== me || message.readAt) continue;
          message.readAt = at;
          count += 1;
        }
        return count;
      });
      if (marked > 0) {
        page = page.map((message) =>
          message.toId === me && !message.readAt ? { ...message, readAt: at } : message
        );
      }
    }
  }

  // 只在确实有订单卡片时建一次索引，避免逐条扫全量订单。
  const cardMap = page.some((message) => message.orderId) ? orderMapOf() : null;

  return {
    conversationId: conv.id,
    peer: { id: peer, name: displayName(users, peer) },
    messages: page.map((message) => publicMessage(message, cardMap)),
    hasMore,
    oldestAt: page.length ? page[0].createdAt : null,
    blocked: blocked.any,
    blockedByMe: blocked.byMe,
    blockedByPeer: blocked.byPeer,
    peerBanned,
  };
}

export async function sendMessage({ userId, peerId, body, orderId = null } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const peer = assertUserId(peerId, '对方用户 id');
  if (me === peer) throw new HttpError(400, '不能给自己发私信');

  const raw = typeof body === 'string' ? body.trim() : '';
  if (charLength(raw) > MESSAGE_MAX_CHARS) {
    throw new HttpError(400, `消息不能超过 ${MESSAGE_MAX_CHARS} 个字符`);
  }

  // 附带的订单必须是「我自己发布的」：只校验归属，不看状态。
  let attached = null;
  if (orderId) {
    const wanted = String(orderId).trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(wanted)) throw new HttpError(400, '订单 id 不合法');
    const order = readOrderStore().orders.find((item) => item.id === wanted);
    if (!order || order.status === 'DELETED') throw new HttpError(404, '订单不存在');
    if (order.buyerId !== me) throw new HttpError(403, '只能附上自己发布的订单');
    attached = order;
  }

  if (!raw && !attached) throw new HttpError(400, '消息内容不能为空');
  if (raw) assertClean(raw, '私信内容');

  const users = userDirectory();
  if (!users.has(peer)) throw new HttpError(404, '对方账号不存在');
  if (isBanned(users, peer)) throw new HttpError(403, '对方账号已被封禁，无法发送消息');

  // 拉黑优先于限流：被拉黑后的反复尝试不占用发送配额。
  if (blockRelation(readStore(), me, peer).any) {
    throw new HttpError(403, '你们之间暂时无法发送消息');
  }

  // 限流放在所有校验之后：非法请求不占用配额，也不落库。
  assertSendAllowed(me);

  const result = await mutateStore((store) => {
    // 写队列内再查一次，覆盖「检查后、落盘前」被对方拉黑的竞态。
    if (blockRelation(store, me, peer).any) {
      throw new HttpError(403, '你们之间暂时无法发送消息');
    }
    const now = nowIso();
    let conv = findConversation(store, me, peer);
    if (!conv) {
      conv = {
        id: newId('conv'),
        participants: [me, peer],
        createdAt: now,
        updatedAt: now,
        lastMessageAt: now,
      };
      store.conversations.push(conv);
    }

    const message = {
      id: newId('msg'),
      conversationId: conv.id,
      fromId: me,
      toId: peer,
      body: raw,
      createdAt: now,
      readAt: null,
      orderId: attached ? attached.id : null,
      orderTitle: attached ? attached.title : null,
      orderPriceCents: attached ? attached.priceCents : null,
      orderStatus: attached ? attached.status : null,
    };
    store.messages.push(message);

    conv.lastMessageAt = now;
    conv.updatedAt = now;
    return message;
  });

  return { message: publicMessage(result, orderMapOf()), peer: { id: peer, name: displayName(users, peer) } };
}

// 只读地找人：用于「发起私信」，只返回 id 和昵称，不暴露邮箱。
// 空关键词一律 400：否则一次请求就能把全站用户（含管理员）拉成通讯录。
// 已拉黑（任一方向）、已封禁的账号不出现在结果里，避免把骚扰者再次推到用户面前。
export async function searchUsers({ userId, query = '', limit = 20 } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const keyword = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!keyword) throw new HttpError(400, '请输入搜索关键词');
  const directory = userDirectory();
  const store = readStore();
  const max = Math.min(Math.max(Number(limit) || 20, 1), 50);

  return Array.from(directory.values())
    .filter((user) => user.id !== me)
    .filter((user) => user.status !== 'BANNED')
    .filter((user) => !blockRelation(store, me, user.id).any)
    .filter((user) => String(user.name || '').toLowerCase().includes(keyword))
    .slice(0, max)
    .map((user) => ({ id: user.id, name: displayName(directory, user.id) }));
}

// 拉黑：幂等。拉黑后双方都不能再发送，历史消息仍保留可读。
export async function blockUser({ userId, peerId } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const peer = assertUserId(peerId, '对方用户 id');
  if (me === peer) throw new HttpError(400, '不能拉黑自己');

  const users = userDirectory();
  if (!users.has(peer)) throw new HttpError(404, '对方账号不存在');

  return mutateStore((store) => {
    const existing = store.blocks.find((item) => item.userId === me && item.blockedId === peer);
    if (existing) return { blocked: true, already: true, createdAt: existing.createdAt };
    const block = { userId: me, blockedId: peer, createdAt: nowIso() };
    store.blocks.push(block);
    return { blocked: true, already: false, createdAt: block.createdAt };
  });
}

export async function unblockUser({ userId, peerId } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const peer = assertUserId(peerId, '对方用户 id');

  return mutateStore((store) => {
    const before = store.blocks.length;
    store.blocks = store.blocks.filter((item) => !(item.userId === me && item.blockedId === peer));
    return { blocked: false, removed: store.blocks.length !== before };
  });
}

export async function listBlocked({ userId } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const store = readStore();
  const users = userDirectory();
  return store.blocks
    .filter((item) => item.userId === me)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((item) => ({
      id: item.blockedId,
      name: displayName(users, item.blockedId),
      createdAt: item.createdAt,
    }));
}

// 举报用户（私信骚扰）：落在统一举报表，管理后台可见。
export async function reportUser({ userId, peerId, reason } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const peer = assertUserId(peerId, '对方用户 id');
  if (me === peer) throw new HttpError(400, '不能举报自己');

  const users = userDirectory();
  if (!users.has(peer)) throw new HttpError(404, '对方账号不存在');

  return createReport({
    kind: 'USER',
    targetId: peer,
    reporterId: me,
    reason,
    context: { name: displayName(users, peer) },
  });
}
