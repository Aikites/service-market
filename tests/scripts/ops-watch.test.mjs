// tests/scripts/ops-watch.test.mjs —— 运维巡检与告警降噪逻辑（v38）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { decideNotification, emptyState, evaluateOps, reconcileReportDate } from '../../scripts/ops-watch.mjs';

const SOURCE_FILES = {
  AUTH_DATA_FILE: 'auth.json',
  FORUM_DATA_FILE: 'forum.json',
  ORDERS_DATA_FILE: 'orders.json',
  MESSAGES_DATA_FILE: 'messages.json',
  REVIEWS_DATA_FILE: 'reviews.json',
  REPORTS_DATA_FILE: 'reports.json',
  RISK_DATA_FILE: 'risk.json',
  NOTIFICATIONS_DATA_FILE: 'notifications.json',
  SOCIAL_DATA_FILE: 'social.json',
  PROFILES_DATA_FILE: 'profiles.json',
  SHARES_DATA_FILE: 'shares.json',
  PAYMENTS_DATA_FILE: 'payments.json',
  FAVORITES_DATA_FILE: 'favorites.json',
  UPLOAD_INDEX_FILE: 'uploads.json',
};

let work;
let sourceDir;
let backupDir;
let reconcileDir;
let server;
let baseUrl;
let healthStatus = 200;
let healthBody = { ok: true, data: 'ok' };

// 生成一份最小合法归档（manifest + 一份 auth.json），只用于巡检对账，不解析业务内容。
function buildTinyArchive(file) {
  const dir = dirname(file);
  const stage = mkdtempSync(join(dir, 'stage-'));
  const json = '{"version":1,"users":[],"sessions":[],"emailTokens":[]}\n';
  writeFileSync(join(stage, 'auth.json'), json);
  const manifest = {
    createdAt: new Date().toISOString(),
    archive: file.split(/[\\/]/).pop(),
    files: [{ name: 'auth.json', size: Buffer.byteLength(json), sha256: createHash('sha256').update(json).digest('hex') }],
    uploads: { dir: null, count: 0, bytes: 0, files: [], skipped: [] },
  };
  writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  // 输出到上一级目录（相对路径）：Windows GNU tar 不接受带盘符的绝对路径，
  // 归档也不能写在被归档目录里（会报 file changed as we read it）。
  const packed = spawnSync('tar', ['-czf', join('..', basename(file)), '.'], { cwd: stage, encoding: 'utf8' });
  rmSync(stage, { recursive: true, force: true });
  if (packed.status !== 0) throw new Error(`tar 打包失败：${packed.stderr}`);
}

function config(overrides = {}) {
  return {
    baseUrl,
    backupDir,
    mirrorDir: '',
    reconcileDir,
    diskPath: sourceDir,
    // 开发机磁盘可能本来就很满（本机 96%）：正常路径用 100 关掉磁盘告警，磁盘用例再显式给 0。
    diskWarnPct: 100,
    maxAgeHours: 26,
    ...overrides,
  };
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sm-opswatch-'));
  sourceDir = join(work, 'data');
  backupDir = join(work, 'backups');
  reconcileDir = join(work, 'reconcile');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });
  mkdirSync(reconcileDir, { recursive: true });
  writeFileSync(join(sourceDir, 'auth.json'), '{"version":1,"users":[]}');
  // 正常路径需要存在应有日期的平账报告；对账异常用例会临时改写它。
  writeFileSync(
    join(reconcileDir, `reconcile-${reconcileReportDate(Date.now())}.json`),
    JSON.stringify({ version: 1, ok: true, summary: { diffs: 0 }, diffs: [] })
  );
  for (const [key, name] of Object.entries(SOURCE_FILES)) process.env[key] = join(sourceDir, name);

  server = createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(healthStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(healthBody));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  rmSync(work, { recursive: true, force: true });
});

describe('ops-watch 检查项', () => {
  it('健康、新鲜且完整的备份时无异常', async () => {
    buildTinyArchive(join(backupDir, 'data-20261216-032500.tar.gz'));
    const result = await evaluateOps(config());
    expect(result.ok, JSON.stringify(result.issues)).toBe(true);
  });

  it('健康检查异常、备份过期/缺失、磁盘超限、镜像缺失都能分别报出来', async () => {
    healthStatus = 503;
    healthBody = { ok: false, broken: ['auth'] };
    const unhealthy = await evaluateOps(config());
    healthStatus = 200;
    healthBody = { ok: true, data: 'ok' };
    expect(unhealthy.issues.map((item) => item.code)).toContain('health');

    const emptyDir = join(work, 'no-backups');
    mkdirSync(emptyDir, { recursive: true });
    const missing = await evaluateOps(config({ backupDir: emptyDir }));
    expect(missing.issues.map((item) => item.key)).toContain('backup:missing');

    const stale = await evaluateOps(config(), { now: Date.now() + 48 * 3600 * 1000 });
    expect(stale.issues.map((item) => item.key)).toContain('backup:stale');

    const disk = await evaluateOps(config({ diskWarnPct: 0 }));
    expect(disk.issues.map((item) => item.code)).toContain('disk');

    const mirror = await evaluateOps(config({ mirrorDir: join(work, 'mirror-empty') }));
    expect(mirror.issues.map((item) => item.code)).toContain('mirror');

    const offsite = await evaluateOps(config({ offsiteDir: join(work, 'offsite-empty') }));
    expect(offsite.issues.map((item) => item.key)).toContain('offsite:missing');
  });

  it('数据文件超阈值、实名待审超 SLA、注销到期未清理都能报出来', async () => {
    const authFile = join(sourceDir, 'auth.json');
    const original = readFileSync(authFile, 'utf8');
    const oldSubmitted = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const deletionDue = new Date(Date.now() - 3600 * 1000).toISOString();
    try {
      writeFileSync(
        authFile,
        JSON.stringify({
          version: 1,
          users: [
            { id: 'u1', email: 'pending@example.com', realname: { status: 'PENDING', submittedAt: oldSubmitted } },
            { id: 'u2', email: 'leaving@example.com', deletionScheduledAt: deletionDue },
          ],
        })
      );
      const account = await evaluateOps(config());
      const keys = account.issues.map((item) => item.key);
      expect(keys).toContain('review:realname-sla');
      expect(keys).toContain('account:deletion-due');

      const tooLarge = await evaluateOps(config({ dataMaxMb: 0.000001 }));
      expect(tooLarge.issues.map((item) => item.code)).toContain('data-size');
    } finally {
      writeFileSync(authFile, original);
    }
  });

  it('退款转人工/卡住与对账缺失/差异都能报出来；PENDING 未超时与 FAILED 待自动重试不告警', async () => {
    const paymentsFile = join(sourceDir, 'payments.json');
    const original = existsSync(paymentsFile) ? readFileSync(paymentsFile, 'utf8') : null;
    const now = Date.now();
    const old = new Date(now - 2 * 3600 * 1000).toISOString();
    try {
      writeFileSync(
        paymentsFile,
        JSON.stringify({
          version: 1,
          payments: [
            {
              id: 'pay_failed',
              orderId: 'o1',
              userId: 'u1',
              role: 'BUYER',
              amountCents: 1000,
              status: 'REFUNDED',
              provider: 'sandbox',
              refund: { status: 'FAILED', no: 'rf_1_a', manual: true, requestedAt: old, nextTryAt: null, error: '原交易不可退' },
            },
            {
              id: 'pay_stuck',
              orderId: 'o2',
              userId: 'u1',
              role: 'BUYER',
              amountCents: 1000,
              status: 'REFUNDED',
              provider: 'sandbox',
              refund: { status: 'PENDING', no: 'rf_2_b', manual: false, requestedAt: old, attempts: 1 },
            },
            {
              id: 'pay_retrying',
              orderId: 'o3',
              userId: 'u1',
              role: 'BUYER',
              amountCents: 1000,
              status: 'REFUNDED',
              provider: 'sandbox',
              refund: { status: 'FAILED', no: 'rf_3_c', manual: false, requestedAt: new Date(now - 1000).toISOString(), nextTryAt: new Date(now + 30000).toISOString() },
            },
            {
              id: 'pay_fresh_pending',
              orderId: 'o4',
              userId: 'u1',
              role: 'BUYER',
              amountCents: 1000,
              status: 'REFUNDED',
              provider: 'sandbox',
              refund: { status: 'PENDING', no: 'rf_4_d', manual: false, requestedAt: new Date(now - 60 * 1000).toISOString() },
            },
          ],
        })
      );
      const bad = await evaluateOps(config({ reconcileDir: join(work, 'no-reconcile') }));
      const keys = bad.issues.map((item) => item.key);
      expect(keys).toContain('refund:failed');
      expect(keys).toContain('refund:stuck');
      expect(keys).toContain('reconcile:missing');

      // 对账报告有差异 → reconcile:diff；关闭 required 时不报
      const date = reconcileReportDate(Date.now());
      const reportFile = join(reconcileDir, `reconcile-${date}.json`);
      writeFileSync(
        reportFile,
        JSON.stringify({ version: 1, ok: false, summary: { diffs: 1 }, diffs: [{ type: 'only_channel', message: '渠道多一笔' }] })
      );
      writeFileSync(paymentsFile, '{"version":1,"payments":[]}');
      const diff = await evaluateOps(config());
      expect(diff.issues.map((item) => item.key)).toContain('reconcile:diff');
      // 关闭对账检查时不再报对账告警（删掉临时 payments.json，避免触发归档缺文件告警）
      rmSync(paymentsFile, { force: true });
      const off = await evaluateOps(config({ reconcileDir: join(work, 'no-reconcile'), reconcileRequired: false }));
      expect(off.ok, JSON.stringify(off.issues)).toBe(true);
      writeFileSync(reportFile, JSON.stringify({ version: 1, ok: true, summary: { diffs: 0 }, diffs: [] }));
    } finally {
      if (original === null) rmSync(paymentsFile, { force: true });
      else writeFileSync(paymentsFile, original);
    }
    // 宽限期：北京时间 01:00 仍检查前天报告；04:00 检查昨天报告
    expect(reconcileReportDate(Date.parse('2026-12-17T17:00:00.000Z'))).toBe('2026-12-16');
    expect(reconcileReportDate(Date.parse('2026-12-17T20:00:00.000Z'))).toBe('2026-12-17');
  });

  it('最新归档漏掉现存数据文件时巡检报 backup:live-file-not-archived', async () => {
    const dir = join(work, 'stale-archive');
    mkdirSync(dir, { recursive: true });
    buildTinyArchive(join(dir, 'data-20990101-000000.tar.gz'));
    writeFileSync(join(sourceDir, 'favorites.json'), '{"version":1,"items":[]}');
    try {
      const result = await evaluateOps(config({ backupDir: dir }));
      expect(result.issues.map((item) => item.key)).toContain('backup:live-file-not-archived');
    } finally {
      rmSync(join(sourceDir, 'favorites.json'), { force: true });
    }
  });
});

describe('ops-watch 告警降噪', () => {
  const issue = { code: 'backup', key: 'backup:missing', message: 'no backup' };

  it('无异常不发信；首次异常发 alert-new；冷却期内不重复；超过冷却重发；恢复发 recovery', () => {
    const t0 = 1_000_000;
    const hour = 3600 * 1000;

    expect(decideNotification(emptyState(), [], t0, 6 * hour).notify).toBeNull();

    const first = decideNotification(emptyState(), [issue], t0, 6 * hour);
    expect(first.notify).toBe('alert-new');
    expect(first.nextState.active).toEqual(['backup:missing']);

    const quiet = decideNotification(first.nextState, [issue], t0 + hour, 6 * hour);
    expect(quiet.notify).toBeNull();

    const repeat = decideNotification(first.nextState, [issue], t0 + 7 * hour, 6 * hour);
    expect(repeat.notify).toBe('alert-repeat');

    const recovered = decideNotification(first.nextState, [], t0 + 2 * hour, 6 * hour);
    expect(recovered.notify).toBe('recovery');
    expect(recovered.recoveries).toEqual(['backup:missing']);
    expect(recovered.nextState.active).toEqual([]);

    const second = decideNotification(recovered.nextState, [], t0 + 3 * hour, 6 * hour);
    expect(second.notify).toBeNull();
  });
});
