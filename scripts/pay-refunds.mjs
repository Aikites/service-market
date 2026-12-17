#!/usr/bin/env node
// scripts/pay-refunds.mjs —— 渠道退款任务手动/定时执行器（v42）。
//
// 服务进程内已有退款 worker（server.js 每 15s 自动跑）；本脚本用于：
//   - cron 兜底/关闭进程内 worker 时手动跑一轮：node scripts/pay-refunds.mjs --once
//   - 人工重推转人工的退款（重置退避与次数，重新进入队列）：--retry <payId>
//   - 排障与测试模拟时间：--now <ISO 时间 | 毫秒时间戳>、--json
//
// 环境变量（与 server 同一套）：PAYMENTS_DATA_FILE、PAYMENT_SANDBOX_REFUND_MODE 等；
// 线上执行前先 `. ~/site.env`。退出码：0 正常 / 1 执行失败 / 2 用法错误。

import { mutateStore } from '../src/payments/store.mjs';
import { runRefundBatch, summarizeRefundResults } from '../src/payments/refund-worker.mjs';

function usage() {
  console.log(
    [
      '用法: node scripts/pay-refunds.mjs [--once] [--retry <payId>] [--now <ISO|ms>] [--limit N] [--json]',
      '',
      '  --once          跑一轮退款批次（默认动作）',
      '  --retry <payId> 把该流水的退款任务重置为可处理（清 manual/次数/错误）后再跑一轮',
      '  --now <时间>    模拟当前时间（ISO 字符串或毫秒时间戳），用于验证退避与查询到期',
      '  --limit N       本轮最多处理多少笔（默认 10）',
      '  --json          输出机器可读 JSON',
      '  --help          显示本说明',
      '',
      '退出码: 0 正常 / 1 执行失败 / 2 用法错误',
    ].join('\n')
  );
}

function parseNow(raw) {
  if (raw === undefined || raw === null || raw === '') return Date.now();
  if (/^\d{10,16}$/.test(String(raw).trim())) return Number(raw);
  const parsed = Date.parse(String(raw));
  if (!Number.isFinite(parsed)) throw new Error(`--now 时间不合法：${raw}`);
  return parsed;
}

async function resetForRetry(paymentId) {
  return mutateStore((store) => {
    const payment = store.payments.find((item) => item.id === paymentId);
    if (!payment) throw new Error(`找不到支付流水 ${paymentId}`);
    if (!payment.refund) {
      throw new Error(`流水 ${paymentId} 没有渠道退款任务（demo 渠道或订单尚未结算退款）`);
    }
    const refund = payment.refund;
    if (refund.status === 'SUCCESS') {
      return { paymentId, refundNo: refund.no, reset: false, state: 'SUCCESS' };
    }
    const now = new Date().toISOString();
    refund.status = 'PENDING';
    refund.attempts = 0;
    refund.queries = 0;
    refund.manual = false;
    refund.nextTryAt = now;
    refund.error = null;
    payment.updatedAt = now;
    return { paymentId, refundNo: refund.no, reset: true, state: 'PENDING' };
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name) => {
    const index = argv.indexOf(name);
    if (index < 0) return null;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} 缺少参数值`);
    return value;
  };
  if (hasFlag('--help') || hasFlag('-h')) {
    usage();
    return 0;
  }
  const json = hasFlag('--json');
  let now;
  let limit = 10;
  try {
    now = parseNow(option('--now'));
    if (option('--limit') !== null) {
      limit = Number(option('--limit'));
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('--limit 必须是正整数');
    }
  } catch (error) {
    console.error(`[pay-refunds] ${error.message}`);
    return 2;
  }

  try {
    const retryId = option('--retry');
    const retried = retryId ? await resetForRetry(retryId) : null;
    const summary = await runRefundBatch({ now, limit });
    const stats = summarizeRefundResults(summary.results);
    if (json) {
      console.log(
        JSON.stringify(
          {
            now: new Date(now).toISOString(),
            retried,
            skipped: Boolean(summary.skipped),
            attempted: summary.attempted,
            results: summary.results,
            summary: stats,
          },
          null,
          2
        )
      );
    } else {
      if (retried) {
        console.log(
          retried.reset
            ? `[pay-refunds] 已重置退款任务 ${retried.refundNo}（${retried.paymentId}）`
            : `[pay-refunds] ${retried.paymentId} 退款已成功，无需重推`
        );
      }
      if (summary.skipped) console.log('[pay-refunds] 已有批次在执行，本次跳过');
      else if (summary.attempted === 0) console.log('[pay-refunds] 没有到期的退款任务');
      else {
        console.log(
          `[pay-refunds] 处理 ${summary.attempted} 笔：成功 ${stats.success} / 处理中 ${stats.pending} / 重试 ${stats.retrying} / 转人工 ${stats.manual}`
        );
        for (const item of summary.results) {
          console.log(
            `  - ${item.paymentId} ${item.refundNo} ${item.action === 'query' ? '查询' : '退款'} → ${item.state}${item.manual ? '（转人工）' : ''}`
          );
        }
      }
    }
    return 0;
  } catch (error) {
    console.error(`[pay-refunds] 失败：${error && error.message ? error.message : error}`);
    return 1;
  }
}

process.exitCode = await main();
