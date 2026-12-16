// src/reports/service.mjs —— 举报业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 规则：
//   - kind 支持 THREAD（帖子）、USER（用户/私信骚扰）、ORDER（订单纠纷）；
//   - 理由 2–200 字，必须填写；
//   - 同一举报人对同一目标只保留一条待处理举报，重复提交返回 409；
//   - 举报有独立限流（60 秒 5 次 / 1 小时 20 次），防止脚本刷量；
//   - 被驳回后同一举报人对同一目标 24 小时内不能重报（冷却期）；
//   - 管理员处置只有「已处理」与「已驳回」两种终态，已处置的不能再改。
// context 在举报时快照标题/昵称，避免帖子或账号被删后后台看不到上下文。

import { HttpError } from '../auth/http.mjs';
import { RateLimitError, createRateLimiter } from '../messages/ratelimit.mjs';
import { REPORT_STATUS, mutateStore, newId, readStore } from './store.mjs';

export const REASON_MIN = 2;
export const REASON_MAX = 200;
export const KINDS = ['THREAD', 'USER', 'ORDER'];
// 驳回冷却：防止「举报 → 被驳回 → 立刻重报」把举报表刷成垃圾场。
export const DISMISS_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// 限流放在校验之后、落库之前：非法请求不占配额。
export const reportLimiter = createRateLimiter({
  burstWindowMs: 60_000,
  burstLimit: 5,
  sustainedWindowMs: 60 * 60_000,
  sustainedLimit: 20,
  label: '举报',
});

export function resetReportRateLimit() {
  reportLimiter.reset();
}

function nowIso() {
  return new Date().toISOString();
}

function charLength(value) {
  return Array.from(value).length;
}

function assertId(value, label) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, `${label}不合法`);
  return id;
}

function assertReason(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (charLength(reason) < REASON_MIN || charLength(reason) > REASON_MAX) {
    throw new HttpError(400, `举报理由需 ${REASON_MIN}–${REASON_MAX} 个字符`);
  }
  return reason;
}

export function publicReport(report) {
  return {
    id: report.id,
    kind: report.kind,
    targetId: report.targetId,
    reporterId: report.reporterId,
    reason: report.reason,
    context: report.context || {},
    status: report.status,
    createdAt: report.createdAt,
    handledAt: report.handledAt || null,
    handledBy: report.handledBy || null,
    note: report.note || null,
  };
}

export async function createReport({ kind, targetId, reporterId, reason, context = {} } = {}) {
  if (!KINDS.includes(kind)) throw new HttpError(400, '举报类型不合法');
  const target = assertId(targetId, '举报对象');
  const reporter = assertId(reporterId, '举报人');
  if (target === reporter) throw new HttpError(400, '不能举报自己');
  const cleanReason = assertReason(reason);
  reportLimiter.assertAllowed(reporter);

  const report = await mutateStore((store) => {
    const duplicate = store.reports.find(
      (item) =>
        item.kind === kind &&
        item.targetId === target &&
        item.reporterId === reporter &&
        item.status === REPORT_STATUS.OPEN
    );
    if (duplicate) throw new HttpError(409, '你已经举报过该内容，我们正在处理');

    // 冷却期：同一个人对同一目标被驳回后，24 小时内不允许再次举报。
    const dismissed = store.reports.find(
      (item) =>
        item.kind === kind &&
        item.targetId === target &&
        item.reporterId === reporter &&
        item.status === REPORT_STATUS.DISMISSED
    );
    if (dismissed) {
      const handledAt = Date.parse(dismissed.handledAt || dismissed.createdAt);
      if (Number.isFinite(handledAt)) {
        const remain = handledAt + DISMISS_COOLDOWN_MS - Date.now();
        if (remain > 0) {
          throw new RateLimitError(
            '该举报已被驳回，24 小时内不能重复举报同一目标',
            Math.ceil(remain / 1000)
          );
        }
      }
    }

    const created = {
      id: newId('rpt'),
      kind,
      targetId: target,
      reporterId: reporter,
      reason: cleanReason,
      context: context && typeof context === 'object' ? context : {},
      status: REPORT_STATUS.OPEN,
      createdAt: nowIso(),
      handledAt: null,
      handledBy: null,
      note: null,
    };
    store.reports.push(created);
    return created;
  });

  return publicReport(report);
}

// 管理端列表：默认只看待处理，按时间倒序。
export function listReports({ status = REPORT_STATUS.OPEN } = {}) {
  const wanted = status === 'ALL' ? null : status;
  if (wanted && !Object.values(REPORT_STATUS).includes(wanted)) {
    throw new HttpError(400, '举报状态不合法');
  }
  return readStore()
    .reports.filter((report) => (wanted ? report.status === wanted : true))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(publicReport);
}

export function countOpenReports() {
  return readStore().reports.filter((report) => report.status === REPORT_STATUS.OPEN).length;
}

export async function handleReport({ reportId, adminId, action, note } = {}) {
  const id = assertId(reportId, '举报 id');
  const admin = assertId(adminId, '管理员 id');
  const nextStatus = action === 'RESOLVE' ? REPORT_STATUS.RESOLVED : action === 'DISMISS' ? REPORT_STATUS.DISMISSED : null;
  if (!nextStatus) throw new HttpError(400, '处置结果只能是 RESOLVE 或 DISMISS');

  const text = typeof note === 'string' ? note.trim() : '';
  if (charLength(text) > 200) throw new HttpError(400, '处置备注不能超过 200 个字符');

  const updated = await mutateStore((store) => {
    const report = store.reports.find((item) => item.id === id);
    if (!report) throw new HttpError(404, '举报不存在');
    if (report.status !== REPORT_STATUS.OPEN) throw new HttpError(409, '该举报已经处置过');
    report.status = nextStatus;
    report.handledAt = nowIso();
    report.handledBy = admin;
    report.note = text || null;
    return report;
  });

  return publicReport(updated);
}
