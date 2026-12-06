// src/risk/rules.mjs —— 风控阈值与档位（docs/risk-control.md §0.1 / §1 / §3 / §4）。
//
// 唯一口径：所有数字都从这里取，不要在业务代码里再写死一份。
// 每一项都支持环境变量覆盖，便于测试与线上调参，不重启改不了属于已知限制。

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// 允许小数（测试里会把超时压到 0.0001 小时验证扫单）。
function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const PENALTY_TYPE = {
  // §3 接单方无合理理由主动放弃（限制抢单）
  PROVIDER_RELEASE: 'PROVIDER_RELEASE',
  // §3.7 接单后超时未开始，被系统自动释放（限制抢单）——与主动放弃分开计数
  PROVIDER_NO_START: 'PROVIDER_NO_START',
  // §4.6 接单方跑路 / 拒不交付（限制抢单）
  PROVIDER_BREACH: 'PROVIDER_BREACH',
  // §4 发单方违约（限制发单）
  BUYER_BREACH: 'BUYER_BREACH',
  // §1.4 秒建秒撤预警（限制发单）
  CREATE_REVOKE: 'CREATE_REVOKE',
  // §4.7 发单方「已接单后取消」（限制发单）——与 §4 违约分开计数
  BUYER_CANCEL: 'BUYER_CANCEL',
  // §2.2 刷量复核成立（信用处置，不做时间限制）
  FAKE_REVIEW: 'FAKE_REVIEW',
};

export const SCOPE = {
  CREATE: 'CREATE', // 限制新建发单
  CLAIM: 'CLAIM', // 限制抢单
  CREDIT: 'CREDIT', // 信用处置，无时间限制
};

export const TIER = { HIGH: 'HIGH', NORMAL: 'NORMAL', LOW: 'LOW' };

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// §1 发单频控
export const CREATE_LIMITS = {
  activeOrders: positiveInt(process.env.RISK_ACTIVE_ORDER_LIMIT, 5),
  per30m: positiveInt(process.env.RISK_CREATE_30M_LIMIT, 5),
  perDay: positiveInt(process.env.RISK_CREATE_DAY_LIMIT, 20),
  highBonusActive: positiveInt(process.env.RISK_HIGH_BONUS_ACTIVE, 2),
  highBonus30m: positiveInt(process.env.RISK_HIGH_BONUS_30M, 2),
  highBonusDay: positiveInt(process.env.RISK_HIGH_BONUS_DAY, 5),
  window30m: 30 * MINUTE,
  // §1.4 撤销预警
  revokeWindow: 10 * MINUTE,
  revokeThreshold: positiveInt(process.env.RISK_REVOKE_THRESHOLD, 3),
  revokeLockMs: positiveInt(process.env.RISK_REVOKE_LOCK_MINUTES, 15) * MINUTE,
};

// §3 接单方主动放弃：当日第 3 次 → 2 小时，第 5 次 → 24 小时；高信用延后一档（5 / 7）。
export const RELEASE_LIMITS = {
  shortAt: { [TIER.NORMAL]: 3, [TIER.LOW]: 3, [TIER.HIGH]: 5 },
  longAt: { [TIER.NORMAL]: 5, [TIER.LOW]: 5, [TIER.HIGH]: 7 },
  shortMs: positiveInt(process.env.RISK_RELEASE_SHORT_MINUTES, 120) * MINUTE,
  longMs: positiveInt(process.env.RISK_RELEASE_LONG_MINUTES, 24 * 60) * MINUTE,
};

// §3.6 接单上限：在途 = CLAIMED / IN_PROGRESS（OPEN 不算，已结束的不算）；
// 当日按「每一次抢单」计（含之后放弃/被释放的），不是按订单计。
// 高信用各放宽一档：4 单在途 / 15 单每日（幅度小于发单侧，接单是履约承诺）。
export const CLAIM_LIMITS = {
  activeClaims: positiveInt(process.env.RISK_ACTIVE_CLAIM_LIMIT, 3),
  perDay: positiveInt(process.env.RISK_CLAIM_DAY_LIMIT, 10),
  highBonusActiveClaims: positiveInt(process.env.RISK_HIGH_BONUS_ACTIVE_CLAIMS, 1),
  highBonusClaimDay: positiveInt(process.env.RISK_HIGH_BONUS_CLAIM_DAY, 5),
};

// 在途单最晚会自动释放的时间 = claimedAt + 接单超时。
// 与 orders/service.mjs 的 ORDER_CLAIM_TTL_HOURS 同一个环境变量，改一处即可。
export const CLAIM_TIMEOUT_MS = positiveNumber(process.env.ORDER_CLAIM_TTL_HOURS, 24) * HOUR;

// §3.7 接单后超时未开始（被系统自动释放）：当日第 2 次 → 2 小时，第 4 次 → 24 小时；高信用 3 / 6。
// 阈值比 §3 主动放弃（3 / 5）更严：占着单不开始，发单方连「换人」都做不到。
export const NO_START_LIMITS = {
  shortAt: { [TIER.NORMAL]: 2, [TIER.LOW]: 2, [TIER.HIGH]: 3 },
  longAt: { [TIER.NORMAL]: 4, [TIER.LOW]: 4, [TIER.HIGH]: 6 },
  shortMs: positiveInt(process.env.RISK_NO_START_SHORT_MINUTES, 120) * MINUTE,
  longMs: positiveInt(process.env.RISK_NO_START_LONG_MINUTES, 24 * 60) * MINUTE,
};

// §4.7 发单方「已接单后取消」：当日第 3 次 → 2 小时，第 5 次 → 24 小时；高信用 5 / 7。
// 与 §4 的 BUYER_BREACH（3 次 → 24 小时）分开计数：取消是「未造成损害」，违约是「已造成损害」。
export const BUYER_CANCEL_LIMITS = {
  shortAt: { [TIER.NORMAL]: 3, [TIER.LOW]: 3, [TIER.HIGH]: 5 },
  longAt: { [TIER.NORMAL]: 5, [TIER.LOW]: 5, [TIER.HIGH]: 7 },
  shortMs: positiveInt(process.env.RISK_BUYER_CANCEL_SHORT_MINUTES, 120) * MINUTE,
  longMs: positiveInt(process.env.RISK_BUYER_CANCEL_LONG_MINUTES, 24 * 60) * MINUTE,
};

// 申诉（§3.5 / §4.6）：同一处罚最多 2 次（被驳回也算用掉一次），
// 另加一层进程内频控（1 分钟 3 次 / 1 小时 10 次），防止脚本把后台队列与日志灌满。
export const APPEAL_LIMITS = {
  maxPerPenalty: positiveInt(process.env.RISK_APPEAL_MAX_PER_PENALTY, 2),
  burstWindowMs: positiveInt(process.env.RISK_APPEAL_WINDOW_MINUTES, 1) * MINUTE,
  burstLimit: positiveInt(process.env.RISK_APPEAL_WINDOW_LIMIT, 3),
  sustainedWindowMs: positiveInt(process.env.RISK_APPEAL_HOUR_MINUTES, 60) * MINUTE,
  sustainedLimit: positiveInt(process.env.RISK_APPEAL_HOUR_LIMIT, 10),
};

// §4 发单方违约：当日 3 次 → 标签 + 限制发单 24h；当日二次触发 → 7 天。
export const BREACH_LIMITS = {
  triggerAt: positiveInt(process.env.RISK_BREACH_TRIGGER, 3),
  firstMs: positiveInt(process.env.RISK_BREACH_FIRST_HOURS, 24) * HOUR,
  repeatMs: positiveInt(process.env.RISK_BREACH_REPEAT_DAYS, 7) * DAY,
  // 违约标签展示窗口
  labelDays: positiveInt(process.env.RISK_BREACH_LABEL_DAYS, 30),
};

// §2.2 刷量判定：履约时长低于品类均值的比例阈值；样本量不足不判定。
export const FAKE_REVIEW_LIMITS = {
  ratio: Number(process.env.RISK_FAKE_RATIO) > 0 ? Number(process.env.RISK_FAKE_RATIO) : 0.2,
  minSample: positiveInt(process.env.RISK_FAKE_MIN_SAMPLE, 20),
};

// §2.1 互评计分周期
export const REVIEW_GROUP_MS = positiveInt(process.env.RISK_REVIEW_GROUP_DAYS, 7) * DAY;

// §0.1 信用档位判定
export const CREDIT_TIER = {
  highMinCount: positiveInt(process.env.RISK_HIGH_MIN_COUNT, 10),
  highMinAverage: Number(process.env.RISK_HIGH_MIN_AVERAGE) > 0 ? Number(process.env.RISK_HIGH_MIN_AVERAGE) : 4.5,
  lowMaxAverage: Number(process.env.RISK_LOW_MAX_AVERAGE) > 0 ? Number(process.env.RISK_LOW_MAX_AVERAGE) : 3,
  windowDays: positiveInt(process.env.RISK_TIER_WINDOW_DAYS, 30),
};

// §5 拉黑是否双向生效（默认单向：只拦「被拉黑方抢拉黑方的单」）。
export const BLOCK_BIDIRECTIONAL = String(process.env.BLOCK_BIDIRECTIONAL || '') === '1';

// 自然日键（服务器本地时区），用于「当日清零」口径。
export function dayKeyOf(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
