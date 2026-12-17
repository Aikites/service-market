// src/orders/service.mjs —— 打车式抢单业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则（tasks/T-004.md §4/§5）：
//   - 发单方创建订单，价格固定，不做报价/评分；
//   - 发单与接单都要缴保证金（不低于 10 元）：发单先落 PENDING_DEPOSIT，
//     缴完才进 OPEN 出现在大厅；接单必须先有一笔 PAID 的接单保证金；
//   - 服务商先到先得：条件检查 + JSON store 串行队列，保证只有一个 provider；
//   - 发单方不能接自己的单；未登录由 routes 层拦截；
//   - 状态机 OPEN -> CLAIMED -> IN_PROGRESS -> COMPLETED，OPEN/CLAIMED -> CANCELLED；
//   - 接单人可在 CLAIMED 放弃（回到 OPEN）、在 IN_PROGRESS 中途退出（转 CANCELLED 并记违约）；
//   - 发单方可在 OPEN / CLAIMED / IN_PROGRESS 取消，进行中取消必须填原因；
//   - 惰性超时：OPEN 超过 7 天自动关闭，CLAIMED 超过 24 小时未开始自动释放回 OPEN；
//   - 风控（docs/risk-control.md）：发单频控 / 抢单限制 / 放弃与违约计数 / 刷量标记；
//   - 违约订单只改状态为 BUYER_BREACH / PROVIDER_BREACH 并冻结，禁止物理删除；
//   - 订单与论坛彻底分离：发单/改单/删单都不再读写论坛数据。

import { randomBytes } from 'node:crypto';
import { HttpError } from '../auth/http.mjs';
import { assertRealnameAllowed } from '../auth/realname.mjs';
import { assertEmailVerified } from '../auth/email-gate.mjs';
import { readStore as readAuthStore } from '../auth/store.mjs';
import { notify, NOTIFY_TYPE } from '../notify/service.mjs';
import { CATEGORIES, categoryHint, categoryLabel, inferCategory } from './categories.mjs';
import {
  assertCanClaim,
  assertCanCreateOrder,
  flagSuspectOrder,
  recordBuyerCancel,
  recordCancelForRevokeWatch,
  recordProviderBreach,
  recordProviderNoStart,
  recordProviderRelease,
} from '../risk/service.mjs';
import { assertTransition, isBreach } from './status.mjs';
import { mutateStore, newOrderId, readStore } from './store.mjs';
import { assertOrderId, MAX_ORDER_PROOFS, normalizeOrderImages, validateCreateOrder } from './validation.mjs';
import { reclaimUploads } from '../uploads/reclaim.mjs';
import { readStore as readPaymentsStore } from '../payments/store.mjs';
import {
  DEPOSIT_MIN_CENTS,
  depositEnabled,
  findPaidDeposit,
  findPaymentById,
  normalizeDepositCents,
  settleOrderDeposits,
} from '../payments/service.mjs';

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// 超时阈值可用环境变量覆盖，测试里设小值即可验证扫单逻辑。
const OPEN_TTL_MS = positiveNumber(process.env.ORDER_OPEN_TTL_HOURS, 168) * 60 * 60 * 1000;
const CLAIM_TTL_MS = positiveNumber(process.env.ORDER_CLAIM_TTL_HOURS, 24) * 60 * 60 * 1000;
// 待缴保证金的单不会出现在大厅，也不该无限期挂着：24 小时后自动关闭，让发单方重新发起。
const DEPOSIT_TTL_MS = positiveNumber(process.env.ORDER_DEPOSIT_TTL_HOURS, 24) * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = (() => {
  const parsed = Number(process.env.ORDER_SWEEP_INTERVAL_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 60_000;
})();
const CANCEL_REASON_MAX = 200;

let lastSweepAt = 0;

function nowIso() {
  return new Date().toISOString();
}

// 订单通知统一入口：状态已经落盘，通知写失败只记日志，绝不回滚业务。
// 与 risk 记账同一口径——通知是"附加价值"，不是前置条件。
async function notifyQuietly(payload) {
  try {
    await notify(payload);
  } catch (error) {
    console.error('[orders] 通知写入失败:', error && error.message ? error.message : error);
  }
}

function userDirectory() {
  const directory = new Map();
  try {
    const store = readAuthStore();
    for (const user of store.users || []) directory.set(user.id, user);
  } catch {
    /* 认证文件读失败时只影响昵称显示，不影响订单逻辑 */
  }
  return directory;
}

function displayName(users, userId) {
  if (!userId) return null;
  const user = users.get(userId);
  return user && typeof user.name === 'string' && user.name ? user.name : '用户';
}

// 「可否修改」的唯一判定口径，服务端与页面共用这一个结果。
// 发单方只有在自己发布的、还没被任何人接走的 OPEN 订单上才有编辑权；
// 一旦被接单（providerId 落库或状态离开 OPEN），发单方就不能再单方面
// 改标题/描述/地点/预算/期望时间——否则等于给接单人换了个活儿。
function editLockReason(order) {
  if (order.status === 'DELETED') return '订单已删除，不能再修改';
  if (isBreach(order.status)) return '订单存在违约争议，已冻结';
  if (order.status === 'CANCELLED') return '订单已取消，不能再修改';
  if (order.status === 'COMPLETED') return '订单已完成，不能再修改';
  if (order.providerId || order.status === 'CLAIMED' || order.status === 'IN_PROGRESS') {
    return '已被接单，不能再修改';
  }
  return null;
}

// 写接口专用的守卫：越权 403、状态不符 409，提示里带上接单人昵称。
function assertOrderEditable(order, users, userId) {
  if (order.status === 'DELETED') throw new HttpError(404, '订单不存在');
  if (order.buyerId !== userId) throw new HttpError(403, '只能修改自己发布的订单');

  const lock = editLockReason(order);
  if (!lock) return;

  if (order.providerId) {
    const claimer = displayName(users, order.providerId);
    const who = claimer && claimer !== '用户' ? `「${claimer}」` : '其他用户';
    throw new HttpError(409, `订单已被${who}接单，不能再修改`);
  }
  throw new HttpError(409, lock);
}

// 订单里只存保证金快照（paymentId 是审计线索），状态以 payments 流水为准、写时镜像过来。
// 对外只给"谁缴了多少、现在是什么状态"，paymentId 不给前端——那是内部单号。
function publicDeposit(slot) {
  if (!slot || typeof slot !== 'object') return null;
  // v43：业务状态 REFUNDED 只表示「应退」；渠道资金是否到账看对应流水的 refund.status，
  // 这里只读关联流水补一个只读标记给前端展示（不改变快照本身，也不暴露支付单号）。
  let refundStatus = null;
  let refundManual = false;
  if (slot.paymentId && slot.status === 'REFUNDED') {
    const payment = readPaymentsStore().payments.find((item) => item.id === slot.paymentId);
    if (payment && payment.refund) {
      refundStatus = payment.refund.status || null;
      refundManual = payment.refund.manual === true;
    }
  }
  return {
    amountCents: Number(slot.amountCents) || 0,
    status: typeof slot.status === 'string' ? slot.status : 'UNPAID',
    paidAt: slot.paidAt || null,
    refundedAt: slot.refundedAt || null,
    forfeitedAt: slot.forfeitedAt || null,
    refundStatus,
    refundManual,
  };
}

// 订单对外的统一形状。
// viewerId 传 null 表示匿名访客：此时不下发 buyerId/providerId（以及 lastProviderId），
// 因为"用户 id + 找人"能精确定位并骚扰某个人；昵称足够展示。
// 登录用户仍能看到 id，站内私信、信用徽章都依赖它。
function publicOrder(order, users, { viewerId = null } = {}) {
  const lockReason = editLockReason(order);
  // 老订单没有 category 字段，按标题+描述推断，保证列表里每条都能落进某个分类。
  const category = order.category || inferCategory(order.title, order.description, order.location);
  const anonymous = !viewerId;
  const allProofs = Array.isArray(order.proofs) ? order.proofs : [];
  // 服务凭证往往是门口、门牌、室内照片，不该出现在公开订单页上。
  // 只给发单方、接单人和管理员看；其他人只能看到张数（前端据此提示"仅双方可见"）。
  const viewer = viewerId ? users.get(viewerId) : null;
  const canSeeProofs =
    !anonymous &&
    (viewerId === order.buyerId || viewerId === order.providerId || (viewer && viewer.role === 'ADMIN'));
  return {
    id: order.id,
    // 前端不要自己再推状态，直接看这两个字段。
    editable: lockReason === null,
    lockReason,
    category,
    categoryLabel: categoryLabel(category),
    categoryHint: categoryHint(category),
    buyerId: anonymous ? null : order.buyerId,
    buyerName: displayName(users, order.buyerId),
    providerId: anonymous ? null : order.providerId || null,
    providerName: displayName(users, order.providerId),
    title: order.title,
    description: order.description,
    location: order.location,
    // 发单附图公开（接单人要靠它判断能不能接）；服务凭证只给当事人与管理员。
    images: Array.isArray(order.images) ? order.images : [],
    proofCount: allProofs.length,
    proofs: canSeeProofs
      ? allProofs.map((proof) => ({
          // 老数据没有 id，按 url 删；新数据带 id，前端展示也更稳。
          id: proof.id || null,
          url: proof.url,
          by: proof.by || null,
          byName: displayName(users, proof.by),
          at: proof.at || null,
        }))
      : [],
    priceCents: order.priceCents,
    // 保证金：发单侧金额由发单方在 10 元起自愿多缴，接单侧按最低标准预缴。
    depositRequired: depositEnabled(),
    depositCents: Number(order.depositCents) || DEPOSIT_MIN_CENTS,
    depositMinCents: DEPOSIT_MIN_CENTS,
    buyerDeposit: publicDeposit(order.deposits && order.deposits.buyer),
    providerDeposit: publicDeposit(order.deposits && order.deposits.provider),
    scheduledAt: order.scheduledAt || null,
    status: order.status,
    createdAt: order.createdAt,
    claimedAt: order.claimedAt || null,
    startedAt: order.startedAt || null,
    completedAt: order.completedAt || null,
    cancelledAt: order.cancelledAt || null,
    cancelReason: order.cancelReason || null,
    cancelledBy: order.cancelledBy || null,
    releaseCount: order.releaseCount || 0,
    releasedAt: order.releasedAt || null,
    releaseReason: order.releaseReason || null,
    providerAbandoned: order.providerAbandoned === true,
    buyerCancelledInProgress: order.buyerCancelledInProgress === true,
    autoClosed: order.autoClosed === true,
    autoReleased: order.autoReleased === true,
    // 违约冻结与刷量标记（docs/risk-control.md §4.4 / §2.2）
    frozen: isBreach(order.status),
    buyerBreach: order.status === 'BUYER_BREACH' || order.buyerBreach === true,
    providerBreach: order.status === 'PROVIDER_BREACH' || order.providerBreach === true,
    breachAt: order.breachAt || null,
    breachNote: order.breachNote || null,
    suspectedFake: order.suspectFast === true,
    // 上一任接单人：放弃/被释放后仍然保留，发单方能看到"谁接过又走了"。
    lastProviderId: anonymous ? null : order.lastProviderId || null,
    lastProviderName: displayName(users, order.lastProviderId),
    providerBanned: order.providerBanned === true,
    bannedBuyer: order.bannedBuyer === true,
    updatedAt: order.updatedAt || null,
    deletedAt: order.deletedAt || null,
  };
}

function findOrder(store, orderId) {
  const order = store.orders.find((item) => item.id === orderId);
  if (!order) throw new HttpError(404, '订单不存在');
  return order;
}

// 保证金结算：支付流水是唯一账本，先改流水，再把状态镜像回订单快照。
// 订单状态机已经落盘，所以这里两步都失败也只记日志——不能让退款失败把取消/完成回滚。
async function settleDepositsForOrder(
  orderId,
  { roles = ['BUYER', 'PROVIDER'], forfeitRoles = [], reason = null, paymentId = null, userId = null } = {}
) {
  if (!depositEnabled()) return;
  try {
    const updated = await settleOrderDeposits({ orderId, roles, forfeitRoles, reason, paymentId, userId });
    if (!updated.length) return;
    const byRole = new Map(updated.map((payment) => [payment.role, payment]));
    await mutateStore((store) => {
      const order = store.orders.find((item) => item.id === orderId);
      if (!order || !order.deposits) return;
      for (const [role, payment] of byRole) {
        const slot = order.deposits[role === 'BUYER' ? 'buyer' : 'provider'];
        if (!slot) continue;
        slot.status = payment.status;
        slot.refundedAt = payment.refundedAt || null;
        slot.forfeitedAt = payment.forfeitedAt || null;
      }
    });
  } catch (error) {
    console.error('[orders] 保证金结算失败:', error && error.message ? error.message : error);
  }
}

const SORT_IDS = ['latest', 'price_desc', 'price_asc', 'soon'];
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;

export function isSortId(value) {
  return SORT_IDS.includes(value);
}

// 关键词搜索：标题、描述、地点、发单方昵称、分类名都能命中，
// 这样一个「打印机」既能搜到标题里写了打印机的单，也能搜到分类是「打印文印」的单。
function matchQuery(order, buyerName, needle) {
  if (!needle) return true;
  const haystack = [
    order.title,
    order.description,
    order.location,
    buyerName || '',
    categoryLabel(order.category || inferCategory(order.title, order.description, order.location)),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function timeValue(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortOrders(orders, sort) {
  const list = orders.slice();
  if (sort === 'price_asc') {
    list.sort((a, b) => a.priceCents - b.priceCents || timeValue(b.createdAt) - timeValue(a.createdAt));
    return list;
  }
  if (sort === 'price_desc') {
    list.sort((a, b) => b.priceCents - a.priceCents || timeValue(b.createdAt) - timeValue(a.createdAt));
    return list;
  }
  if (sort === 'soon') {
    // 期望时间最早的排前面；「时间灵活」（没有期望时间）一律沉底，否则会挤满第一屏。
    list.sort((a, b) => {
      const left = a.scheduledAt ? timeValue(a.scheduledAt) : Number.POSITIVE_INFINITY;
      const right = b.scheduledAt ? timeValue(b.scheduledAt) : Number.POSITIVE_INFINITY;
      if (left !== right) return left - right;
      return timeValue(b.createdAt) - timeValue(a.createdAt);
    });
    return list;
  }
  list.sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt));
  return list;
}

function scopeOrders({ status = 'OPEN', buyerId = null, providerId = null }) {
  // 'ALL' 供管理后台取全量（含已删除）；其余按状态过滤。
  const wanted = status === 'ALL' ? null : status || 'OPEN';
  return readStore()
    .orders.filter((order) => (wanted ? order.status === wanted : true))
    .filter((order) => (buyerId ? order.buyerId === buyerId : true))
    .filter((order) => (providerId ? order.providerId === providerId : true));
}

// 惰性扫单：不做定时器，在每次读写订单前按 60 秒节流检查一次。
// 这样单实例、无后台任务也能让过期订单自动消失；重启后第一次访问就会扫。
export async function sweepExpiredOrders({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastSweepAt < SWEEP_INTERVAL_MS) {
    return { changed: 0, closed: 0, released: 0, noStart: 0 };
  }

  const snapshot = readStore().orders;
  const expiredOpen = (order) => {
    if (order.status !== 'OPEN' || order.providerId) return false;
    const created = Date.parse(order.createdAt);
    return Number.isFinite(created) && now - created >= OPEN_TTL_MS;
  };
  const expiredClaim = (order) => {
    if (order.status !== 'CLAIMED' || !order.providerId) return false;
    const claimed = Date.parse(order.claimedAt || order.updatedAt || order.createdAt);
    return Number.isFinite(claimed) && now - claimed >= CLAIM_TTL_MS;
  };
  // 待缴保证金的单没人看得见，也就没人会来"催"它：到点直接关掉。
  const expiredDeposit = (order) => {
    if (order.status !== 'PENDING_DEPOSIT') return false;
    const created = Date.parse(order.createdAt);
    return Number.isFinite(created) && now - created >= DEPOSIT_TTL_MS;
  };
  if (!snapshot.some((order) => expiredOpen(order) || expiredClaim(order) || expiredDeposit(order))) {
    lastSweepAt = now;
    return { changed: 0, closed: 0, released: 0, noStart: 0 };
  }

  lastSweepAt = now;
  const result = await mutateStore((store) => {
    let closed = 0;
    let released = 0;
    const at = nowIso();
    // 待记账的「接单后超时未开始」：不能在 mutator 里写风控库，
    // 否则订单写队列会等风控写队列，反过来又等订单锁（两道锁互等）。
    const noStart = [];
    // 待发的通知同理：通知有自己的写队列，一律攒到锁外发。
    const notices = [];
    // 保证金结算也必须在锁外做（payments 有自己的写队列），这里只记单号。
    const refundBuyer = [];
    const refundProvider = [];

    for (const order of store.orders) {
      if (expiredDeposit(order)) {
        order.status = 'CANCELLED';
        order.cancelledAt = at;
        order.cancelledBy = 'SYSTEM';
        order.cancelReason = '超时未缴纳发布保证金，系统自动关闭';
        order.autoClosed = true;
        order.updatedAt = at;
        closed += 1;
        notices.push({
          userId: order.buyerId,
          type: NOTIFY_TYPE.ORDER_CANCELLED,
          title: '订单已自动关闭',
          body: `「${order.title}」超时未缴纳保证金，已自动关闭；需要的话可以重新发单`,
          link: `/orders/${order.id}`,
          mergeKey: order.id,
          meta: { orderId: order.id },
        });
        continue;
      }
      if (expiredOpen(order)) {
        order.status = 'CANCELLED';
        order.cancelledAt = at;
        order.cancelledBy = 'SYSTEM';
        order.cancelReason = '超时未接单，系统自动关闭';
        order.autoClosed = true;
        order.updatedAt = at;
        closed += 1;
        refundBuyer.push(order.id);
        notices.push({
          userId: order.buyerId,
          type: NOTIFY_TYPE.ORDER_CANCELLED,
          title: '订单已自动关闭',
          body: `「${order.title}」超时没人接单，系统已自动关闭`,
          link: `/orders/${order.id}`,
          mergeKey: order.id,
          meta: { orderId: order.id },
        });
        continue;
      }
      if (expiredClaim(order)) {
        const previousProvider = order.providerId;
        const previousClaimedAt = order.claimedAt;
        // 释放时保留 lastProviderId，方便发单方知道上一个接单人是谁。
        order.lastProviderId = previousProvider;
        order.providerId = null;
        order.status = 'OPEN';
        order.claimedAt = null;
        order.releaseCount = (order.releaseCount || 0) + 1;
        order.releasedAt = at;
        order.autoReleased = true;
        order.autoReleasedAt = at;
        order.updatedAt = at;
        // noStartRecordedAt 记录「哪一次抢单已经记过账」：同一张单被不同人反复接走时，
        // 每次超时都要各记一次，只按订单打一个布尔标记会把后来的人漏掉。
        if (previousProvider && order.noStartRecordedAt !== previousClaimedAt) {
          order.noStartRecordedAt = previousClaimedAt;
          noStart.push({ orderId: order.id, userId: previousProvider, claimedAt: previousClaimedAt });
        }
        notices.push({
          userId: order.buyerId,
          type: NOTIFY_TYPE.ORDER_RELEASED,
          title: '订单已退回大厅',
          body: `「${order.title}」的接单人超时未开始服务，订单已重新放回大厅`,
          link: `/orders/${order.id}`,
          mergeKey: order.id,
          meta: { orderId: order.id },
        });
        released += 1;
        refundProvider.push(order.id);
      }
    }

    return { changed: closed + released, closed, released, noStart, notices, refundBuyer, refundProvider };
  });

  // §3.7 记账放在写锁之外逐个做：风控写失败不影响「已经放回大厅」这个事实，只记服务端日志。
  for (const item of result.noStart) {
    try {
      await recordProviderNoStart({ userId: item.userId, orderId: item.orderId, claimedAt: item.claimedAt });
    } catch (error) {
      console.error('[orders] 自动释放记账失败:', error && error.message ? error.message : error);
    }
  }

  // 超时关闭 / 自动释放都要告诉发单方：单子自己动了，不通知就只能靠反复刷页面。
  for (const item of result.notices || []) {
    await notifyQuietly(item);
  }

  // 保证金跟着单子一起退：超时关闭退发单方，超时未开始退接单人（他还没提供服务，不该被扣）。
  for (const orderId of result.refundBuyer || []) {
    await settleDepositsForOrder(orderId, { roles: ['BUYER'], reason: '订单超时关闭，保证金退回' });
  }
  for (const orderId of result.refundProvider || []) {
    await settleDepositsForOrder(orderId, { roles: ['PROVIDER'], reason: '接单超时未开始，保证金退回' });
  }

  return {
    changed: result.changed,
    closed: result.closed,
    released: result.released,
    noStart: result.noStart.length,
  };
}

export async function listOrders({ status = 'OPEN', buyerId = null, providerId = null, viewerId = null } = {}) {
  await sweepExpiredOrders();
  const users = userDirectory();
  return sortOrders(scopeOrders({ status, buyerId, providerId }), 'latest').map((order) =>
    publicOrder(order, users, { viewerId })
  );
}

// 分页 + 分类 + 关键词搜索。返回 total/hasMore 供前端做「加载更多」。
// facets 是分类计数，按「已应用关键词、未应用分类」的集合统计——
// 这是筛选器的标准行为：点某个分类之前就能看到每个分类有多少单。
export async function searchOrders({
  status = 'OPEN',
  buyerId = null,
  providerId = null,
  category = null,
  q = '',
  sort = 'latest',
  limit = DEFAULT_LIMIT,
  offset = 0,
  viewerId = null,
} = {}) {
  await sweepExpiredOrders();
  const users = userDirectory();
  const needle = String(q || '').trim().slice(0, 60).toLowerCase();

  const scoped = scopeOrders({ status, buyerId, providerId });
  const searched = scoped.filter((order) => matchQuery(order, displayName(users, order.buyerId), needle));

  const facetMap = new Map(CATEGORIES.map((item) => [item.id, 0]));
  for (const order of searched) {
    const id = order.category || inferCategory(order.title, order.description, order.location);
    facetMap.set(id, (facetMap.get(id) || 0) + 1);
  }

  const matched = category ? searched.filter((order) => (order.category || inferCategory(order.title, order.description, order.location)) === category) : searched;

  const sorted = sortOrders(matched, sort);
  const safeLimit = Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const page = sorted.slice(safeOffset, safeOffset + safeLimit);

  return {
    orders: page.map((order) => publicOrder(order, users, { viewerId })),
    total: sorted.length,
    limit: safeLimit,
    offset: safeOffset,
    hasMore: safeOffset + page.length < sorted.length,
    facets: CATEGORIES.map((item) => ({
      id: item.id,
      label: item.label,
      count: facetMap.get(item.id) || 0,
    })),
  };
}

// 「我的订单」：按身份只取自己相关的单，已删除的一律不返回。
// role = 'buyer'（我发布的）/ 'provider'（我接的）。
// 我接的单里也包含「我放弃/被释放」的历史单（providerId 已清空但 lastProviderId 是我），
// 否则放弃接单的人在列表里凭空消失，连自己做过什么都查不到。
export async function listMyOrders({ userId, role = 'buyer' } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();
  const users = userDirectory();
  return readStore()
    .orders.filter((order) => order.status !== 'DELETED')
    .filter((order) =>
      role === 'provider'
        ? order.providerId === userId || order.lastProviderId === userId
        : order.buyerId === userId
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((order) => ({
      ...publicOrder(order, users, { viewerId: userId }),
      relation:
        role === 'provider'
          ? order.providerId === userId
            ? 'ACTIVE'
            : 'RELEASED'
          : 'OWNER',
    }));
}

// includeDeleted 只给管理端用：用户侧看不到已删除订单，后台要能看到完整留档（§0.3）。
export async function getOrder({ orderId, viewerId = null, includeDeleted = false }) {
  const id = assertOrderId(orderId);
  await sweepExpiredOrders();
  const order = findOrder(readStore(), id);
  if (order.status === 'DELETED' && !includeDeleted) throw new HttpError(404, '订单不存在');
  return publicOrder(order, userDirectory(), { viewerId });
}

export async function createOrder({ buyerId, body }) {
  if (typeof buyerId !== 'string' || !buyerId) throw new HttpError(401, '未登录');
  // 实名门禁：没有通过实名认证不能发单（管理员除外，可用 REALNAME_REQUIRED=0 整体关闭）。
  assertRealnameAllowed(buyerId);
  // 邮箱验证门禁：默认关闭，EMAIL_VERIFY_REQUIRED=1 时未验证邮箱不能发单（见 docs/runbook.md §2.6）。
  assertEmailVerified(buyerId);
  const data = validateCreateOrder(body);
  const images = normalizeOrderImages(body && body.images, { userId: buyerId }) || [];
  // 保证金：发单方可以多缴，但不能低于 10 元；金额在建单时就落库，
  // 支付页只按这个数收钱，避免"页面改一下就能少缴"。
  const gated = depositEnabled();
  const depositCents = gated ? normalizeDepositCents(body && body.depositCents) : DEPOSIT_MIN_CENTS;
  await sweepExpiredOrders();
  // 没选分类就按标题/描述推断，保证每条订单都能被分类筛选到。
  const category = data.category || inferCategory(data.title, data.description, data.location);
  const id = newOrderId();
  const now = nowIso();

  return mutateStore((store) => {
    // §1 发单频控：检查与落盘在同一把写锁内，并发提交也绕不过去。
    // 命中时抛 429（带 retryAfter 与当前额度），不会写入任何数据。
    assertCanCreateOrder(buyerId, { orders: store.orders });

    const order = {
      id,
      buyerId,
      providerId: null,
      category,
      title: data.title,
      description: data.description,
      location: data.location,
      priceCents: data.priceCents,
      depositCents,
      // 保证金关闭时不写 deposits：老订单形状保持一致，前端也不用判"有没有这个字段"。
      deposits: gated
        ? {
            buyer: { amountCents: depositCents, paymentId: null, status: 'UNPAID', paidAt: null },
            provider: null,
          }
        : null,
      scheduledAt: data.scheduledAt,
      images,
      proofs: [],
      status: gated ? 'PENDING_DEPOSIT' : 'OPEN',
      createdAt: now,
      claimedAt: null,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      cancelReason: null,
    };
    store.orders.push(order);
    return publicOrder(order, userDirectory(), { viewerId: buyerId });
  });
}

// 发单方「支付完成」后的落库动作：PENDING_DEPOSIT -> OPEN。
// 幂等：同一笔已确认的支付重复调用只返回最新订单，不会重复改状态。
export async function applyBuyerDeposit({ orderId, userId, paymentId }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.buyerId !== userId) throw new HttpError(403, '只有发单方可以缴纳发布保证金');
    const paid = order.deposits && order.deposits.buyer;
    if (order.status === 'OPEN' && paid && paid.status === 'PAID') return order;
    if (order.status !== 'PENDING_DEPOSIT') {
      throw new HttpError(409, '订单当前状态不需要缴纳发布保证金');
    }
    // 以支付流水为准：金额、支付时间都从流水取，不信前端传来的数字。
    const payment = findPaymentById(paymentId);
    if (
      !payment ||
      payment.status !== 'PAID' ||
      payment.orderId !== id ||
      payment.userId !== userId ||
      payment.role !== 'BUYER'
    ) {
      throw new HttpError(409, '支付流水不匹配，请重新支付');
    }
    assertTransition(order.status, 'OPEN');
    order.deposits = order.deposits && typeof order.deposits === 'object' ? order.deposits : { buyer: null, provider: null };
    order.deposits.buyer = {
      amountCents: payment.amountCents,
      paymentId: payment.id,
      status: 'PAID',
      paidAt: payment.paidAt,
      refundedAt: null,
      forfeitedAt: null,
    };
    order.status = 'OPEN';
    order.depositPaidAt = payment.paidAt;
    order.updatedAt = payment.paidAt;
    return order;
  });

  return publicOrder(updated, userDirectory(), { viewerId: userId });
}

export async function claimOrder({ orderId, userId }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  // 接单同样要实名：没实名的人不能接单，也不能靠接单绕过发单的门槛。
  assertRealnameAllowed(userId);
  assertEmailVerified(userId);
  // 订单不存在时直接 404：不能先报「请缴保证金」把人导去支付页，再发现单子没了。
  if (!readStore().orders.some((item) => item.id === id)) throw new HttpError(404, '订单不存在');
  // 接单保证金：没有 PAID 流水一律 402（前端据此把人导到支付页），
  // 校验在写锁之前做——抢单窗口只有毫秒级，先查这笔钱不存在才值得开锁。
  let deposit = null;
  if (depositEnabled()) {
    deposit = findPaidDeposit({ orderId: id, userId, role: 'PROVIDER' });
    if (!deposit) {
      throw new HttpError(402, `接单前需先缴纳接单保证金（不低于 ${DEPOSIT_MIN_CENTS / 100} 元）`);
    }
  }
  await sweepExpiredOrders();

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.buyerId === userId) throw new HttpError(403, '不能接自己的单');
    if (order.status !== 'OPEN' || order.providerId) {
      throw new HttpError(409, '订单已被别人接走');
    }
    // §3.6 / §3 / §5：接单额度、接单限制、拉黑拦截都在写锁内判，顺序为额度 → 限制 → 拉黑。
    // orders 传写队列里同一份数据，并发抢单也绕不过额度。
    assertCanClaim({ buyerId: order.buyerId, providerId: userId, orders: store.orders });
    const at = nowIso();
    order.providerId = userId;
    order.status = 'CLAIMED';
    order.claimedAt = at;
    // 保证金快照：老订单（保证金关闭期建的）没有 deposits 字段，这里补上再写，
    // 保证后续退款/没收都有据可查。
    if (deposit) {
      order.deposits = order.deposits && typeof order.deposits === 'object' ? order.deposits : { buyer: null, provider: null };
      order.deposits.provider = {
        amountCents: deposit.amountCents,
        paymentId: deposit.id,
        status: 'PAID',
        paidAt: deposit.paidAt,
        refundedAt: null,
        forfeitedAt: null,
      };
    }
    // 抢单流水：放弃/被释放后仍然保留，用于「当日接单次数」与「同一单被多次接走」的统计。
    const events = Array.isArray(order.claims) ? order.claims : [];
    order.claims = events.concat({ providerId: userId, at }).slice(-30);
    return order;
  });

  // B1-5：接单成功是发单方最该被提醒的事件——否则只能自己刷页面。
  // 通知写失败只记服务端日志，接单本身已经落盘，不能因为通知失败回滚。
  try {
    await notify({
      userId: updated.buyerId,
      type: NOTIFY_TYPE.ORDER_CLAIMED,
      title: '订单已被接单',
      body: `「${updated.title}」被 ${displayName(userDirectory(), userId)} 接单`,
      link: `/orders/${updated.id}`,
      mergeKey: updated.id,
      meta: { orderId: updated.id },
    });
  } catch (error) {
    console.error('[orders] 接单通知写入失败:', error && error.message ? error.message : error);
  }

  return publicOrder(updated, userDirectory(), { viewerId: userId });
}

async function transition({ orderId, userId, from, to, actor, action }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.status !== from) throw new HttpError(409, `订单当前状态不能${action}`);
    if (actor === 'provider' && order.providerId !== userId) {
      throw new HttpError(403, '只有接单服务商可以操作');
    }
    if (actor === 'buyer' && order.buyerId !== userId) {
      throw new HttpError(403, '只有发单方可以操作');
    }
    assertTransition(order.status, to);
    order.status = to;
    if (to === 'IN_PROGRESS') order.startedAt = nowIso();
    if (to === 'COMPLETED') order.completedAt = nowIso();
    if (to === 'CANCELLED') order.cancelledAt = nowIso();
    return order;
  });

  return updated;
}

export async function startOrder({ orderId, userId }) {
  const order = await transition({
    orderId,
    userId,
    from: 'CLAIMED',
    to: 'IN_PROGRESS',
    actor: 'provider',
    action: '开始服务',
  });
  return publicOrder(order, userDirectory(), { viewerId: userId });
}

// 完成订单后触发 §2.2 刷量判定：履约时长明显低于品类均值时打标记推后台复核。
// 标记失败不能影响「确认完成」本身，因此只记日志、不回滚状态。
export async function completeOrder({ orderId, userId }) {
  const order = await transition({
    orderId,
    userId,
    from: 'IN_PROGRESS',
    to: 'COMPLETED',
    actor: 'buyer',
    action: '确认完成',
  });
  try {
    await flagSuspectOrder({ order, orders: readStore().orders });
  } catch (error) {
    console.error('[orders] 刷量标记失败:', error && error.message ? error.message : error);
  }

  // 订单完成 = 双方都履约，保证金原路退回。
  await settleDepositsForOrder(order.id, { roles: ['BUYER', 'PROVIDER'], reason: '订单已完成，保证金退回' });

  // 完成后最该被提醒的是接单人：不提醒就没人回来互评，评价率上不去。
  if (order.providerId) {
    await notifyQuietly({
      userId: order.providerId,
      type: NOTIFY_TYPE.ORDER_COMPLETED,
      title: '订单已完成',
      body: `「${order.title}」已被发单方确认完成，去和对方互评吧`,
      link: `/orders/${order.id}`,
      mergeKey: order.id,
      meta: { orderId: order.id },
    });
  }

  return publicOrder(order, userDirectory(), { viewerId: userId });
}

export async function cancelOrder({ orderId, userId, reason }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();

  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, CANCEL_REASON_MAX) : '';

  const result = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.buyerId !== userId) throw new HttpError(403, '只有发单方可以取消');
    if (!['PENDING_DEPOSIT', 'OPEN', 'CLAIMED', 'IN_PROGRESS'].includes(order.status)) {
      throw new HttpError(409, '订单当前状态不能取消');
    }
    // 已开始服务的单涉及对方已投入的工作，取消必须说明原因。
    if (order.status === 'IN_PROGRESS' && Array.from(cleanReason).length < 2) {
      throw new HttpError(400, '订单已开始服务，取消时必须填写原因');
    }
    const previousStatus = order.status;
    const wasInProgress = previousStatus === 'IN_PROGRESS';
    assertTransition(order.status, 'CANCELLED');
    order.status = 'CANCELLED';
    order.cancelledAt = nowIso();
    order.cancelledBy = 'BUYER';
    if (wasInProgress) order.buyerCancelledInProgress = true;
    order.cancelReason = cleanReason || null;
    order.updatedAt = order.cancelledAt;
    return { order, previousStatus };
  });
  const updated = result.order;

  // §1.4 秒建秒撤预警：10 分钟内撤单达到阈值时临时限制发单 15 分钟。
  try {
    await recordCancelForRevokeWatch(userId, { order: updated });
  } catch (error) {
    console.error('[orders] 撤销预警记账失败:', error && error.message ? error.message : error);
  }

  // §4.7 已接单后取消：只对 CLAIMED / IN_PROGRESS 留痕，OPEN 取消不罚。
  // 记账失败不影响取消结果（订单状态已落地）。
  if (result.previousStatus !== 'OPEN') {
    try {
      await recordBuyerCancel({
        userId,
        orderId: id,
        inProgress: result.previousStatus === 'IN_PROGRESS',
      });
    } catch (error) {
      console.error('[orders] 取消记账失败:', error && error.message ? error.message : error);
    }
  }

  // 取消即结算：发单方保证金退回；已接单时接单人保证金一并退回（主动取消不是他的错）。
  // 结算失败只记日志，取消已经生效。
  await settleDepositsForOrder(id, { roles: ['BUYER', 'PROVIDER'], reason: '订单已取消，保证金退回' });

  // 已接单后取消，接单人的时间已经投入：必须主动告诉他，否则只能靠刷页面发现单没了。
  if (result.previousStatus !== 'OPEN' && updated.providerId) {
    await notifyQuietly({
      userId: updated.providerId,
      type: NOTIFY_TYPE.ORDER_CANCELLED,
      title: '订单已被发单方取消',
      body: `「${updated.title}」已被发单方取消${updated.cancelReason ? `：${updated.cancelReason}` : ''}`,
      link: `/orders/${updated.id}`,
      mergeKey: updated.id,
      meta: { orderId: updated.id },
    });
  }

  return publicOrder(updated, userDirectory(), { viewerId: userId });
}

// 接单人放弃/退出：
//   CLAIMED     -> 释放回 OPEN，其他人可继续接；
//   IN_PROGRESS -> 转 CANCELLED 并记一次违约（providerAbandoned），发单方可重发。
// 非自身原因的放弃理由码：计入「待复核」，管理员确认后才计入惩罚（§3.1 / §0.4）。
export const EXEMPT_RELEASE_REASONS = ['BUYER_NO_SHOW', 'DESCRIPTION_MISMATCH', 'MUTUAL_CANCEL'];

export async function releaseOrder({ orderId, userId, reason, reasonCode = null }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();

  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, CANCEL_REASON_MAX) : '';
  const code = typeof reasonCode === 'string' ? reasonCode.trim().toUpperCase() : '';
  const exempt = EXEMPT_RELEASE_REASONS.includes(code)? true : false;

  const result = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.status === 'DELETED') throw new HttpError(404, '订单不存在');
    if (!order.providerId || order.providerId !== userId) {
      throw new HttpError(403, '只有接单人可以放弃该订单');
    }

    const at = nowIso();
    if (order.status === 'CLAIMED') {
      order.lastProviderId = order.providerId;
      order.providerId = null;
      order.status = 'OPEN';
      order.claimedAt = null;
      order.releaseCount = (order.releaseCount || 0) + 1;
      order.releasedAt = at;
      order.releaseReason = cleanReason || null;
      order.releaseReasonCode = code || null;
      order.updatedAt = at;
      return { order, phase: 'RELEASE' };
    }

    if (order.status === 'IN_PROGRESS') {
      if (Array.from(cleanReason).length < 2) {
        throw new HttpError(400, '订单已开始服务，退出时必须填写原因');
      }
      order.status = 'CANCELLED';
      order.cancelledAt = at;
      order.cancelledBy = 'PROVIDER';
      order.cancelReason = `接单人中途退出：${cleanReason}`;
      order.providerAbandoned = true;
      order.releaseCount = (order.releaseCount || 0) + 1;
      order.releasedAt = at;
      order.releaseReasonCode = code || null;
      order.updatedAt = at;
      return { order, phase: 'ABANDON' };
    }

    throw new HttpError(409, '订单当前状态不能放弃');
  });

  // §3 / §4.6 记账：CLAIMED 放弃计入「主动放弃」；IN_PROGRESS 退出计入「跑路违约」。
  // 风控写入失败不让本次放弃失败（订单状态已落地），只记服务端日志。
  try {
    if (result.phase === 'RELEASE') {
      await recordProviderRelease({
        userId,
        orderId: id,
        reason: cleanReason || code || null,
        exempt,
      });
    } else {
      await recordProviderBreach({ userId, orderId: id, note: cleanReason || null });
    }
  } catch (error) {
    console.error('[orders] 放弃记账失败:', error && error.message ? error.message : error);
  }

  // 发单方视角：CLAIMED 放弃 → 单回到大厅，还能被别人接；IN_PROGRESS 退出 → 单被关闭，需要重发。
  if (result.phase === 'RELEASE') {
    // 还没开始服务就放弃：接单人保证金退回，单子继续在大厅等下一个接单人。
    await settleDepositsForOrder(id, { roles: ['PROVIDER'], reason: '接单人放弃，保证金退回' });
    await notifyQuietly({
      userId: result.order.buyerId,
      type: NOTIFY_TYPE.ORDER_RELEASED,
      title: '接单人已放弃，订单回到大厅',
      body: `「${result.order.title}」的接单人已放弃，订单重新开放接单`,
      link: `/orders/${result.order.id}`,
      mergeKey: result.order.id,
      meta: { orderId: result.order.id },
    });
  } else {
    // 已经开始服务才跑路：接单人保证金没收，发单方的退回——这是保证金存在的意义。
    await settleDepositsForOrder(id, {
      roles: ['BUYER'],
      forfeitRoles: ['PROVIDER'],
      reason: '接单人中途跑路，其保证金没收',
    });
    await notifyQuietly({
      userId: result.order.buyerId,
      type: NOTIFY_TYPE.ORDER_CANCELLED,
      title: '接单人中途退出',
      body: `「${result.order.title}」的接单人已退出服务，订单已关闭，可以重新发单`,
      link: `/orders/${result.order.id}`,
      mergeKey: result.order.id,
      meta: { orderId: result.order.id },
    });
  }

  return publicOrder(result.order, userDirectory(), { viewerId: userId });
}

// 编辑订单：只有发单方本人、且订单还没被接走（OPEN 且无 providerId）时才能改。
// 被接单后一律 409，连价格改 1 分都不行。
export async function updateOrder({ orderId, userId, body }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();
  const source = body && typeof body === 'object' ? body : {};

  let removedImages = [];
  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    assertOrderEditable(order, userDirectory(), userId);
    const beforeImages = Array.isArray(order.images) ? order.images.slice() : [];

    const data = validateCreateOrder({
      title: source.title === undefined ? order.title : source.title,
      description: source.description === undefined ? order.description : source.description,
      location: source.location === undefined ? order.location : source.location,
      // 编辑时没传分类就保留原分类；老订单没有分类字段时传空，下面由推断兜底。
      category: source.category === undefined ? order.category || '' : source.category,
      priceCents: source.priceCents === undefined ? order.priceCents : source.priceCents,
      // 只有显式传了期望时间才重新校验，避免旧单的时间过期后连标题都改不了。
      scheduledAt: source.scheduledAt === undefined ? '' : source.scheduledAt,
    });

    order.title = data.title;
    order.description = data.description;
    order.location = data.location;
    // category 为空（用户清空了选择）时不落库，交给 publicOrder 按文本推断。
    if (data.category) order.category = data.category;
    order.priceCents = data.priceCents;
    if (source.scheduledAt !== undefined) order.scheduledAt = data.scheduledAt;
    // 附图只在"还没被接走"时可改：换图等于改需求，接单人看到的内容必须与接单时一致。
    const nextImages = normalizeOrderImages(source.images, { userId });
    if (nextImages !== undefined) order.images = nextImages;
    removedImages = beforeImages.filter((url) => !(order.images || []).includes(url));
    order.updatedAt = nowIso();
    return order;
  });

  if (removedImages.length) reclaimUploads(removedImages);
  return publicOrder(updated, userDirectory(), { viewerId: userId });
}

// 服务凭证：接单人在服务过程中上传现场图，作为"到场并完成"的凭据。
// 只允许该单的接单人、只在 CLAIMED / IN_PROGRESS 期间上传；取消/违约后不再接受新凭据。
export async function addOrderProof({ orderId, userId, images } = {}) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();

  let addedCount = 0;
  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    // 先判权限再校验图片：顺序反了会让路人拿到 400（"图片不属于你"），
    // 等于用错误码暴露「这张图确实存在、只是不是你的」。
    if (order.providerId !== userId) throw new HttpError(403, '只有接单人可以上传服务凭证');
    if (order.status !== 'CLAIMED' && order.status !== 'IN_PROGRESS') {
      throw new HttpError(409, '当前状态不能上传服务凭证');
    }

    const incoming = normalizeOrderImages(images, {
      max: MAX_ORDER_PROOFS,
      label: '凭证图片',
      userId,
    });
    if (!Array.isArray(incoming) || incoming.length === 0) {
      throw new HttpError(400, '请至少选择一张凭证图片');
    }

    const existing = Array.isArray(order.proofs) ? order.proofs : [];
    const seen = new Set(existing.map((proof) => proof.url));
    const fresh = incoming.filter((url) => !seen.has(url));
    if (fresh.length === 0) throw new HttpError(409, '这些凭证已经上传过了');
    if (existing.length + fresh.length > MAX_ORDER_PROOFS) {
      throw new HttpError(400, `凭证最多 ${MAX_ORDER_PROOFS} 张`);
    }

    const at = nowIso();
    order.proofs = existing.concat(
      fresh.map((url) => ({ id: `prf_${randomBytes(6).toString('base64url')}`, url, by: userId, at }))
    );
    order.updatedAt = at;
    addedCount = fresh.length;
    return order;
  });

  await notifyQuietly({
    userId: updated.buyerId,
    type: NOTIFY_TYPE.ORDER_PROOF,
    title: '收到服务凭证',
    body: `「${updated.title}」的接单人上传了 ${addedCount} 张服务凭证`,
    link: `/orders/${updated.id}`,
    mergeKey: updated.id,
    meta: { orderId: updated.id },
  });

  return publicOrder(updated, userDirectory(), { viewerId: userId });
}

// 接单人删除自己传的凭证：只在服务进行中允许，完成/取消后凭证是举证材料，不能撤。
// 删引用后立刻尝试回收文件（没有别处引用才真删），配额同步释放。
export async function deleteOrderProof({ orderId, userId, url } = {}) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  const target = typeof url === 'string' ? url.trim() : '';
  if (!/^\/uploads\/[A-Za-z0-9_-]{16,64}\.(?:jpg|png|webp|gif)$/.test(target)) {
    throw new HttpError(400, '凭证地址不合法');
  }
  await sweepExpiredOrders();

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.providerId !== userId) throw new HttpError(403, '只有接单人可以删除凭证');
    if (order.status !== 'CLAIMED' && order.status !== 'IN_PROGRESS') {
      throw new HttpError(409, '服务完成或订单关闭后凭证不能再删除');
    }
    const existing = Array.isArray(order.proofs) ? order.proofs : [];
    const index = existing.findIndex((proof) => proof.url === target);
    if (index < 0) throw new HttpError(404, '凭证不存在');
    order.proofs = existing.slice(0, index).concat(existing.slice(index + 1));
    order.updatedAt = nowIso();
    return order;
  });

  reclaimUploads([target]);
  return publicOrder(updated, userDirectory(), { viewerId: userId });
}

// 封禁 / 注销时清理存量订单（两处共用，在途订单按同一口径收尾并结算保证金）：
//   - 他发布的 PENDING_DEPOSIT 单直接关闭（没缴钱，不进大厅）；
//   - 他发布的 OPEN/CLAIMED/IN_PROGRESS 单直接关闭，双方已缴保证金退回；
//   - 他接的 CLAIMED 单释放回大厅，只退他本人这笔接单保证金，别人还能接；
//   - 他接的 IN_PROGRESS 单转已取消并记违约：发单方保证金退回，他的接单保证金没收。
// 保证金结算必须放在订单写锁之外（payments 有自己的写队列），这里只收集待结算清单。
export async function cancelOrdersOfUser({ userId, reason } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  const note = typeof reason === 'string' && reason.trim()
    ? reason.trim().slice(0, CANCEL_REASON_MAX)
    : '账号被封禁，系统自动处理';

  const result = await mutateStore((store) => {
    const at = nowIso();
    let closed = 0;
    let released = 0;
    let abandoned = 0;
    // 被封的是对方，受影响的是另一头：每个人都需要知道自己的单被系统动了。
    const notices = [];
    const settlements = [];

    for (const order of store.orders) {
      const asBuyer = order.buyerId === userId;
      const asProvider = order.providerId === userId;
      if (!asBuyer && !asProvider) continue;

      if (asBuyer && order.status === 'PENDING_DEPOSIT') {
        order.status = 'CANCELLED';
        order.cancelledAt = at;
        order.cancelledBy = 'SYSTEM';
        order.cancelReason = `发单方账号被封禁，待缴保证金订单关闭：${note}`;
        order.bannedBuyer = true;
        order.updatedAt = at;
        closed += 1;
        settlements.push({
          orderId: order.id,
          roles: ['BUYER'],
          reason: '待缴保证金订单关闭，已缴保证金退回',
        });
        continue;
      }

      if (asBuyer && ['OPEN', 'CLAIMED', 'IN_PROGRESS'].includes(order.status)) {
        order.status = 'CANCELLED';
        order.cancelledAt = at;
        order.cancelledBy = 'SYSTEM';
        order.cancelReason = `发单方账号被封禁：${note}`;
        order.bannedBuyer = true;
        order.updatedAt = at;
        closed += 1;
        settlements.push({
          orderId: order.id,
          roles: ['BUYER', 'PROVIDER'],
          reason: '发单方账号异常，订单关闭，保证金退回',
        });
        if (order.providerId) {
          notices.push({
            userId: order.providerId,
            type: NOTIFY_TYPE.ORDER_CANCELLED,
            title: '订单已关闭',
            body: `「${order.title}」因发单方账号异常已被系统关闭`,
            link: `/orders/${order.id}`,
            mergeKey: order.id,
            meta: { orderId: order.id },
          });
        }
        continue;
      }

      if (asProvider && order.status === 'CLAIMED') {
        order.lastProviderId = order.providerId;
        order.providerId = null;
        order.status = 'OPEN';
        order.claimedAt = null;
        order.releaseCount = (order.releaseCount || 0) + 1;
        order.releasedAt = at;
        order.releaseReason = `接单人账号被封禁：${note}`;
        order.providerBanned = true;
        order.updatedAt = at;
        released += 1;
        settlements.push({
          orderId: order.id,
          roles: ['PROVIDER'],
          userId,
          reason: '接单人账号异常，订单释放，其保证金退回',
        });
        notices.push({
          userId: order.buyerId,
          type: NOTIFY_TYPE.ORDER_RELEASED,
          title: '接单人已失效，订单回到大厅',
          body: `「${order.title}」的接单人账号异常，订单已重新开放接单`,
          link: `/orders/${order.id}`,
          mergeKey: order.id,
          meta: { orderId: order.id },
        });
        continue;
      }

      if (asProvider && order.status === 'IN_PROGRESS') {
        order.status = 'CANCELLED';
        order.cancelledAt = at;
        order.cancelledBy = 'SYSTEM';
        order.cancelReason = `接单人账号被封禁，服务中止：${note}`;
        order.providerAbandoned = true;
        order.releaseCount = (order.releaseCount || 0) + 1;
        order.releasedAt = at;
        order.providerBanned = true;
        order.updatedAt = at;
        abandoned += 1;
        settlements.push({
          orderId: order.id,
          roles: ['BUYER'],
          reason: '接单人账号异常，服务中止，发单方保证金退回',
        });
        settlements.push({
          orderId: order.id,
          roles: [],
          forfeitRoles: ['PROVIDER'],
          userId,
          reason: '接单人账号异常，其保证金没收',
        });
        notices.push({
          userId: order.buyerId,
          type: NOTIFY_TYPE.ORDER_CANCELLED,
          title: '服务已中止',
          body: `「${order.title}」的接单人账号异常，订单已中止，可以重新发单`,
          link: `/orders/${order.id}`,
          mergeKey: order.id,
          meta: { orderId: order.id },
        });
      }
    }

    return { closed, released, abandoned, notices, settlements };
  });

  // 订单状态已经落盘，再逐单结算保证金（只退/只没收对应那一笔，不误伤同单其他人）。
  for (const item of result.settlements || []) {
    await settleDepositsForOrder(item.orderId, {
      roles: item.roles,
      forfeitRoles: item.forfeitRoles,
      userId: item.userId,
      reason: item.reason,
    });
  }

  for (const item of result.notices) {
    await notifyQuietly(item);
  }

  return { closed: result.closed, released: result.released, abandoned: result.abandoned };
}

// 删除订单：只有发单方本人，且只能删 OPEN / 已取消的单。
// 进行中或待服务的单必须先取消，避免单方面把对方正在做的事删掉。
export async function deleteOrder({ orderId, userId }) {
  const id = assertOrderId(orderId);
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  await sweepExpiredOrders();

  const removed = [];
  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.status === 'DELETED') throw new HttpError(404, '订单不存在');
    if (order.buyerId !== userId) throw new HttpError(403, '只能删除自己发布的订单');
    // 违约单是纠纷举证凭证：只冻结、不允许删除（§0.3）。
    if (isBreach(order.status)) throw new HttpError(409, '订单存在违约争议，不能删除');
    if (!['PENDING_DEPOSIT', 'OPEN', 'CANCELLED'].includes(order.status)) {
      throw new HttpError(409, '该订单当前不能删除，请先取消');
    }

    const now = nowIso();
    // 删除即放弃图片：连同凭证一起摘掉引用，文件在校验无别处引用后立即回收。
    if (Array.isArray(order.images)) removed.push(...order.images);
    for (const proof of Array.isArray(order.proofs) ? order.proofs : []) {
      if (proof && proof.url) removed.push(proof.url);
    }
    order.images = [];
    order.proofs = [];
    order.status = 'DELETED';
    order.deletedAt = now;
    order.updatedAt = now;
    return order;
  });

  if (removed.length) reclaimUploads(removed);
  // 删单前已缴的保证金要退：单子都没了，扣着这笔钱没有依据。
  await settleDepositsForOrder(updated.id, { roles: ['BUYER', 'PROVIDER'], reason: '订单已删除，保证金退回' });
  return { orderId: updated.id, deleted: true };
}

// 后台判定违约（§4.1 / §4.4）：只改状态并冻结流转，不删任何数据。
// 责任方由 responsibility 指定：BUYER = 发单方违约，PROVIDER = 接单方违约（跑路 / 拒不交付）。
export async function markOrderBreach({ orderId, responsibility, adminId = null, note = null }) {
  const id = assertOrderId(orderId);
  const who = String(responsibility || '').toUpperCase();
  if (who !== 'BUYER' && who !== 'PROVIDER') {
    throw new HttpError(400, 'responsibility 只能是 BUYER 或 PROVIDER');
  }
  const target = who === 'BUYER' ? 'BUYER_BREACH' : 'PROVIDER_BREACH';
  const cleanNote = typeof note === 'string' ? note.trim().slice(0, CANCEL_REASON_MAX) : '';

  const updated = await mutateStore((store) => {
    const order = findOrder(store, id);
    if (order.status === 'DELETED') throw new HttpError(404, '订单不存在');
    if (isBreach(order.status)) throw new HttpError(409, '该订单已标记违约');
    if (who === 'PROVIDER' && !order.providerId) {
      throw new HttpError(409, '这笔订单还没有接单人，不能判定接单方违约');
    }
    assertTransition(order.status, target);

    const at = nowIso();
    order.status = target;
    order.breachAt = at;
    order.breachBy = adminId;
    order.breachNote = cleanNote || null;
    order.breachResponsibility = who;
    if (who === 'BUYER') order.buyerBreach = true;
    else order.providerBreach = true;
    order.frozen = true;
    order.updatedAt = at;
    return order;
  });

  // 违约结算：责任方保证金没收，另一方退回。冻结单永远保留这条账，方便纠纷复盘。
  await settleDepositsForOrder(
    id,
    who === 'BUYER'
      ? { roles: ['PROVIDER'], forfeitRoles: ['BUYER'], reason: '判定发单方违约，其保证金没收' }
      : { roles: ['BUYER'], forfeitRoles: ['PROVIDER'], reason: '判定接单方违约，其保证金没收' }
  );

  return {
    order: publicOrder(updated, userDirectory(), { viewerId: adminId }),
    responsibility: who,
    targetUserId: who === 'BUYER' ? updated.buyerId : updated.providerId,
  };
}
