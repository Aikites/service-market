#!/usr/bin/env node
// scripts/restore-drill.mjs —— 恢复演练（v38）：把归档解到临时目录做全量核对，绝不碰线上 data/。
//
// 演练步骤：
//   1. 用 backup-check 同一套规则校验归档（manifest、sha256、当前数据文件无遗漏）；
//   2. 解包到系统临时目录，逐个文件/图片复核 sha256；
//   3. 把 13 份数据文件指到临时目录，跑 /api/health 同一份 checkDataHealth()；
//   4. 保证金对账：流水与订单 deposits 快照的 paymentId / 状态 / 金额是否一致，已结束订单是否还有未结算的 PAID；
//   5. 打印摘要，清理临时目录（--keep 保留现场）。
//
// 用法：
//   node scripts/restore-drill.mjs                    # 取 --dir（默认 backups/）最新归档
//   node scripts/restore-drill.mjs --archive <file>   # 指定归档
//   node scripts/restore-drill.mjs --keep --json
//
// 退出码：0 演练通过 / 1 发现问题 / 2 用法或环境错误。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataSources } from './lib/backup-sources.mjs';
import { inspectArchive, newestArchive } from './backup-check.mjs';

const ENV_BY_NAME = {
  'auth.json': 'AUTH_DATA_FILE',
  'forum.json': 'FORUM_DATA_FILE',
  'orders.json': 'ORDERS_DATA_FILE',
  'messages.json': 'MESSAGES_DATA_FILE',
  'reviews.json': 'REVIEWS_DATA_FILE',
  'reports.json': 'REPORTS_DATA_FILE',
  'risk.json': 'RISK_DATA_FILE',
  'notifications.json': 'NOTIFICATIONS_DATA_FILE',
  'social.json': 'SOCIAL_DATA_FILE',
  'favorites.json': 'FAVORITES_DATA_FILE',
  'profiles.json': 'PROFILES_DATA_FILE',
  'shares.json': 'SHARES_DATA_FILE',
  'payments.json': 'PAYMENTS_DATA_FILE',
  'uploads.json': 'UPLOAD_INDEX_FILE',
};

const TERMINAL_STATUSES = new Set(['COMPLETED', 'CANCELLED', 'BUYER_BREACH', 'PROVIDER_BREACH', 'DELETED']);

function parseArgs(argv) {
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name, fallback = null) => {
    const index = argv.indexOf(name);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : fallback;
  };
  return { hasFlag, option };
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 保证金对账：只看归档内数据，保守判据（不猜业务口径）：
//   - 流水指向的订单必须存在；
//   - 订单 deposits 快照带 paymentId 时，必须能对上流水，且状态、金额一致；
//   - 已结束订单（完成/取消/违约/已删）不应再有 PAID 的保证金（快照或流水）。
export function reconcileDeposits(ordersJson, paymentsJson) {
  const issues = [];
  const orders = Array.isArray(ordersJson && ordersJson.orders) ? ordersJson.orders : [];
  const payments = Array.isArray(paymentsJson && paymentsJson.payments) ? paymentsJson.payments : [];
  const orderById = new Map(orders.map((order) => [order.id, order]));
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
  let depositSnapshots = 0;

  for (const payment of payments) {
    if (!orderById.has(payment.orderId)) {
      issues.push({ code: 'dangling-payment', message: `流水 ${payment.id} 指向不存在的订单 ${payment.orderId}` });
    }
  }

  for (const order of orders) {
    const deposits = order.deposits && typeof order.deposits === 'object' ? order.deposits : {};
    for (const role of ['buyer', 'provider']) {
      const snapshot = deposits[role];
      if (!snapshot || typeof snapshot !== 'object') continue;
      depositSnapshots += 1;
      if (snapshot.paymentId) {
        const payment = paymentById.get(snapshot.paymentId);
        if (!payment) {
          issues.push({ code: 'snapshot-payment-missing', message: `订单 ${order.id} 的 ${role} 保证金快照指向不存在的流水 ${snapshot.paymentId}` });
        } else {
          if (payment.orderId !== order.id) {
            issues.push({ code: 'snapshot-order-mismatch', message: `订单 ${order.id} 的 ${role} 保证金快照引用了别单流水 ${payment.id}（${payment.orderId}）` });
          }
          if (payment.status !== snapshot.status) {
            issues.push({ code: 'snapshot-status-mismatch', message: `订单 ${order.id} 的 ${role} 保证金快照状态 ${snapshot.status} 与流水 ${payment.status} 不一致` });
          }
          if (Number.isSafeInteger(snapshot.amountCents) && snapshot.amountCents !== payment.amountCents) {
            issues.push({ code: 'snapshot-amount-mismatch', message: `订单 ${order.id} 的 ${role} 保证金快照金额 ${snapshot.amountCents} 与流水 ${payment.amountCents} 不一致` });
          }
        }
      }
      if (snapshot.status === 'PAID' && TERMINAL_STATUSES.has(order.status)) {
        issues.push({ code: 'unsettled-snapshot', message: `订单 ${order.id} 已是 ${order.status}，但 ${role} 保证金快照仍为 PAID` });
      }
    }
    if (TERMINAL_STATUSES.has(order.status)) {
      for (const payment of payments.filter((item) => item.orderId === order.id && item.status === 'PAID')) {
        issues.push({ code: 'unsettled-payment', message: `订单 ${order.id} 已是 ${order.status}，但流水 ${payment.id}（${payment.role}）仍为 PAID` });
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    orders: orders.length,
    payments: payments.length,
    depositSnapshots,
  };
}

export async function runDrill({ archive, keep = false } = {}) {
  const report = { archive, ok: false, issues: [], steps: {}, restoredDir: null };

  // 1) 归档完整性（按当前 data/ 对照：归档须覆盖现存数据文件）
  const checked = inspectArchive(archive, { liveSources: dataSources(), liveCheck: true });
  report.steps.inspect = { ok: checked.ok, issues: checked.issues, fileCount: checked.fileCount, uploadCount: checked.uploadCount };
  if (!checked.ok) {
    report.issues.push(...checked.issues);
    return report;
  }

  // 2) 解包到临时目录并复核内容
  const work = mkdtempSync(join(tmpdir(), 'sm-restore-'));
  const restored = join(work, 'data');
  mkdirSync(restored, { recursive: true });
  // Windows GNU tar 不接受带盘符绝对路径，用目录做 cwd + 归档文件名。
  const archiveCopy = join(restored, '__archive.tar.gz');
  copyFileSync(archive, archiveCopy);
  const unpacked = spawnSync('tar', ['-xzf', '__archive.tar.gz'], { cwd: restored, encoding: 'utf8' });
  rmSync(archiveCopy, { force: true });
  if (unpacked.status !== 0) {
    report.issues.push({ code: 'extract-failed', message: `tar 解包失败：${String(unpacked.stderr || '').trim()}` });
    if (keep) report.restoredDir = restored;
    else rmSync(work, { recursive: true, force: true });
    return report;
  }
  const manifest = checked.manifest;
  const hashOf = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  for (const entry of manifest.files || []) {
    const file = join(restored, entry.name);
    if (!existsSync(file)) report.issues.push({ code: 'extracted-missing', message: `解包后缺少 ${entry.name}` });
    else if (hashOf(file) !== entry.sha256) report.issues.push({ code: 'extracted-sha-mismatch', message: `解包后 ${entry.name} sha256 不一致` });
  }
  for (const entry of (manifest.uploads && manifest.uploads.files) || []) {
    const file = join(restored, 'uploads', entry.name);
    if (!existsSync(file)) report.issues.push({ code: 'extracted-upload-missing', message: `解包后缺少 uploads/${entry.name}` });
    else if (hashOf(file) !== entry.sha256) report.issues.push({ code: 'extracted-upload-sha-mismatch', message: `解包后 uploads/${entry.name} sha256 不一致` });
  }
  report.steps.extract = {
    ok: !report.issues.some((issue) => String(issue.code).startsWith('extracted-')),
    files: (manifest.files || []).length,
    uploads: (manifest.uploads && manifest.uploads.files ? manifest.uploads.files.length : 0),
  };

  // 3) 让 13+1 份数据文件指向临时目录，跑健康检查
  for (const [name] of dataSources()) {
    const key = ENV_BY_NAME[name];
    if (key) process.env[key] = join(restored, name);
  }
  const { checkDataHealth } = await import('../src/health.mjs');
  const health = checkDataHealth();
  report.steps.health = { ok: health.ok, broken: health.broken };
  if (!health.ok) {
    report.issues.push({ code: 'health-broken', message: `恢复后的数据文件无法通过健康检查：${health.broken.join(', ')}` });
  }

  // 4) 保证金对账
  const recon = reconcileDeposits(
    readJsonSafe(join(restored, 'orders.json')),
    readJsonSafe(join(restored, 'payments.json'))
  );
  report.steps.reconcile = recon;
  if (!recon.ok) report.issues.push(...recon.issues);

  report.ok = report.issues.length === 0;
  if (keep) {
    report.restoredDir = restored;
  } else {
    rmSync(work, { recursive: true, force: true });
  }
  return report;
}

async function main() {
  const { hasFlag, option } = parseArgs(process.argv.slice(2));
  if (hasFlag('--help') || hasFlag('-h')) {
    console.log('用法: node scripts/restore-drill.mjs [--dir <备份目录>] [--archive <归档>] [--keep] [--json]');
    process.exit(0);
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = resolve(process.cwd(), option('--dir', join(root, 'backups')));
  const archiveOpt = option('--archive', null);
  const archive = archiveOpt ? resolve(process.cwd(), archiveOpt) : newestArchive(dir);
  if (!archive) {
    console.error(`[restore-drill] 在 ${dir} 找不到 data-*.tar.gz 归档`);
    process.exit(2);
  }

  const report = await runDrill({ archive, keep: hasFlag('--keep') });
  if (hasFlag('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    const { extract, reconcile } = report.steps;
    console.log(
      `[restore-drill] PASS ${basename(archive)}：解包 ${extract.files} 份数据 + ${extract.uploads} 张图，健康检查 ok，` +
        `保证金对账 ok（${reconcile.orders} 单 / ${reconcile.payments} 笔流水 / ${reconcile.depositSnapshots} 个快照）`
    );
    if (report.restoredDir) console.log(`[restore-drill] 现场保留在 ${report.restoredDir}`);
  } else {
    console.error(`[restore-drill] FAIL ${basename(archive)}：${report.issues.length} 项问题`);
    for (const issue of report.issues) console.error(`  - [${issue.code}] ${issue.message}`);
  }
  process.exit(report.ok ? 0 : 1);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error('[restore-drill] 未处理异常：', error && error.message ? error.message : error);
    process.exit(1);
  });
}
