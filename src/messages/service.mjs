// src/messages/service.mjs —— 私信业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则：
//   - 只能在两个已注册账号之间聊，不能给自己发；
//   - 会话按「两个人」唯一：谁先发都一样，第二次发直接复用；
//   - 读会话时把「对方发给我的未读」标记为已读；
//   - 正文去首尾空白后 1–1000 字（按字符数，不是字节）。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { mutateStore, newId, readStore } from './store.mjs';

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

function publicMessage(message) {
  return {
    id: message.id,
    fromId: message.fromId,
    toId: message.toId,
    body: message.body,
    createdAt: message.createdAt,
    readAt: message.readAt || null,
  };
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
      return {
        id: conv.id,
        peerId,
        peerName: displayName(users, peerId),
        lastMessage: last
          ? {
              id: last.id,
              body: last.body,
              createdAt: last.createdAt,
              fromMe: last.fromId === me,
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
export async function getThread({ userId, peerId, markRead = true } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const peer = assertUserId(peerId, '对方用户 id');
  if (me === peer) throw new HttpError(400, '不能和自己私信');

  const users = userDirectory();
  if (!users.has(peer)) throw new HttpError(404, '对方账号不存在');

  const store = readStore();
  const conv = findConversation(store, me, peer);
  if (!conv) {
    return { conversationId: null, peer: { id: peer, name: displayName(users, peer) }, messages: [] };
  }

  let messages = messagesOf(store, conv.id);
  const unread = messages.filter((message) => message.toId === me && !message.readAt);

  if (markRead && unread.length > 0) {
    const at = nowIso();
    const marked = await mutateStore((data) => {
      const target = data.conversations.find((item) => item.id === conv.id);
      if (!target) return 0;
      let count = 0;
      for (const message of data.messages) {
        if (message.conversationId === conv.id && message.toId === me && !message.readAt) {
          message.readAt = at;
          count += 1;
        }
      }
      return count;
    });
    if (marked > 0) {
      messages = messages.map((message) =>
        message.toId === me && !message.readAt ? { ...message, readAt: at } : message
      );
    }
  }

  return {
    conversationId: conv.id,
    peer: { id: peer, name: displayName(users, peer) },
    messages: messages.map(publicMessage),
  };
}

export async function sendMessage({ userId, peerId, body } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const peer = assertUserId(peerId, '对方用户 id');
  if (me === peer) throw new HttpError(400, '不能给自己发私信');

  const raw = typeof body === 'string' ? body.trim() : '';
  if (!raw) throw new HttpError(400, '消息内容不能为空');
  if (charLength(raw) > MESSAGE_MAX_CHARS) {
    throw new HttpError(400, `消息不能超过 ${MESSAGE_MAX_CHARS} 个字符`);
  }

  const users = userDirectory();
  if (!users.has(peer)) throw new HttpError(404, '对方账号不存在');

  const result = await mutateStore((store) => {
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
    };
    store.messages.push(message);

    conv.lastMessageAt = now;
    conv.updatedAt = now;
    return message;
  });

  return { message: publicMessage(result), peer: { id: peer, name: displayName(users, peer) } };
}

// 只读地找人：用于「发起私信」，只返回 id 和昵称，不暴露邮箱。
export async function searchUsers({ userId, query = '', limit = 20 } = {}) {
  const me = assertUserId(userId, '当前用户 id');
  const keyword = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const directory = userDirectory();
  const max = Math.min(Math.max(Number(limit) || 20, 1), 50);

  return Array.from(directory.values())
    .filter((user) => user.id !== me)
    .filter((user) => (keyword ? String(user.name || '').toLowerCase().includes(keyword) : true))
    .slice(0, max)
    .map((user) => ({ id: user.id, name: displayName(directory, user.id) }));
}
