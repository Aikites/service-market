// src/risk/ratelimit.mjs —— 风控写接口的进程内频控。
//
// 只做「脚本刷不动」这一层，不承担业务规则：次数上限在 risk/service.mjs 里按处罚记录算。
// 复用私信那一套滑动窗口，单独一个 Map，不挤占发帖 / 发私信的配额。
//
// 阈值见 rules.mjs 的 APPEAL_LIMITS：1 分钟 3 次、1 小时 10 次。

import { createRateLimiter } from '../messages/ratelimit.mjs';
import { APPEAL_LIMITS } from './rules.mjs';

export const appealLimiter = createRateLimiter({
  burstWindowMs: APPEAL_LIMITS.burstWindowMs,
  burstLimit: APPEAL_LIMITS.burstLimit,
  sustainedWindowMs: APPEAL_LIMITS.sustainedWindowMs,
  sustainedLimit: APPEAL_LIMITS.sustainedLimit,
  label: '提交申诉',
});

// 仅供测试使用：清空计数（服务进程内，其它用例互不影响）。
export function resetRiskRateLimit() {
  appealLimiter.reset();
}
