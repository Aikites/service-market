// src/payments/refund-worker.mjs —— 渠道退款任务执行器（v42）。
//
// 任务来源：订单结算（settleOrderDeposits）在流水上写入 refund=PENDING 的退款任务，
// 与业务状态同一条记录、同一次写盘（payments.json 即 outbox），不另建队列文件。
//
// 推进规则（按 refund.no = out_refund_no 幂等，重推/重查不会重复退款）：
//   - 新任务或可重试失败（FAILED 且 manual=false）：调 channel.refund()
//        SUCCESS → 记成功（channelRefundNo/succeededAt）
//        PENDING → 等渠道受理结果，按 queryAfterMs 后转主动查询
//        FAILED  → 可重试且 attempts<MAX 按 30s→2m→10m→1h→6h 退避；否则 FAILED+manual（转人工）
//   - 已受理未确认（PENDING 且 attempts>0）：调 channel.queryRefund() 补查（丢回调兜底）
//        PENDING 持续到查询上限（默认 96 次 ≈ 8 小时）→ manual（转人工，由巡检告警）
//   - 任何情况下 manual=true 或 SUCCESS 的任务不再自动处理；人工重推用 scripts/pay-refunds.mjs --retry。
//
// 设置：PAYMENT_REFUND_WORKER=0 关闭定时器；PAYMENT_REFUND_INTERVAL_MS 轮询间隔（1s–1h，默认 15s）；
//       PAYMENT_REFUND_QUERY_AFTER_MS 受理后多久开始查询（默认 5 分钟）。
// 仅 gateway 渠道（sandbox/真实）产生退款任务；demo 渠道没有 refund 子对象，本 worker 不会碰。

import { channelFor } from './channels/index.mjs';
import { mutateStore, readStore } from './store.mjs';

export const DEFAULT_REFUND_INTERVAL_MS = 15_000;
export const REFUND_MAX_ATTEMPTS = 8;
export const REFUND_MAX_QUERIES = 96;
export const REFUND_BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000];

function positiveIntEnv(env, name, fallback, min, max) {
  const parsed = Number(env[name]);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

export function refundIntervalMs(env = process.env) {
  return positiveIntEnv(env, 'PAYMENT_REFUND_INTERVAL_MS', DEFAULT_REFUND_INTERVAL_MS, 1000, 3_600_000);
}

export function refundQueryAfterMs(env = process.env) {
  const raw = env.PAYMENT_REFUND_QUERY_AFTER_MS;
  if (raw === undefined || raw === '') return 5 * 60 * 1000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 5 * 60 * 1000;
  return Math.min(Math.trunc(parsed), 3_600_000);
}

export function refundWorkerEnabled(env = process.env) {
  const raw = env.PAYMENT_REFUND_WORKER;
  if (raw === undefined || raw === '') return true;
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

export function refundBackoffMs(attempts) {
  const index = Math.min(Math.max(Number(attempts) || 1, 1), REFUND_BACKOFF_MS.length) - 1;
  return REFUND_BACKOFF_MS[index];
}

// 选出当前到期的退款任务（按到期时间先后，最多 limit 笔）。
export function listDueRefunds({ now = Date.now(), limit = 10 } = {}) {
  const rows = readStore().payments.filter((payment) => {
    if (payment.status !== 'REFUNDED' || !payment.refund) return false;
    const refund = payment.refund;
    if (refund.manual === true || refund.status === 'SUCCESS') return false;
    if (refund.status === 'FAILED' && refund.attempts >= REFUND_MAX_ATTEMPTS) return false;
    const channel = channelFor(payment.provider);
    if (!channel || !channel.gateway || typeof channel.refund !== 'function') return false;
    const dueAt = refund.nextTryAt ? Date.parse(refund.nextTryAt) : NaN;
    if (Number.isFinite(dueAt) && dueAt > now) return false;
    return true;
  });
  rows.sort((a, b) =>
    String(a.refund.nextTryAt || a.refund.requestedAt || '').localeCompare(String(b.refund.nextTryAt || b.refund.requestedAt || ''))
  );
  return rows.slice(0, Math.max(1, Number(limit) || 10));
}

async function applyRefundOutcome({ paymentId, refundNo, action, attempt, outcome, now }) {
  const nowText = new Date(now).toISOString();
  return mutateStore((store) => {
    const payment = store.payments.find((item) => item.id === paymentId);
    if (!payment || !payment.refund || payment.refund.no !== refundNo) {
      return { state: 'GONE', manual: false };
    }
    const refund = payment.refund;
    if (refund.status === 'SUCCESS') return { state: 'SUCCESS', manual: false };
    const state = outcome && outcome.state;
    const channelRefundNo =
      outcome && typeof outcome.channelRefundNo === 'string' && outcome.channelRefundNo
        ? outcome.channelRefundNo.slice(0, 80)
        : null;
    const errorText =
      outcome && typeof outcome.error === 'string' && outcome.error ? outcome.error.slice(0, 200) : '渠道退款失败';
    refund.lastAttemptAt = nowText;
    if (action === 'query') refund.queries += 1;
    else refund.attempts = Math.max(refund.attempts, attempt);

    if (state === 'SUCCESS') {
      refund.status = 'SUCCESS';
      refund.succeededAt = nowText;
      if (channelRefundNo) refund.channelRefundNo = channelRefundNo;
      refund.error = null;
      refund.manual = false;
      refund.nextTryAt = null;
    } else if (state === 'PENDING') {
      refund.status = 'PENDING';
      if (channelRefundNo) refund.channelRefundNo = channelRefundNo;
      refund.error = null;
      refund.nextTryAt = new Date(now + refundQueryAfterMs()).toISOString();
      if (refund.queries >= REFUND_MAX_QUERIES) {
        refund.manual = true;
        refund.error = '渠道退款结果长时间未确认（无回调且查询仍为处理中）';
      }
    } else {
      refund.status = 'FAILED';
      refund.error = errorText;
      const retryable = Boolean(outcome && outcome.retryable === true);
      if (retryable && refund.attempts < REFUND_MAX_ATTEMPTS) {
        refund.manual = false;
        refund.nextTryAt = new Date(now + refundBackoffMs(Math.max(refund.attempts, 1))).toISOString();
      } else {
        refund.manual = true;
        refund.nextTryAt = null;
      }
    }
    payment.updatedAt = nowText;
    return { state: refund.status, manual: refund.manual };
  });
}

export function summarizeRefundResults(results = []) {
  const summary = { success: 0, pending: 0, retrying: 0, manual: 0 };
  for (const item of results) {
    if (item.state === 'SUCCESS') summary.success += 1;
    else if (item.state === 'PENDING') summary.pending += 1;
    else if (item.manual === true) summary.manual += 1;
    else summary.retrying += 1;
  }
  return summary;
}

let running = false;

// 执行一轮：先退款请求，已受理未确认的走主动查询。同一进程内不并发（重入直接跳过）。
export async function runRefundBatch({ now = Date.now(), limit = 10 } = {}) {
  if (running) return { skipped: true, attempted: 0, results: [] };
  running = true;
  try {
    const due = listDueRefunds({ now, limit });
    const results = [];
    for (const snapshot of due) {
      const channel = channelFor(snapshot.provider);
      if (!channel || !channel.gateway) continue;
      const refund = snapshot.refund;
      const action = refund.status === 'PENDING' && refund.attempts > 0 ? 'query' : 'refund';
      const attempt = refund.attempts + 1;
      let outcome;
      try {
        outcome =
          action === 'query'
            ? await channel.queryRefund({ payment: snapshot, refundNo: refund.no, now })
            : await channel.refund({ payment: snapshot, refundNo: refund.no, attempt, now });
      } catch (error) {
        outcome = { state: 'FAILED', retryable: true, error: error && error.message ? error.message : '退款渠道调用异常' };
      }
      if (!outcome || !['SUCCESS', 'PENDING', 'FAILED'].includes(outcome.state)) {
        outcome = { state: 'FAILED', retryable: true, error: '退款渠道返回异常' };
      }
      const recorded = await applyRefundOutcome({
        paymentId: snapshot.id,
        refundNo: refund.no,
        action,
        attempt,
        outcome,
        now,
      });
      results.push({
        paymentId: snapshot.id,
        refundNo: refund.no,
        action,
        state: recorded.state,
        manual: recorded.manual,
      });
    }
    return { skipped: false, attempted: results.length, results };
  } finally {
    running = false;
  }
}

// 进程内定时器（server.js 启动时调用；unref 不阻止退出）。返回停止函数。
export function startRefundWorker({ intervalMs = refundIntervalMs() } = {}) {
  const tick = () => {
    runRefundBatch()
      .then((summary) => {
        if (!summary.attempted) return;
        const s = summarizeRefundResults(summary.results);
        console.log(
          `[payments] 退款批次：处理 ${summary.attempted} 笔（成功 ${s.success} / 处理中 ${s.pending} / 重试 ${s.retrying} / 转人工 ${s.manual}）`
        );
      })
      .catch((error) => {
        console.error('[payments] 退款批次执行异常:', error && error.message ? error.message : error);
      });
  };
  const first = setTimeout(tick, Math.min(5_000, intervalMs));
  if (typeof first.unref === 'function') first.unref();
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
