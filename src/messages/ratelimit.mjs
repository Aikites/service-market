// src/messages/ratelimit.mjs —— 进程内滑动窗口限流（私信 / 论坛共用）。
//
// 目的：防止脚本或误触在短时间内刷屏。文件存储只支持单实例，
//       因此限流也用单进程内存窗口，重启后计数清零，与数据边界一致。
//
// 规则（按用户维度，跨会话累计）：
//   - 突发：burstWindowMs 内最多 burstLimit 次；
//   - 持续：sustainedWindowMs 内最多 sustainedLimit 次；
// 超限抛 429，并带上建议等待秒数（Retry-After）。

import { HttpError } from '../auth/http.mjs';

export const BURST_WINDOW_MS = 5_000;
export const BURST_LIMIT = 5;
export const SUSTAINED_WINDOW_MS = 60_000;
export const SUSTAINED_LIMIT = 30;

export class RateLimitError extends HttpError {
  constructor(message, retryAfterSeconds) {
    super(429, message);
    this.name = 'RateLimitError';
    this.retryAfter = retryAfterSeconds;
  }
}

function retryAfterSeconds(windowMs, oldest, now) {
  return Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
}

// 进程内 Map 的兜底上限：注册用户再多也只是缓存，不该无限膨胀。
const MAX_TRACKED_KEYS = 5000;

// 生成一个独立的限流器实例：每个业务用自己的 Map，互不占用配额。
// label 用于拼提示语，例如「发帖」「回复」「点赞」「发私信」。
export function createRateLimiter({
  burstWindowMs,
  burstLimit,
  sustainedWindowMs,
  sustainedLimit,
  label = '操作',
} = {}) {
  const hits = new Map();

  // 淘汰过期键：窗口外的记录留着只会让 Map 只增不减，
  // 长时间运行后（尤其是被封禁、注销的账号）会白白吃掉内存。
  function prune(now = Date.now()) {
    for (const [key, list] of hits) {
      const recent = list.filter((stamp) => now - stamp < sustainedWindowMs);
      if (recent.length) hits.set(key, recent);
      else hits.delete(key);
    }
  }

  // 允许则记录一次并返回剩余配额；不允许则抛 RateLimitError。
  function assertAllowed(userId, now = Date.now()) {
    const key = String(userId);
    if (hits.size >= MAX_TRACKED_KEYS) prune(now);

    const recent = (hits.get(key) || []).filter((stamp) => now - stamp < sustainedWindowMs);

    const burst = recent.filter((stamp) => now - stamp < burstWindowMs);
    if (burst.length >= burstLimit) {
      const wait = retryAfterSeconds(burstWindowMs, burst[0], now);
      throw new RateLimitError(`${label}太频繁，请 ${wait} 秒后再试`, wait);
    }

    if (recent.length >= sustainedLimit) {
      const wait = retryAfterSeconds(sustainedWindowMs, recent[0], now);
      throw new RateLimitError(
        `${Math.round(sustainedWindowMs / 60000)} 分钟内最多${label} ${sustainedLimit} 次，请 ${wait} 秒后再试`,
        wait
      );
    }

    recent.push(now);
    hits.set(key, recent);
    return {
      burstLeft: Math.max(0, burstLimit - burst.length - 1),
      sustainedLeft: Math.max(0, sustainedLimit - recent.length),
    };
  }

  function reset() {
    hits.clear();
  }

  return { assertAllowed, reset, prune, size: () => hits.size };
}

// 私信：5 秒 5 条 / 分钟 30 条（保持原有文案与阈值）。
export const sendLimiter = createRateLimiter({
  burstWindowMs: BURST_WINDOW_MS,
  burstLimit: BURST_LIMIT,
  sustainedWindowMs: SUSTAINED_WINDOW_MS,
  sustainedLimit: SUSTAINED_LIMIT,
  label: '发私信',
});

export const assertSendAllowed = sendLimiter.assertAllowed;

// 仅供测试使用：清空私信计数，避免用例之间互相影响。
export function resetRateLimit() {
  sendLimiter.reset();
}
