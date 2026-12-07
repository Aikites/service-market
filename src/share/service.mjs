// src/share/service.mjs —— 单子与帖子的转发计数（v26）。
//
// 这一版只做「转发出去」：复制链接 / 系统分享都会记一次，计数器是给作者看的反馈。
// 不做站内转发到动态——动态流的定义是「关注的人 + 自己的帖子」，混进转发的单子会把
// 时间线变成别人内容的公告板，要做得先想清楚排序与折叠，放到后面单独做。
//
// 去重：同一操作者（登录用 userId，匿名用 IP）对同一目标 10 分钟内只记一次，
// 刷新页面、连点两下不会把计数刷上去。

import { randomBytes } from 'node:crypto';
import { HttpError } from '../auth/http.mjs';
import { readStore as readOrderStore } from '../orders/store.mjs';
import { THREAD_STATUS, readStore as readForumStore } from '../forum/store.mjs';
import { createRateLimiter } from '../messages/ratelimit.mjs';
import { mutateStore, readStore } from './store.mjs';

export const SHARE_TARGET = Object.freeze({ ORDER: 'ORDER', THREAD: 'THREAD' });
export const SHARE_CHANNEL = Object.freeze({ LINK: 'LINK', COPY: 'COPY', NATIVE: 'NATIVE' });

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const MAX_IDS_PER_QUERY = 50;

// 频控按操作者算：正常用户不会一分钟转发二十次，脚本刷计数会先撞这里。
const shareLimiter = createRateLimiter({
  burstWindowMs: 60 * 1000,
  burstLimit: 20,
  sustainedWindowMs: 10 * 60 * 1000,
  sustainedLimit: 60,
  label: '转发',
});

// 仅供测试使用：清空转发频控计数。
export function resetShareRateLimit() {
  shareLimiter.reset();
}

function assertTargetType(value) {
  const type = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (type !== SHARE_TARGET.ORDER && type !== SHARE_TARGET.THREAD) {
    throw new HttpError(400, 'targetType 只能是 ORDER 或 THREAD');
  }
  return type;
}

function assertTargetId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!ID_RE.test(id)) throw new HttpError(400, '目标 id 不合法');
  return id;
}

function normalizeChannel(value) {
  const channel = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (channel === SHARE_CHANNEL.COPY || channel === SHARE_CHANNEL.NATIVE) return channel;
  return SHARE_CHANNEL.LINK;
}

function nowIso() {
  return new Date().toISOString();
}

// 目标必须真实存在且对外可见：已删除的订单、已删的帖子不允许被转发，
// 否则分享出去的是一条 404 链接，还会把已删除内容的存在性暴露给拿链接的人。
function assertTargetVisible(targetType, targetId) {
  if (targetType === SHARE_TARGET.ORDER) {
    const order = readOrderStore().orders.find((item) => item.id === targetId);
    if (!order || order.status === 'DELETED') throw new HttpError(404, '订单不存在');
    return { path: `/orders/${targetId}` };
  }
  const thread = readForumStore().threads.find((item) => item.id === targetId);
  if (!thread || thread.status !== THREAD_STATUS.PUBLISHED) throw new HttpError(404, '帖子不存在');
  return { path: `/forum/thread/${targetId}` };
}

function countOf(shares, targetType, targetId) {
  let total = 0;
  for (const share of shares) {
    if (share.targetType === targetType && share.targetId === targetId) total += 1;
  }
  return total;
}

export function shareCounts({ targetType, targetIds }) {
  const type = assertTargetType(targetType);
  const ids = (Array.isArray(targetIds) ? targetIds : [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter((id) => ID_RE.test(id))
    .slice(0, MAX_IDS_PER_QUERY);
  const { shares } = readStore();
  const counts = {};
  for (const id of ids) counts[id] = countOf(shares, type, id);
  return counts;
}

export function recordShare({ targetType, targetId, userId = null, ip = null, channel = null }) {
  const type = assertTargetType(targetType);
  const id = assertTargetId(targetId);
  const ch = normalizeChannel(channel);
  const key = userId ? `u:${userId}` : `ip:${ip || 'unknown'}`;

  shareLimiter.assertAllowed(key);

  const { path } = assertTargetVisible(type, id);
  const at = nowIso();

  return mutateStore((data) => {
    const recent = data.shares.find(
      (share) =>
        share.targetType === type &&
        share.targetId === id &&
        (userId ? share.userId === userId : share.ip === (ip || 'unknown')) &&
        Date.parse(share.createdAt) > Date.parse(at) - DEDUPE_WINDOW_MS
    );
    if (recent) {
      return { count: countOf(data.shares, type, id), deduped: true, path };
    }
    data.shares.push({
      id: `shr_${randomBytes(8).toString('base64url')}`,
      targetType: type,
      targetId: id,
      userId: userId || null,
      ip: ip || null,
      channel: ch,
      createdAt: at,
    });
    return { count: countOf(data.shares, type, id), deduped: false, path };
  });
}
