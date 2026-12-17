#!/usr/bin/env node
// scripts/pay-reconcile.mjs —— 渠道保证金日终对账（v43，v42 第二步）。
//
// 三方比对：渠道账单（channels/<provider>.fetchBill 或 --bill-file）↔ payments.json ↔ orders.deposits 快照。
// 差异分类与口径见 src/payments/reconcile.mjs；金额一律按分；日期按北京时间自然日。
//
// 用法：
//   node scripts/pay-reconcile.mjs --date 2026-12-18 [--provider sandbox] [--bill-file rows.json]
//   node scripts/pay-reconcile.mjs --date 2026-12-18 --fix-snapshots   # 仅修复可修的订单快照漂移
//   可选：--out <dir>（默认 PAYMENT_RECONCILE_DIR 或 reports/reconcile）、--json
//
// 输出：<out>/reconcile-<date>.json（固定覆盖同一天的报告，重复执行一致）。
// 退出码：0 平账 / 1 有差异 / 2 用法或执行错误。
// 线上执行前先 `. ~/site.env`；环境变量 PAYMENTS_DATA_FILE / ORDERS_DATA_FILE 与 server 一致。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelFor } from '../src/payments/channels/index.mjs';
import {
  applySnapshotFixes,
  dayKeyOf,
  normalizeBillRows,
  reconcileProvider,
  reconcileSnapshots,
  summarizeDiffs,
} from '../src/payments/reconcile.mjs';
import { readStore as readOrdersStore, writeStore as writeOrdersStore } from '../src/orders/store.mjs';
import { readStore as readPaymentsStore } from '../src/payments/store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function usage() {
  console.log(
    [
      '用法: node scripts/pay-reconcile.mjs --date YYYY-MM-DD [--provider <name>] [--bill-file <json>] [--out <dir>] [--fix-snapshots] [--json]',
      '',
      '  --date <YYYY-MM-DD>   对账自然日（北京时间；默认昨天）',
      '  --provider <name>     指定渠道（默认本地流水里出现过的全部 gateway 渠道）',
      '  --bill-file <file>    用本地账单 JSON 代替渠道 fetchBill（[{ type, outTradeNo, refundNo?, amountCents, ... }]；仅联调/测试）',
      '  --out <dir>           报告目录（默认 PAYMENT_RECONCILE_DIR 或 reports/reconcile）',
      '  --fix-snapshots       修复订单保证金快照与流水之间可修的漂移（状态/金额/时间），其它差异只报告',
      '  --json                输出机器可读 JSON',
      '  --help                显示本说明',
      '',
      '退出码: 0 平账 / 1 有差异 / 2 用法或执行错误',
    ].join('\n')
  );
}

function yesterdayInBeijing(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000 - 24 * 3600 * 1000).toISOString().slice(0, 10);
}

function parseNow(raw) {
  if (raw === undefined || raw === null || raw === '') return Date.now();
  if (/^\d{10,16}$/.test(String(raw).trim())) return Number(raw);
  const parsed = Date.parse(String(raw));
  if (!Number.isFinite(parsed)) throw new Error(`--now 时间不合法：${raw}`);
  return parsed;
}

function loadBillFile(file) {
  if (!existsSync(file)) throw new Error(`账单文件不存在：${file}`);
  const buf = readFileSync(file);
  const text = buf.toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`账单文件不是合法 JSON：${file}`);
  }
  const rows = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.rows) ? parsed.rows : parsed && Array.isArray(parsed.items) ? parsed.items : null;
  if (!rows) throw new Error('账单文件应为行数组，或 { rows: [...] }');
  return { rows: normalizeBillRows(rows), sha256: createHash('sha256').update(buf).digest('hex') };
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
  let date;
  let explicitProvider;
  let billFile;
  let outDir;
  let now;
  try {
    const dateArg = option('--date');
    date = dateArg || yesterdayInBeijing(parseNow(option('--now')));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date 应为 YYYY-MM-DD：${date}`);
    explicitProvider = option('--provider');
    if (explicitProvider !== null) explicitProvider = explicitProvider.trim().toLowerCase();
    billFile = option('--bill-file');
    if (billFile !== null) billFile = resolve(process.cwd(), billFile);
    outDir = resolve(process.cwd(), option('--out') || process.env.PAYMENT_RECONCILE_DIR || join(ROOT, 'reports/reconcile'));
    now = parseNow(option('--now'));
  } catch (error) {
    console.error(`[pay-reconcile] ${error.message}`);
    return 2;
  }

  try {
    const dateCheck = dayKeyOf(new Date(`${date}T00:00:00+08:00`).toISOString());
    if (dateCheck !== date) throw new Error(`--date 不是合法自然日：${date}`);

    const paymentsStore = readPaymentsStore();
    const payments = Array.isArray(paymentsStore.payments) ? paymentsStore.payments : [];
    const ordersStore = readOrdersStore();
    const orders = Array.isArray(ordersStore.orders) ? ordersStore.orders : [];

    let providers;
    if (explicitProvider) {
      const channel = channelFor(explicitProvider);
      if (!channel || !channel.gateway || typeof channel.fetchBill !== 'function') {
        throw new Error(`渠道 ${explicitProvider} 不支持对账（仅 gateway 渠道且实现 fetchBill）`);
      }
      providers = [explicitProvider];
    } else {
      const set = new Set();
      for (const payment of payments) {
        const provider = payment.provider || 'demo';
        const channel = channelFor(provider);
        if (channel && channel.gateway && typeof channel.fetchBill === 'function') set.add(provider);
      }
      providers = Array.from(set).sort();
      if (billFile && providers.length > 0 && providers.length !== 1) {
        throw new Error('指定 --bill-file 且本地存在多个渠道时，请同时用 --provider 指定渠道');
      }
      if (billFile && providers.length === 0) throw new Error('指定 --bill-file 时请同时用 --provider 指定渠道');
    }

    let billInput = null;
    if (billFile) billInput = loadBillFile(billFile);

    const providerResults = [];
    for (const provider of providers) {
      const channel = channelFor(provider);
      const rawRows = billInput ? billInput.rows : await channel.fetchBill({ date });
      const rows = normalizeBillRows(rawRows);
      const result = reconcileProvider({ provider, payments, billRows: rows, date });
      providerResults.push(result);
    }

    let fixedSnapshots = [];
    let snapshotDiff = reconcileSnapshots({ payments, orders });
    if (hasFlag('--fix-snapshots') && snapshotDiff.diffs.some((diff) => diff.fixable)) {
      fixedSnapshots = applySnapshotFixes({ payments, orders });
      if (fixedSnapshots.length) {
        writeOrdersStore(ordersStore);
        snapshotDiff = reconcileSnapshots({ payments, orders });
      }
    }

    const diffs = [...providerResults.flatMap((item) => item.diffs), ...snapshotDiff.diffs];
    const byType = summarizeDiffs(diffs).byType;
    const matched = providerResults.reduce(
      (acc, item) => ({ pay: acc.pay + item.matched.pay, refund: acc.refund + item.matched.refund }),
      { pay: 0, refund: 0 }
    );
    const report = {
      version: 1,
      date,
      generatedAt: new Date(now).toISOString(),
      providers: providerResults.map((item) => ({
        provider: item.provider,
        billRows: item.billRows,
        matched: item.matched,
        diffs: item.diffs,
      })),
      snapshot: { checked: snapshotDiff.checked, fixed: fixedSnapshots, diffs: snapshotDiff.diffs },
      inputs: {
        billFile: billFile || null,
        billSha256: billInput ? billInput.sha256 : null,
        payments: payments.length,
        orders: orders.length,
      },
      matched,
      summary: { diffs: diffs.length, byType, fixedSnapshots: fixedSnapshots.length },
      diffs,
      ok: diffs.length === 0,
    };

    const reportFile = join(outDir, `reconcile-${date}.json`);
    mkdirSync(dirname(reportFile), { recursive: true });
    writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    if (json) {
      console.log(JSON.stringify({ ...report, reportFile }, null, 2));
    } else {
      const scope = providers.length ? providers.join(',') : '(无 gateway 流水)';
      console.log(
        `[pay-reconcile] ${date} 渠道 ${scope}：账单行 ${providerResults.reduce((sum, item) => sum + item.billRows, 0)} 条，匹配 PAY ${matched.pay} / REFUND ${matched.refund}；快照检查 ${snapshotDiff.checked} 个${fixedSnapshots.length ? `，修复 ${fixedSnapshots.length} 个` : ''}；差异 ${diffs.length} 项`
      );
      for (const diff of diffs) console.log(`  - [${diff.type}] ${diff.message}`);
      console.log(`[pay-reconcile] 报告：${reportFile}`);
    }
    return report.ok ? 0 : 1;
  } catch (error) {
    console.error(`[pay-reconcile] 失败：${error && error.message ? error.message : error}`);
    return 2;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = await main();
}
