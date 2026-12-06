// src/forum/ratelimit.mjs —— 论坛写操作限流。
//
// 三套独立配额，互不挤占：
//   - 发帖：60 秒 3 篇，1 小时 20 篇；
//   - 回复：60 秒 10 条，1 小时 100 条；
//   - 点赞：60 秒 30 次，1 小时 300 次。
// 阈值偏向「正常用户碰不到、脚本刷不动」，不作为反垃圾的唯一手段。

import { createRateLimiter } from '../messages/ratelimit.mjs';

export const postLimiter = createRateLimiter({
  burstWindowMs: 60_000,
  burstLimit: 3,
  sustainedWindowMs: 60 * 60_000,
  sustainedLimit: 20,
  label: '发帖',
});

export const replyLimiter = createRateLimiter({
  burstWindowMs: 60_000,
  burstLimit: 10,
  sustainedWindowMs: 60 * 60_000,
  sustainedLimit: 100,
  label: '回复',
});

export const likeLimiter = createRateLimiter({
  burstWindowMs: 60_000,
  burstLimit: 30,
  sustainedWindowMs: 60 * 60_000,
  sustainedLimit: 300,
  label: '点赞',
});

export function resetForumRateLimit() {
  postLimiter.reset();
  replyLimiter.reset();
  likeLimiter.reset();
}
