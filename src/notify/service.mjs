// src/notify/service.mjs —— 通知中心服务层。
//
// 设计取舍：
//   - 不做「已读回执」以外的状态机，也不做订阅/推送，只保证「事件产生 → 列表可读 → 红点可清」；
//   - 写通知失败绝不影响主流程（接单、回复、评价、处罚都已落盘），调用方一律 try/catch；
//   - 私信不产生通知（私信自己有未读数与轮询，再来一份会出现双份未读互相打架）。

import { HttpError } from '../auth/http.mjs';
import { mutateStore, newId, readStore } from './store.mjs';

export const NOTIFY_TYPE = {
  ORDER_CLAIMED: 'ORDER_CLAIMED', // 我的单被接走
  ORDER_COMPLETED: 'ORDER_COMPLETED', // 我接的单被发单方确认完成
  ORDER_CANCELLED: 'ORDER_CANCELLED', // 我参与的单被取消 / 接单人中途退出
  ORDER_RELEASED: 'ORDER_RELEASED', // 我的单被放回大厅（主动放弃或超时自动释放）
  ORDER_PROOF: 'ORDER_PROOF', // 接单人上传了服务凭证
  FORUM_REPLY: 'FORUM_REPLY', // 帖子收到回复
  REVIEW_RECEIVED: 'REVIEW_RECEIVED', // 收到评价
  RISK_NOTICE: 'RISK_NOTICE', // 风控处罚 / 申诉结果
  ACCOUNT_VERIFIED: 'ACCOUNT_VERIFIED', // 邮箱验证通过
  PASSWORD_CHANGED: 'PASSWORD_CHANGED', // 密码被重置 / 修改
  REALNAME_APPROVED: 'REALNAME_APPROVED', // 实名认证通过
  REALNAME_REJECTED: 'REALNAME_REJECTED', // 实名认证被驳回
  REALNAME_WITHDRAWN: 'REALNAME_WITHDRAWN', // 用户自助撤回实名信息
  ACCOUNT_DELETION: 'ACCOUNT_DELETION', // 注销申请（管理员侧）/ 注销结果（用户侧）
};

// 每用户保留条数上限：单实例文件存储，控制单文件体积比精确归档更重要。
const MAX_PER_USER = (() => {
  const parsed = Number(process.env.NOTIFY_MAX_PER_USER);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 200;
})();

const MAX_LIMIT = 50;

function assertUserId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) throw new HttpError(401, '未登录');
  return id;
}

function publicItem(item) {
  return {
    id: item.id,
    type: item.type,
    title: item.title,
    body: item.body,
    link: item.link,
    createdAt: item.createdAt,
    readAt: item.readAt,
    count: item.count,
    meta: item.meta,
  };
}

// 超过上限时裁掉该用户最旧的记录（已读的优先裁）。
function trimUser(store, userId) {
  const mine = store.items.filter((item) => item.userId === userId);
  if (mine.length <= MAX_PER_USER) return;
  const keep = new Set(
    mine
      .slice()
      .sort((a, b) => {
        // 新 → 旧；时间相同时按 id 兜底，保证结果稳定。
        const diff = String(b.createdAt).localeCompare(String(a.createdAt));
        return diff !== 0 ? diff : String(b.id).localeCompare(String(a.id));
      })
      .slice(0, MAX_PER_USER)
      .map((item) => item.id)
  );
  store.items = store.items.filter((item) => item.userId !== userId || keep.has(item.id));
}

export function notify({ userId, type, title, body, link = null, mergeKey = null, meta = {} } = {}) {
  const id = assertUserId(userId);
  const kind = String(type || '').trim().toUpperCase();
  if (!kind) throw new HttpError(400, '通知类型不能为空');
  const cleanTitle = String(title || '').trim().slice(0, 60);
  if (!cleanTitle) throw new HttpError(400, '通知标题不能为空');
  const cleanBody = String(body || '').trim().slice(0, 300);
  const at = new Date().toISOString();

  return mutateStore((store) => {
    const key = mergeKey ? String(mergeKey) : null;
    // 只有「未读 + 同 type + 同 key」才合并：已读的旧通知不吞新事件。
    const existing = key
      ? store.items.find(
          (item) => item.userId === id && item.type === kind && item.mergeKey === key && item.readAt === null
        )
      : null;

    if (existing) {
      existing.count += 1;
      existing.body = cleanBody;
      existing.title = cleanTitle;
      existing.createdAt = at;
      existing.meta = { ...existing.meta, ...meta };
      return existing;
    }

    const created = {
      id: newId('ntf'),
      userId: id,
      type: kind,
      title: cleanTitle,
      body: cleanBody,
      link: link ? String(link).slice(0, 200) : null,
      createdAt: at,
      readAt: null,
      mergeKey: key,
      count: 1,
      meta: meta && typeof meta === 'object' ? meta : {},
    };
    store.items.push(created);
    trimUser(store, id);
    return created;
  });
}

// before 是 createdAt 游标（倒序），比 offset 稳：新通知插入不会让翻页重复。
export function listNotifications({ userId, limit = 20, before = null } = {}) {
  const id = assertUserId(userId);
  const parsed = Number.parseInt(limit, 10);
  const safeLimit = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 20, 1), MAX_LIMIT);
  const cursor = typeof before === 'string' && before.trim() ? before.trim() : null;

  const all = readStore()
    .items.filter((item) => item.userId === id)
    .sort((a, b) => {
      const diff = String(b.createdAt).localeCompare(String(a.createdAt));
      return diff !== 0 ? diff : String(b.id).localeCompare(String(a.id));
    });
  const filtered = cursor ? all.filter((item) => String(item.createdAt) < cursor) : all;
  const page = filtered.slice(0, safeLimit);

  return {
    items: page.map(publicItem),
    unread: all.filter((item) => !item.readAt).length,
    hasMore: filtered.length > page.length,
  };
}

export function markRead({ userId, ids = null, all = false } = {}) {
  const id = assertUserId(userId);
  const wanted = Array.isArray(ids) ? ids.filter((value) => typeof value === 'string') : [];
  if (all !== true && wanted.length === 0) throw new HttpError(400, '请指定要标记的通知');

  const set = new Set(wanted);
  return mutateStore((store) => {
    const at = new Date().toISOString();
    let changed = 0;
    for (const item of store.items) {
      // 只改自己的：伪造别人的 id 不会产生任何影响。
      if (item.userId !== id) continue;
      if (all !== true && !set.has(item.id)) continue;
      if (item.readAt) continue;
      item.readAt = at;
      changed += 1;
    }
    const unread = store.items.filter((item) => item.userId === id && !item.readAt).length;
    return { changed, unread };
  });
}

export function unreadCount(userId) {
  const id = assertUserId(userId);
  return readStore().items.filter((item) => item.userId === id && !item.readAt).length;
}
