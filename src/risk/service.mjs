// src/risk/service.mjs —— 风控核心（docs/risk-control.md）。
//
// 只做判定与记账，不碰 HTTP；需要拒绝时抛 HttpError（部分带 retryAfter 秒数）。
//
// 覆盖：
//   §1 发单频控（并发 / 30 分钟 / 单日 / 秒撤预警）
//   §2 信用档位、刷量标记、同 IP 关联报警
//   §3 接单方主动放弃（当日 3 次 → 2h、5 次 → 24h；高信用 5 / 7）
//   §4 发单方违约（当日 3 次 → 标签 + 限发 24h，二次触发 7 天）与接单方违约（3 次 → 限抢 24h）
//   §0.2 处罚记录 + 申诉；§6 风控日志 + 白名单
//
// 口径约定：
//   - 「当日」按服务器本地时区自然日（dayKeyOf），次日自动不再计数；
//   - PENDING（待复核）不计入阈值；每天最多 2 条 PENDING，防止用「申诉」稀释计数；
//   - 白名单只豁免计数与限制，不豁免订单留档与投诉受理。

import { HttpError } from '../auth/http.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { readStore as readMessagesStore } from '../messages/store.mjs';
import { notify, NOTIFY_TYPE } from '../notify/service.mjs';
import { readStore as readOrderStore } from '../orders/store.mjs';
import { readStore as readReviewStore } from '../reviews/store.mjs';
import {
  APPEAL_STATUS,
  FLAG_KIND,
  FLAG_STATUS,
  PENALTY_STATUS,
  mutateStore,
  newId,
  readStore,
} from './store.mjs';
import {
  APPEAL_LIMITS,
  BLOCK_BIDIRECTIONAL,
  BREACH_LIMITS,
  BUYER_CANCEL_LIMITS,
  CLAIM_LIMITS,
  CLAIM_TIMEOUT_MS,
  CREATE_LIMITS,
  CREDIT_TIER,
  FAKE_REVIEW_LIMITS,
  NO_START_LIMITS,
  PENALTY_TYPE,
  RELEASE_LIMITS,
  SCOPE,
  TIER,
  dayKeyOf,
} from './rules.mjs';
import { appealLimiter } from './ratelimit.mjs';

const ACTIVE_ORDER_STATUSES = ['OPEN', 'CLAIMED', 'IN_PROGRESS'];
// 「在途接单」= 已接、尚未开始或正在服务；OPEN 还没接、终态已结束，都不占额度。
const ACTIVE_CLAIM_STATUSES = ['CLAIMED', 'IN_PROGRESS'];
const MAX_PENDING_PER_DAY = 2;

function nowIso(value = Date.now()) {
  return new Date(value).toISOString();
}

function epoch(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function assertUserId(value, label = '用户 id') {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, `${label}不合法`);
  return id;
}

// 限制类错误统一带 retryAfter 秒数，前端据此显示倒计时。
function restrictedError(message, until, extra = {}) {
  const seconds = Math.max(1, Math.ceil((epoch(until) - Date.now()) / 1000));
  const error = new HttpError(403, message);
  error.retryAfter = seconds;
  error.detail = { until, ...extra };
  return error;
}

function quotaError(message, until, extra = {}) {
  const seconds = Math.max(1, Math.ceil((epoch(until) - Date.now()) / 1000));
  const error = new HttpError(429, message);
  error.retryAfter = seconds;
  error.detail = extra;
  return error;
}

// ---------- 基础读取 ----------

export function isAllowlisted(userId, store = readStore()) {
  return store.allowlist.some((item) => item.userId === userId);
}

function countedReviewsOf(userId) {
  return readReviewStore().reviews.filter(
    (review) => review.toId === userId && review.counted !== false && !review.voidedAt
  );
}

// §0.1 信用档位：高信用 = 有效评价 ≥10 且均分 ≥4.5 且窗口期内无处罚；低信用 = 新号 / 均分偏低 / 有处罚。
export function creditTier(userId, { store = readStore(), now = Date.now() } = {}) {
  const reviews = countedReviewsOf(userId);
  const count = reviews.length;
  const average = count ? reviews.reduce((sum, item) => sum + item.rating, 0) / count : null;

  const windowStart = now - CREDIT_TIER.windowDays * 24 * 3600 * 1000;
  const recentPenalty = store.penalties.some(
    (penalty) =>
      penalty.userId === userId &&
      penalty.status === PENALTY_STATUS.ACTIVE &&
      epoch(penalty.at) >= windowStart
  );

  if (recentPenalty) return TIER.LOW;
  if (count >= CREDIT_TIER.highMinCount && average !== null && average >= CREDIT_TIER.highMinAverage) {
    return TIER.HIGH;
  }
  if (count === 0 || (average !== null && average < CREDIT_TIER.lowMaxAverage)) return TIER.LOW;
  return TIER.NORMAL;
}

export function limitsFor(userId, opts = {}) {
  const tier = creditTier(userId, opts);
  const high = tier === TIER.HIGH;
  return {
    tier,
    activeOrders: CREATE_LIMITS.activeOrders + (high ? CREATE_LIMITS.highBonusActive : 0),
    per30m: CREATE_LIMITS.per30m + (high ? CREATE_LIMITS.highBonus30m : 0),
    perDay: CREATE_LIMITS.perDay + (high ? CREATE_LIMITS.highBonusDay : 0),
  };
}

// 当前生效的限制（取最晚到期的一条）。
export function restrictionOf(userId, scope, now = Date.now()) {
  return (
    readStore()
      .penalties.filter(
        (penalty) =>
          penalty.userId === userId &&
          penalty.scope === scope &&
          penalty.status === PENALTY_STATUS.ACTIVE &&
          penalty.until &&
          epoch(penalty.until) > now
      )
      .sort((a, b) => epoch(b.until) - epoch(a.until))[0] || null
  );
}

function countPenalties(store, { userId, type, dayKey, status = null }) {
  return store.penalties.filter(
    (penalty) =>
      penalty.userId === userId &&
      penalty.type === type &&
      penalty.dayKey === dayKey &&
      (status ? penalty.status === status : penalty.status !== PENALTY_STATUS.REVOKED)
  ).length;
}

export function dayCount(userId, type) {
  return countPenalties(readStore(), { userId, type, dayKey: dayKeyOf() });
}

// ---------- §1 发单频控 ----------

export function createQuota(userId, { orders = readOrderStore().orders, now = Date.now() } = {}) {
  const limits = limitsFor(userId);
  const mine = orders.filter((order) => order.buyerId === userId);
  const active = mine.filter((order) => ACTIVE_ORDER_STATUSES.includes(order.status)).length;
  const since30m = now - CREATE_LIMITS.window30m;
  const last30m = mine.filter((order) => epoch(order.createdAt) >= since30m).length;
  const today = mine.filter((order) => dayKeyOf(order.createdAt) === dayKeyOf(now)).length;
  const restriction = restrictionOf(userId, SCOPE.CREATE, now);
  // 接单额度与发单额度同一份返回：发单页只关心发单，接单侧前端与测试从同一处读。
  const claim = claimQuota(userId, { orders, now });

  return {
    tier: limits.tier,
    limits: {
      ...limits,
      activeClaims: claim.limits.activeClaims,
      claimsPerDay: claim.limits.perDay,
    },
    used: {
      activeOrders: active,
      last30m,
      today,
      activeClaims: claim.used.activeClaims,
      claimsToday: claim.used.today,
    },
    remaining: {
      activeOrders: Math.max(limits.activeOrders - active, 0),
      last30m: Math.max(limits.per30m - last30m, 0),
      today: Math.max(limits.perDay - today, 0),
    },
    restrictedUntil: restriction ? restriction.until : null,
    allowlisted: isAllowlisted(userId),
  };
}

// 发单前调用。orders 传入写队列里的同一份数据，避免「检查后、落盘前」被并发绕过。
export function assertCanCreateOrder(userId, { orders, now = Date.now() } = {}) {
  if (isAllowlisted(userId)) return;
  const quota = createQuota(userId, { orders: orders || readOrderStore().orders, now });

  if (quota.restrictedUntil) {
    throw restrictedError(
      `发单权限暂时受限，${new Date(quota.restrictedUntil).toLocaleString('zh-CN')} 后恢复`,
      quota.restrictedUntil,
      { scope: SCOPE.CREATE }
    );
  }
  if (quota.used.activeOrders >= quota.limits.activeOrders) {
    throw quotaError(
      `同时进行的订单最多 ${quota.limits.activeOrders} 单，请先完成或取消已有订单`,
      now + 60 * 1000,
      { field: 'activeOrders', ...quota.used }
    );
  }
  if (quota.used.last30m >= quota.limits.per30m) {
    const oldest = (orders || [])
      .filter((order) => order.buyerId === userId)
      .map((order) => epoch(order.createdAt))
      .filter((at) => at >= now - CREATE_LIMITS.window30m)
      .sort((a, b) => a - b)[0];
    throw quotaError(
      `30 分钟内最多发布 ${quota.limits.per30m} 单，请稍后再试`,
      (oldest || now) + CREATE_LIMITS.window30m,
      { field: 'per30m', ...quota.used }
    );
  }
  if (quota.used.today >= quota.limits.perDay) {
    const nextDay = new Date(now);
    nextDay.setHours(24, 0, 0, 0);
    throw quotaError(`今日发单已达上限 ${quota.limits.perDay} 单，明天再来`, nextDay.getTime(), {
      field: 'perDay',
      ...quota.used,
    });
  }
}

// ---------- §3.6 接单上限 ----------

// 一次抢单的历史记录。新版订单在 claim 时写 claims 数组（放弃/释放都不删），
// 这样「同一单被 A 释放、B 接走」能各算各的一次；老数据没有数组时退回 claimedAt。
function claimEventsOf(order) {
  const list = Array.isArray(order.claims) ? order.claims : [];
  const events = list.filter((item) => item && typeof item.providerId === 'string' && item.at);
  if (events.length) return events;
  if (order.providerId && order.claimedAt) return [{ providerId: order.providerId, at: order.claimedAt }];
  return [];
}

export function claimQuota(userId, { orders = readOrderStore().orders, now = Date.now() } = {}) {
  const tier = creditTier(userId);
  const high = tier === TIER.HIGH;
  const limits = {
    tier,
    activeClaims: CLAIM_LIMITS.activeClaims + (high ? CLAIM_LIMITS.highBonusActiveClaims : 0),
    perDay: CLAIM_LIMITS.perDay + (high ? CLAIM_LIMITS.highBonusClaimDay : 0),
  };

  // 不排除 DELETED：发单方删单不该抹掉接单人当日的抢单次数（删单是发单方的动作）。
  const mine = (orders || []).filter((order) => order && typeof order === 'object');
  const holding = mine.filter(
    (order) => order.providerId === userId && ACTIVE_CLAIM_STATUSES.includes(order.status)
  );
  const today = dayKeyOf(now);
  const claimsToday = mine.reduce((sum, order) => {
    const events = claimEventsOf(order).filter(
      (event) => event.providerId === userId && dayKeyOf(event.at) === today
    );
    return sum + events.length;
  }, 0);

  // 在途超限时给出「最早会自己空出名额」的时间，前端倒计时不会显示一个凭空的 60 秒。
  const soonestFree = holding
    .map((order) => epoch(order.claimedAt || order.updatedAt || order.createdAt) + CLAIM_TIMEOUT_MS)
    .filter((at) => at > now)
    .sort((a, b) => a - b)[0];

  return {
    tier,
    limits,
    used: { activeClaims: holding.length, today: claimsToday },
    remaining: {
      activeClaims: Math.max(limits.activeClaims - holding.length, 0),
      today: Math.max(limits.perDay - claimsToday, 0),
    },
    soonestFreeAt: soonestFree || null,
    allowlisted: isAllowlisted(userId),
  };
}

// 抢单前调用。顺序固定：额度 → 限制 → 拉黑（额度是最常见拒绝，先判省一次拉黑文件读取）。
export function assertCanClaimQuota(userId, { orders, now = Date.now() } = {}) {
  if (isAllowlisted(userId)) return;
  const quota = claimQuota(userId, { orders: orders || readOrderStore().orders, now });

  if (quota.used.activeClaims >= quota.limits.activeClaims) {
    throw quotaError(
      `同时进行的接单最多 ${quota.limits.activeClaims} 单，请先完成或放弃已有订单`,
      quota.soonestFreeAt || now + 60 * 1000,
      { field: 'activeClaims', ...quota.used, limits: quota.limits }
    );
  }
  if (quota.used.today >= quota.limits.perDay) {
    const nextDay = new Date(now);
    nextDay.setHours(24, 0, 0, 0);
    throw quotaError(`今日接单已达上限 ${quota.limits.perDay} 单，明天再来`, nextDay.getTime(), {
      field: 'perDay',
      ...quota.used,
      limits: quota.limits,
    });
  }
}

// §1.4 秒建秒撤预警：10 分钟内「创建后立刻撤销」达到阈值 → 限发 15 分钟。
// 只统计撤单发生在创建后 10 分钟内的单，管理员补发与系统自动关单不计入。
export function recordCancelForRevokeWatch(userId, { order, now = Date.now() } = {}) {
  if (!order || isAllowlisted(userId)) return null;
  const created = epoch(order.createdAt);
  const cancelled = epoch(order.cancelledAt) || now;
  if (!created || cancelled - created > CREATE_LIMITS.revokeWindow) return null;

  const orders = readOrderStore().orders;
  const recentRevokes = orders.filter((item) => {
    if (item.buyerId !== userId) return false;
    if (item.cancelledBy !== 'BUYER') return false;
    const at = epoch(item.cancelledAt);
    return at && now - at <= CREATE_LIMITS.revokeWindow && at - epoch(item.createdAt) <= CREATE_LIMITS.revokeWindow;
  }).length;

  if (recentRevokes < CREATE_LIMITS.revokeThreshold) return null;

  const store = readStore();
  const already = store.penalties.some(
    (penalty) =>
      penalty.userId === userId &&
      penalty.type === PENALTY_TYPE.CREATE_REVOKE &&
      penalty.status === PENALTY_STATUS.ACTIVE &&
      penalty.until &&
      epoch(penalty.until) > now
  );
  if (already) return null;

  return recordPenalty({
    userId,
    type: PENALTY_TYPE.CREATE_REVOKE,
    scope: SCOPE.CREATE,
    until: now + CREATE_LIMITS.revokeLockMs,
    note: `10 分钟内撤销 ${recentRevokes} 单，触发撤销预警`,
    detail: { recentRevokes },
  });
}

// ---------- §0.2 处罚记账 ----------

// 处罚类型 → 通知里给用户看的一句话（面向用户，不暴露内部代号）。
const PENALTY_NOTICE_TEXT = {
  [PENALTY_TYPE.PROVIDER_RELEASE]: '主动放弃接单次数过多',
  [PENALTY_TYPE.PROVIDER_NO_START]: '接单后未按时开始',
  [PENALTY_TYPE.PROVIDER_BREACH]: '被判定拒不交付',
  [PENALTY_TYPE.BUYER_BREACH]: '被判定发单方违约',
  [PENALTY_TYPE.CREATE_REVOKE]: '短时间内频繁撤销发单',
  [PENALTY_TYPE.BUYER_CANCEL]: '已接单后取消次数过多',
  [PENALTY_TYPE.FAKE_REVIEW]: '评价被判定为异常',
};

export function recordPenalty({
  userId,
  type,
  scope,
  until = null,
  orderId = null,
  note = null,
  status = PENALTY_STATUS.ACTIVE,
  source = 'SYSTEM',
  count = null,
  detail = {},
} = {}) {
  const id = assertUserId(userId);
  const task = mutateStore((store) => {
    const created = {
      id: newId('pen'),
      userId: id,
      type,
      scope,
      dayKey: dayKeyOf(),
      orderId,
      at: nowIso(),
      // 入库统一存 ISO 字符串：store 的 normalize 只认字符串，数字会被丢掉。
      until: until ? nowIso(until) : null,
      status,
      note,
      source,
      count,
      appeal: { status: APPEAL_STATUS.NONE, reason: null, at: null, handledBy: null, handledAt: null, note: null },
      appealCount: 0,
      revokedAt: null,
      revokedBy: null,
    };
    store.penalties.push(created);
    store.logs.push({
      id: newId('rlog'),
      at: created.at,
      userId: id,
      rule: type,
      detail: { scope, until, orderId, note, status, ...detail },
    });
    return created;
  });

  // B1-5：只有「有实际限制」的处罚才通知（until 非空）；纯警告不打扰。
  // 通知在 risk 写锁之外写（notify 自己的队列），失败只记日志——处罚已经落盘。
  return task.then(async (penalty) => {
    if (penalty && penalty.until) {
      try {
        await notify({
          userId: penalty.userId,
          type: NOTIFY_TYPE.RISK_NOTICE,
          title: '账号受到限制',
          body: `${PENALTY_NOTICE_TEXT[penalty.type] || '风控规则命中'}，限制至 ${penalty.until.slice(0, 16).replace('T', ' ')}${penalty.note ? `（${penalty.note}）` : ''}`,
          link: '/my-orders',
          mergeKey: penalty.id,
          meta: { penaltyId: penalty.id, scope: penalty.scope, type: penalty.type },
        });
      } catch (error) {
        console.error('[risk] 处罚通知写入失败:', error && error.message ? error.message : error);
      }
    }
    return penalty;
  });
}

export function addLog({ userId, rule, detail = {} } = {}) {
  const id = assertUserId(userId);
  return mutateStore((store) => {
    const entry = { id: newId('rlog'), at: nowIso(), userId: id, rule, detail };
    store.logs.push(entry);
    return entry;
  });
}

// ---------- §3 接单方主动放弃 ----------

// exempt=true 表示「接单人称非自身原因」，先进待复核：不计入阈值，管理员确认后才生效。
export function recordProviderRelease({ userId, orderId, reason = null, exempt = false, now = Date.now() } = {}) {
  if (isAllowlisted(userId)) return null;
  const type = PENALTY_TYPE.PROVIDER_RELEASE;
  const dayKey = dayKeyOf(now);
  const store = readStore();
  const pendingToday = countPenalties(store, { userId, type, dayKey, status: PENALTY_STATUS.PENDING });
  const status = exempt && pendingToday < MAX_PENDING_PER_DAY ? PENALTY_STATUS.PENDING : PENALTY_STATUS.ACTIVE;

  // §0.2 口径：只数 ACTIVE。PENDING 是「待复核」，§3.1 明确不计入阈值，
  // 否则同一天两条待复核就能把第三次主动放弃顶到第 3 档（v18 修复）。
  const prior = countPenalties(store, { userId, type, dayKey, status: PENALTY_STATUS.ACTIVE });
  const next = prior + 1;
  const tier = creditTier(userId, { store, now });
  const longAt = RELEASE_LIMITS.longAt[tier];
  const shortAt = RELEASE_LIMITS.shortAt[tier];

  let until = null;
  let level = 'WARN';
  if (status === PENALTY_STATUS.ACTIVE) {
    if (next >= longAt) {
      until = now + RELEASE_LIMITS.longMs;
      level = 'LONG';
    } else if (next >= shortAt) {
      until = now + RELEASE_LIMITS.shortMs;
      level = 'SHORT';
    }
  }

  return recordPenalty({
    userId,
    type,
    scope: SCOPE.CLAIM,
    until,
    orderId,
    status,
    count: next,
    note:
      status === PENALTY_STATUS.PENDING
        ? `放弃接单（待复核）：${reason || '未填写原因'}`
        : `当日第 ${next} 次主动放弃接单${reason ? `：${reason}` : ''}`,
    detail: { dayCount: next, level, tier },
  });
}

// ---------- §3.7 接单后超时未开始（系统自动释放） ----------

// 「接了不开始」：24 小时一到由扫单释放回大厅，但释放本身不能是免费的，
// 否则「接光大厅 → 挂 24 小时 → 系统放回 → 再接光」可以无限循环（v18 的 V18-3）。
// 与 §3 主动放弃分开计数：前者是「忘了点开始」，后者是「主动放弃」，两种行为不混算。
export function recordProviderNoStart({ userId, orderId = null, claimedAt = null, now = Date.now() } = {}) {
  if (isAllowlisted(userId)) return null;
  const type = PENALTY_TYPE.PROVIDER_NO_START;

  // 幂等：同一次「抢单 → 超时」只记一次。同一张单被 A 挂超时、再被 B 挂超时是两次行为，都要记；
  // 同一人被同一张单挂两次（claim → 超时 → 再 claim → 再超时）也是两次。
  // 因此去重键是「订单 + 用户 + 这次抢单的时间」，不是订单本身。
  const duplicate = readStore().penalties.some((penalty) => {
    if (penalty.type !== type || penalty.orderId !== orderId) return false;
    if (penalty.status === PENALTY_STATUS.REVOKED) return false;
    if (penalty.userId !== userId) return false;
    const recorded = penalty.detail && penalty.detail.claimedAt ? penalty.detail.claimedAt : null;
    return recorded === (claimedAt || null);
  });
  if (duplicate) return null;

  const dayKey = dayKeyOf(now);
  const store = readStore();
  const prior = countPenalties(store, { userId, type, dayKey, status: PENALTY_STATUS.ACTIVE });
  const next = prior + 1;
  const tier = creditTier(userId, { store, now });
  const longAt = NO_START_LIMITS.longAt[tier];
  const shortAt = NO_START_LIMITS.shortAt[tier];

  let until = null;
  let level = 'WARN';
  if (next >= longAt) {
    until = now + NO_START_LIMITS.longMs;
    level = 'LONG';
  } else if (next >= shortAt) {
    until = now + NO_START_LIMITS.shortMs;
    level = 'SHORT';
  }

  const claimedEpoch = epoch(claimedAt);
  const hours = claimedEpoch ? Math.max(1, Math.round((now - claimedEpoch) / 3600000)) : null;

  return recordPenalty({
    userId,
    type,
    scope: SCOPE.CLAIM,
    until,
    orderId,
    count: next,
    note: `当日第 ${next} 次接单后${hours ? ` ${hours} 小时` : ''}未开始，系统自动释放`,
    detail: { dayCount: next, level, tier, claimedAt },
  });
}

// ---------- §4.7 发单方已接单后取消 ----------
// 只统计「已经有人接单」的取消（CLAIMED / IN_PROGRESS）：
// 没人接的单取消只影响自己，OPEN 取消与系统自动关单都不进这里。
// 与 §4 的 BUYER_BREACH 分开计数，避免轻行为触发 24 小时重罚。
export function recordBuyerCancel({ userId, orderId = null, inProgress = false, now = Date.now() } = {}) {
  if (isAllowlisted(userId)) return null;
  const type = PENALTY_TYPE.BUYER_CANCEL;
  const dayKey = dayKeyOf(now);
  const store = readStore();
  const prior = countPenalties(store, { userId, type, dayKey, status: PENALTY_STATUS.ACTIVE });
  const next = prior + 1;
  const tier = creditTier(userId, { store, now });
  const longAt = BUYER_CANCEL_LIMITS.longAt[tier];
  const shortAt = BUYER_CANCEL_LIMITS.shortAt[tier];

  let until = null;
  let level = 'WARN';
  if (next >= longAt) {
    until = now + BUYER_CANCEL_LIMITS.longMs;
    level = 'LONG';
  } else if (next >= shortAt) {
    until = now + BUYER_CANCEL_LIMITS.shortMs;
    level = 'SHORT';
  }

  return recordPenalty({
    userId,
    type,
    scope: SCOPE.CREATE,
    until,
    orderId,
    count: next,
    note: `当日第 ${next} 次${inProgress ? '开始服务后' : '已接单后'}取消订单`,
    detail: { dayCount: next, level, tier, inProgress },
  });
}

// ---------- §4 违约 ----------

// 发单方违约：当日累计到 3 的倍数时触发限制，第一次 24h，当日第二次起 7 天。
export function recordBuyerBreach({ userId, orderId = null, note = null, adminId = null, now = Date.now() } = {}) {
  const type = PENALTY_TYPE.BUYER_BREACH;
  const dayKey = dayKeyOf(now);
  const store = readStore();
  const next = countPenalties(store, { userId, type, dayKey }) + 1;
  const triggers = Math.floor(next / BREACH_LIMITS.triggerAt);
  const repeat = triggers >= 2;

  const until =
    next % BREACH_LIMITS.triggerAt === 0
      ? now + (repeat ? BREACH_LIMITS.repeatMs : BREACH_LIMITS.firstMs)
      : null;

  return recordPenalty({
    userId,
    type,
    scope: SCOPE.CREATE,
    until,
    orderId,
    source: adminId ? 'ADMIN' : 'SYSTEM',
    count: next,
    note: `发单方违约第 ${next} 次${note ? `：${note}` : ''}${repeat ? '（当日二次触发，封禁发单 7 天）' : ''}`,
    detail: { dayCount: next, triggers, repeat, by: adminId },
  }).then((penalty) => ({ penalty, dayCount: next, until, repeat }));
}

// 接单方违约（跑路 / 拒不交付）：当日 3 次 → 限制抢单 24h。
export function recordProviderBreach({ userId, orderId = null, note = null, adminId = null, now = Date.now() } = {}) {
  const type = PENALTY_TYPE.PROVIDER_BREACH;
  const dayKey = dayKeyOf(now);
  const store = readStore();
  const next = countPenalties(store, { userId, type, dayKey }) + 1;
  const until = next % BREACH_LIMITS.triggerAt === 0 ? now + BREACH_LIMITS.firstMs : null;

  return recordPenalty({
    userId,
    type,
    scope: SCOPE.CLAIM,
    until,
    orderId,
    source: adminId ? 'ADMIN' : 'SYSTEM',
    count: next,
    note: `接单方违约第 ${next} 次${note ? `：${note}` : ''}`,
    detail: { dayCount: next, by: adminId },
  }).then((penalty) => ({ penalty, dayCount: next, until }));
}

// 用户主页标签：窗口期内存在生效的发单方违约记录。
export function breachLabel(userId, { now = Date.now() } = {}) {
  const since = now - BREACH_LIMITS.labelDays * 24 * 3600 * 1000;
  const count = readStore().penalties.filter(
    (penalty) =>
      penalty.userId === userId &&
      penalty.type === PENALTY_TYPE.BUYER_BREACH &&
      penalty.status === PENALTY_STATUS.ACTIVE &&
      epoch(penalty.at) >= since
  ).length;
  return { breached: count > 0, count, label: count > 0 ? '近期存在违约记录' : null };
}

// ---------- §5 拉黑联动 ----------

// 抢单拦截：默认单向——被拉黑方不能抢拉黑方的新单；BLOCK_BIDIRECTIONAL=1 时双向生效。
export function claimBlockedBy({ buyerId, providerId } = {}) {
  if (!buyerId || !providerId || buyerId === providerId) return false;
  const blocks = readMessagesStore().blocks;
  const forward = blocks.some((item) => item.userId === buyerId && item.blockedId === providerId);
  if (forward) return true;
  if (!BLOCK_BIDIRECTIONAL) return false;
  return blocks.some((item) => item.userId === providerId && item.blockedId === buyerId);
}

export function assertCanClaim({ buyerId, providerId, orders, now = Date.now() } = {}) {
  // 顺序固定：额度 → 限制 → 拉黑。额度是最常见的拒绝，先判能少读一次拉黑数据。
  assertCanClaimQuota(providerId, { orders, now });

  const restriction = restrictionOf(providerId, SCOPE.CLAIM, now);
  if (restriction) {
    throw restrictedError(
      `接单权限暂时受限，${new Date(restriction.until).toLocaleString('zh-CN')} 后恢复`,
      restriction.until,
      { scope: SCOPE.CLAIM, reason: restriction.note }
    );
  }
  if (claimBlockedBy({ buyerId, providerId })) {
    throw new HttpError(403, '发单方已将你拉黑，无法接这个订单');
  }
}

// 评价拦截：拉黑只对「拉黑之后新建的订单」生效，拉黑前已存在的订单照常评价。
export function reviewBlockedBy({ order, reviewerId } = {}) {
  if (!order || !reviewerId) return false;
  const created = epoch(order.createdAt);
  const blocks = readMessagesStore().blocks;
  const check = (blockerId, blockedId) =>
    blocks.some((item) => {
      if (item.userId !== blockerId || item.blockedId !== blockedId) return false;
      return epoch(item.createdAt) <= created;
    });
  if (check(order.buyerId, reviewerId)) return true;
  if (!BLOCK_BIDIRECTIONAL) return false;
  return check(reviewerId, order.buyerId) || check(order.providerId, reviewerId);
}

// ---------- §2 刷量标记与关联 ----------

export function flagSuspectOrder({ order, orders = readOrderStore().orders, now = Date.now() } = {}) {
  if (!order || order.status !== 'COMPLETED') return null;
  const started = epoch(order.startedAt || order.claimedAt);
  const completed = epoch(order.completedAt);
  if (!started || !completed || completed < started) return null;
  const duration = completed - started;

  const category = order.category || '';
  const samples = orders
    .filter((item) => item.status === 'COMPLETED' && item.id !== order.id)
    .filter((item) => (item.category || '') === category)
    .map((item) => epoch(item.completedAt) - epoch(item.startedAt || item.claimedAt))
    .filter((value) => value > 0);

  if (samples.length < FAKE_REVIEW_LIMITS.minSample) return null;
  const average = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  if (!average || duration >= average * FAKE_REVIEW_LIMITS.ratio) return null;

  return addFlag({
    kind: FLAG_KIND.SUSPECT_FAST,
    orderId: order.id,
    userId: order.providerId || null,
    detail: { duration, average: Math.round(average), samples: samples.length, category },
  });
}

export function addFlag({ kind, orderId = null, userId = null, peerId = null, detail = {} } = {}) {
  return mutateStore((store) => {
    const duplicate = store.flags.find(
      (flag) =>
        flag.kind === kind &&
        flag.status === FLAG_STATUS.PENDING &&
        flag.orderId === orderId &&
        flag.userId === userId &&
        flag.peerId === peerId
    );
    if (duplicate) return duplicate;
    const created = {
      id: newId('flag'),
      kind,
      orderId,
      userId,
      peerId,
      at: nowIso(),
      status: FLAG_STATUS.PENDING,
      note: null,
      handledBy: null,
      handledAt: null,
      detail,
    };
    store.flags.push(created);
    store.logs.push({ id: newId('rlog'), at: created.at, userId: userId || 'system', rule: kind, detail });
    return created;
  });
}

// 同 IP 关联：识别多小号交叉互评，只报警不自动处罚（§2.3）。
export function flagSameIpPair({ reviewerId, targetId, orderId, ip } = {}) {
  if (!ip) return null;
  if (reviewerId === targetId) return null;
  return addFlag({
    kind: FLAG_KIND.SAME_IP,
    orderId,
    userId: reviewerId,
    peerId: targetId,
    detail: { ip },
  });
}

// ---------- 查询 / 申诉 / 后台 ----------

const NOTICE_STATUS = new Set([PENALTY_STATUS.ACTIVE, PENALTY_STATUS.PENDING]);

function publicPenalty(penalty) {
  return {
    id: penalty.id,
    userId: penalty.userId,
    type: penalty.type,
    scope: penalty.scope,
    at: penalty.at,
    until: penalty.until,
    status: penalty.status,
    note: penalty.note,
    orderId: penalty.orderId,
    count: penalty.count,
    appeal: penalty.appeal,
    // 已用掉的申诉次数与剩余次数：前端据此决定按钮文案与是否置灰。
    appealCount: Number.isInteger(penalty.appealCount) ? penalty.appealCount : 0,
    appealLeft: Math.max(APPEAL_LIMITS.maxPerPenalty - (Number.isInteger(penalty.appealCount) ? penalty.appealCount : 0), 0),
    canAppeal:
      NOTICE_STATUS.has(penalty.status) &&
      (!Number.isInteger(penalty.appealCount) || penalty.appealCount < APPEAL_LIMITS.maxPerPenalty) &&
      (!penalty.appeal || penalty.appeal.status === APPEAL_STATUS.NONE || penalty.appeal.status === APPEAL_STATUS.REJECTED),
  };
}

export function myRisk(userId, { now = Date.now() } = {}) {
  const id = assertUserId(userId);
  const store = readStore();
  const mine = store.penalties.filter((penalty) => penalty.userId === id);
  const recent = mine
    .slice()
    .sort((a, b) => epoch(b.at) - epoch(a.at))
    .slice(0, 30)
    .map(publicPenalty);
  const since = now - 7 * 24 * 3600 * 1000;

  return {
    tier: creditTier(id, { store, now }),
    quota: createQuota(id, { now }),
    allowlisted: isAllowlisted(id, store),
    breach: breachLabel(id, { now }),
    restrictions: mine
      .filter(
        (penalty) =>
          penalty.status === PENALTY_STATUS.ACTIVE && penalty.until && epoch(penalty.until) > now
      )
      .map((penalty) => ({ scope: penalty.scope, until: penalty.until, reason: penalty.note })),
    notices: recent.filter((penalty) => epoch(penalty.at) >= since),
  };
}

export function appealPenalty({ penaltyId, userId, reason } = {}) {
  const id = assertUserId(userId, '当前用户 id');
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (Array.from(text).length < 4) throw new HttpError(400, '请填写至少 4 个字的申诉理由');

  // 频控放在读盘之前：重复提交（哪怕最终是 409）也算一次，脚本无法用「先提交再被驳回」刷频。
  // 超限抛 RateLimitError（429 + retryAfter，routes 会写 Retry-After 头）。
  appealLimiter.assertAllowed(id);

  return mutateStore((store) => {
    const penalty = store.penalties.find((item) => item.id === penaltyId);
    if (!penalty) throw new HttpError(404, '处罚记录不存在');
    if (penalty.userId !== id) throw new HttpError(403, '只能申诉自己的处罚记录');
    if (!NOTICE_STATUS.has(penalty.status)) throw new HttpError(409, '该处罚已撤销，无需申诉');
    if (penalty.appeal && penalty.appeal.status === APPEAL_STATUS.PENDING) {
      throw new HttpError(409, '申诉已提交，等待管理员复核');
    }
    if (penalty.appeal && penalty.appeal.status === APPEAL_STATUS.ACCEPTED) {
      throw new HttpError(409, '该处罚已撤销');
    }
    // 次数门槛：驳回后可以再提一次，但同一条处罚累计只给 2 次，
    // 否则「提交 → 驳回」可以无限循环，后台队列与日志会被单个用户灌满。
    const used = Number.isInteger(penalty.appealCount) ? penalty.appealCount : 0;
    if (used >= APPEAL_LIMITS.maxPerPenalty) {
      throw new HttpError(409, `申诉次数已用完（${APPEAL_LIMITS.maxPerPenalty} 次）`);
    }

    penalty.appealCount = used + 1;
    penalty.appeal = {
      status: APPEAL_STATUS.PENDING,
      reason: text.slice(0, 300),
      at: nowIso(),
      handledBy: null,
      handledAt: null,
      note: null,
    };
    store.logs.push({
      id: newId('rlog'),
      at: penalty.appeal.at,
      userId: id,
      rule: 'APPEAL_SUBMIT',
      detail: { penaltyId: penalty.id, type: penalty.type, reason: penalty.appeal.reason, attempt: penalty.appealCount },
    });
    return publicPenalty(penalty);
  });
}

// 后台复核：ACCEPT 撤销该次处罚（限制与标签随状态消失），REJECT 仅记结论。
export function resolveAppeal({ penaltyId, adminId, action, note = null } = {}) {
  const verdict = String(action || '').toUpperCase();
  if (verdict !== 'ACCEPT' && verdict !== 'REJECT') throw new HttpError(400, 'action 只能是 ACCEPT 或 REJECT');

  const task = mutateStore((store) => {
    const penalty = store.penalties.find((item) => item.id === penaltyId);
    if (!penalty) throw new HttpError(404, '处罚记录不存在');
    if (!penalty.appeal || penalty.appeal.status !== APPEAL_STATUS.PENDING) {
      throw new HttpError(409, '该记录没有待处理的申诉');
    }

    penalty.appeal.status = verdict === 'ACCEPT' ? APPEAL_STATUS.ACCEPTED : APPEAL_STATUS.REJECTED;
    penalty.appeal.handledBy = adminId || null;
    penalty.appeal.handledAt = nowIso();
    penalty.appeal.note = typeof note === 'string' ? note.trim().slice(0, 200) : null;

    if (verdict === 'ACCEPT') {
      penalty.status = PENALTY_STATUS.REVOKED;
      penalty.revokedAt = nowIso();
      penalty.revokedBy = adminId || null;
    }

    store.logs.push({
      id: newId('rlog'),
      at: penalty.appeal.handledAt,
      userId: penalty.userId,
      rule: verdict === 'ACCEPT' ? 'APPEAL_ACCEPTED' : 'APPEAL_REJECTED',
      detail: { penaltyId: penalty.id, type: penalty.type, by: adminId, note: penalty.appeal.note },
    });
    return publicPenalty(penalty);
  });

  // B1-5：申诉结果要主动告知，否则用户只能自己回「我的订单」刷新。
  return task.then(async (penalty) => {
    try {
      await notify({
        userId: penalty.userId,
        type: NOTIFY_TYPE.RISK_NOTICE,
        title: verdict === 'ACCEPT' ? '申诉已通过' : '申诉未通过',
        body:
          verdict === 'ACCEPT'
            ? `「${PENALTY_NOTICE_TEXT[penalty.type] || '风控记录'}」已撤销，限制已解除`
            : `「${PENALTY_NOTICE_TEXT[penalty.type] || '风控记录'}」维持原判${penalty.appeal && penalty.appeal.note ? `：${penalty.appeal.note}` : ''}`,
        link: '/my-orders',
        mergeKey: penalty.id,
        meta: { penaltyId: penalty.id, verdict },
      });
    } catch (error) {
      console.error('[risk] 申诉结果通知写入失败:', error && error.message ? error.message : error);
    }
    return penalty;
  });
}

// 管理员直接撤销（不经申诉）。
export function revokePenalty({ penaltyId, adminId, note = null } = {}) {
  return mutateStore((store) => {
    const penalty = store.penalties.find((item) => item.id === penaltyId);
    if (!penalty) throw new HttpError(404, '处罚记录不存在');
    if (penalty.status === PENALTY_STATUS.REVOKED) throw new HttpError(409, '该记录已撤销');
    penalty.status = PENALTY_STATUS.REVOKED;
    penalty.revokedAt = nowIso();
    penalty.revokedBy = adminId || null;
    if (penalty.appeal && penalty.appeal.status === APPEAL_STATUS.PENDING) {
      penalty.appeal.status = APPEAL_STATUS.ACCEPTED;
      penalty.appeal.handledBy = adminId || null;
      penalty.appeal.handledAt = penalty.revokedAt;
      penalty.appeal.note = typeof note === 'string' ? note.trim().slice(0, 200) : null;
    }
    store.logs.push({
      id: newId('rlog'),
      at: penalty.revokedAt,
      userId: penalty.userId,
      rule: 'PENALTY_REVOKED',
      detail: { penaltyId: penalty.id, type: penalty.type, by: adminId, note },
    });
    return publicPenalty(penalty);
  });
}

export function listPenalties({ status = 'ALL', limit = 200 } = {}) {
  const wanted = String(status || 'ALL').toUpperCase();
  const list = readStore().penalties.slice().sort((a, b) => epoch(b.at) - epoch(a.at));
  const filtered = wanted === 'ALL' ? list : list.filter((penalty) => penalty.status === wanted);
  return filtered.slice(0, Math.min(Math.max(Number(limit) || 200, 1), 500)).map(publicPenalty);
}

export function listFlags({ status = 'PENDING' } = {}) {
  const wanted = String(status || 'ALL').toUpperCase();
  return readStore()
    .flags.slice()
    .sort((a, b) => epoch(b.at) - epoch(a.at))
    .filter((flag) => (wanted === 'ALL' ? true : flag.status === wanted))
    .map((flag) => ({ ...flag }));
}

export function resolveFlag({ flagId, adminId, action, note = null } = {}) {
  const verdict = String(action || '').toUpperCase();
  if (verdict !== 'CONFIRM' && verdict !== 'PASS') throw new HttpError(400, 'action 只能是 CONFIRM 或 PASS');

  return mutateStore((store) => {
    const flag = store.flags.find((item) => item.id === flagId);
    if (!flag) throw new HttpError(404, '风控标记不存在');
    if (flag.status !== FLAG_STATUS.PENDING) throw new HttpError(409, '该标记已处理');
    flag.status = verdict === 'CONFIRM' ? FLAG_STATUS.CONFIRMED : FLAG_STATUS.PASSED;
    flag.handledBy = adminId || null;
    flag.handledAt = nowIso();
    flag.note = typeof note === 'string' ? note.trim().slice(0, 200) : null;
    store.logs.push({
      id: newId('rlog'),
      at: flag.handledAt,
      userId: flag.userId || 'system',
      rule: verdict === 'CONFIRM' ? 'FLAG_CONFIRMED' : 'FLAG_PASSED',
      detail: { flagId: flag.id, kind: flag.kind, orderId: flag.orderId, by: adminId, note: flag.note },
    });
    return { ...flag };
  });
}

export function listLogs({ limit = 100 } = {}) {
  return readStore()
    .logs.slice()
    .sort((a, b) => epoch(b.at) - epoch(a.at))
    .slice(0, Math.min(Math.max(Number(limit) || 100, 1), 500));
}

export function listAllowlist() {
  return readStore().allowlist.slice();
}

export function setAllowlist({ userId, note = null, adminId = null, enabled = true } = {}) {
  const id = assertUserId(userId);
  return mutateStore((store) => {
    const before = store.allowlist.length;
    store.allowlist = store.allowlist.filter((item) => item.userId !== id);
    if (enabled) {
      store.allowlist.push({
        userId: id,
        note: typeof note === 'string' ? note.trim().slice(0, 100) || null : null,
        createdAt: nowIso(),
        by: adminId || null,
      });
      store.logs.push({
        id: newId('rlog'),
        at: nowIso(),
        userId: id,
        rule: 'ALLOWLIST_ADD',
        detail: { by: adminId, note },
      });
    } else if (store.allowlist.length !== before) {
      store.logs.push({
        id: newId('rlog'),
        at: nowIso(),
        userId: id,
        rule: 'ALLOWLIST_REMOVE',
        detail: { by: adminId },
      });
    }
    return { userId: id, allowlisted: enabled };
  });
}

// 后台总览用：今日命中数与待处理申诉数。
export function riskSummary() {
  const store = readStore();
  const today = dayKeyOf();
  return {
    penaltiesToday: store.penalties.filter((penalty) => penalty.dayKey === today).length,
    penaltiesActive: store.penalties.filter((penalty) => penalty.status === PENALTY_STATUS.ACTIVE).length,
    pendingAppeals: store.penalties.filter(
      (penalty) => penalty.appeal && penalty.appeal.status === APPEAL_STATUS.PENDING
    ).length,
    pendingFlags: store.flags.filter((flag) => flag.status === FLAG_STATUS.PENDING).length,
    allowlisted: store.allowlist.length,
    logs: store.logs.length,
  };
}

export function userRiskBadges(userId) {
  const id = assertUserId(userId);
  return {
    userId: id,
    tier: creditTier(id),
    breach: breachLabel(id),
    restricted: {
      createUntil: (restrictionOf(id, SCOPE.CREATE) || {}).until || null,
      claimUntil: (restrictionOf(id, SCOPE.CLAIM) || {}).until || null,
    },
  };
}
