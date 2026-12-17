#!/usr/bin/env node
// scripts/ops-watch.mjs —— 运维巡检与主动告警（v38）。
//
// 每 10 分钟由 cron 跑一次（本地手动也行），检查八件事并在异常时发邮件：
//   1. 健康检查：GET <base>/api/health 必须 200 且 {"ok":true,"data":"ok"}；
//   2. 磁盘占用：数据/备份所在分区使用率不超过 OPS_DISK_WARN_PCT（默认 85%）；
//   3. 最新备份：backups/ 里最新 data-*.tar.gz 距今不超过 OPS_BACKUP_MAX_AGE_HOURS（默认 26h），
//      且通过 backup-check 的完整性与「现存数据文件无遗漏」检查；
//   4. 异地镜像（配置了 OPS_MIRROR_DIR 才查）：镜像目录里要有同名的最新归档；
//   5. 数据体积（v39）：任一 JSON 数据文件超过 OPS_DATA_MAX_MB（默认 20MB）时告警，
//      这是 docs/runbook.md §7 约定的迁移触发条件之一；
//   6. 账号 SLA（v39）：实名待审超过 OPS_REVIEW_SLA_HOURS（默认 24h）、注销冷静期已届满
//      仍未清理的账号数，提醒管理员及时处理（管理台「实名」「用户」两个页签）；
//   7. 渠道退款（v43）：refund.status=FAILED 且转人工/无下次重试（refund:failed）、
//      refund.status=PENDING 超过 OPS_REFUND_STUCK_MINUTES（默认 30 分钟，refund:stuck），
//      用 scripts/pay-refunds.mjs --retry <payId> 重推；
//   8. 日终对账（v43）：检查 OPS_RECONCILE_DIR（默认 reports/reconcile）里应有日期的 reconcile-<date>.json：
//      缺失报 reconcile:missing、有差异报 reconcile:diff。应有日期 = 北京时间昨天（00:00–03:00 宽限期内为前天，
//      等 02:10 的 pay-reconcile 完成）；OPS_RECONCILE_REQUIRED=0 可关闭该检查。
//
// 告警降噪：问题集合变化时立刻发；持续异常按 OPS_ALERT_COOLDOWN_MINUTES（默认 360）重发一次；
// 从异常恢复为正常时发一封「已恢复」。状态记在 OPS_STATE_FILE（默认 data/.ops-watch-state.json）。
//
// 收件人：OPS_ALERT_EMAIL，未配置时退回 SMTP_FROM（线上即站点自己的 QQ 邮箱）。
// 未配置 SMTP_HOST 时 sendMail 会写 data/outbox，不会真的发信（仅日志可见）。
// 群机器人（v41）：配置 OPS_ALERT_WEBHOOK_URL 后与邮件并行推送；OPS_ALERT_WEBHOOK_TYPE=auto|wecom|dingtalk|feishu|generic，
// auto 按域名识别（qyapi.weixin.qq.com / oapi.dingtalk.com / open.feishu.cn 或 larksuite.com），其余按 generic。
// 异地/NAS（v41）：配置 OPS_OFFSITE_DIR（挂载的 NAS/异地同步目录）后，最新归档也必须已同步到该目录。
//
// 用法：
//   node scripts/ops-watch.mjs                       # 巡检并按需发信
//   node scripts/ops-watch.mjs --dry-run             # 只打印检查结果，不发信、不写状态
//   node scripts/ops-watch.mjs --base http://127.0.0.1:9022 --backup-dir backups --json
//
// 退出码：0 无异常 / 1 有异常 / 2 用法错误。

import { existsSync, mkdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendMail } from '../src/auth/mailer.mjs';
import { dataSources } from './lib/backup-sources.mjs';
import { inspectArchive, newestArchive } from './backup-check.mjs';

function positive(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function opsConfig(overrides = {}) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  return {
    baseUrl: String(overrides.baseUrl || process.env.OPS_BASE_URL || 'http://127.0.0.1:9022').replace(/\/+$/, ''),
    backupDir: resolve(overrides.backupDir || process.env.OPS_BACKUP_DIR || join(root, 'backups')),
    mirrorDir: overrides.mirrorDir || process.env.OPS_MIRROR_DIR || '',
    offsiteDir: overrides.offsiteDir || process.env.OPS_OFFSITE_DIR || '',
    diskPath: overrides.diskPath || process.env.OPS_DISK_PATH || '',
    reconcileDir: resolve(overrides.reconcileDir || process.env.OPS_RECONCILE_DIR || join(root, 'reports/reconcile')),
    reconcileRequired:
      overrides.reconcileRequired !== undefined
        ? overrides.reconcileRequired !== false
        : !['0', 'false', 'off', 'no'].includes(String(process.env.OPS_RECONCILE_REQUIRED || '').trim().toLowerCase()),
    refundStuckMs: positive(overrides.refundStuckMinutes || process.env.OPS_REFUND_STUCK_MINUTES, 30) * 60 * 1000,
    stateFile: resolve(overrides.stateFile || process.env.OPS_STATE_FILE || join(root, 'data/.ops-watch-state.json')),
    maxAgeHours: positive(overrides.maxAgeHours || process.env.OPS_BACKUP_MAX_AGE_HOURS, 26),
    diskWarnPct: positive(overrides.diskWarnPct || process.env.OPS_DISK_WARN_PCT, 85),
    dataMaxMb: positive(overrides.dataMaxMb || process.env.OPS_DATA_MAX_MB, 20),
    reviewSlaHours: positive(overrides.reviewSlaHours || process.env.OPS_REVIEW_SLA_HOURS, 24),
    cooldownMs: positive(overrides.cooldownMs || process.env.OPS_ALERT_COOLDOWN_MINUTES, 360) * 60 * 1000,
    to: overrides.to || process.env.OPS_ALERT_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER || '',
    webhookUrl: overrides.webhookUrl || process.env.OPS_ALERT_WEBHOOK_URL || '',
    webhookType: overrides.webhookType || process.env.OPS_ALERT_WEBHOOK_TYPE || 'auto',
  };
}

async function checkHealth(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(6000) });
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }
    if (response.status === 200 && payload.ok === true && payload.data === 'ok') return [];
    return [
      {
        code: 'health',
        key: `health:${response.status}:${JSON.stringify(payload.broken || payload.data || null)}`,
        message: `健康检查异常：HTTP ${response.status}，响应 ${JSON.stringify(payload).slice(0, 200)}`,
      },
    ];
  } catch (error) {
    return [
      {
        code: 'health',
        key: `health:unreachable:${error && error.name ? error.name : 'Error'}`,
        message: `健康检查请求失败：${error && error.message ? error.message : error}`,
      },
    ];
  }
}

function checkDisk(diskPath, diskWarnPct) {
  if (!diskPath) return [];
  try {
    const stats = statfsSync(diskPath);
    const total = Number(stats.blocks) * Number(stats.bsize);
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (!(total > 0)) return [];
    const pct = Math.round(((total - free) / total) * 1000) / 10;
    if (pct <= diskWarnPct) return [];
    return [
      {
        code: 'disk',
        key: `disk:${pct > diskWarnPct + 5 ? 'critical' : 'warn'}`,
        message: `磁盘占用 ${pct}% 超过阈值 ${diskWarnPct}%（${diskPath}，剩余 ${(free / 1024 / 1024 / 1024).toFixed(1)} GiB）`,
      },
    ];
  } catch (error) {
    return [{ code: 'disk', key: 'disk:stat-failed', message: `无法读取磁盘使用率（${diskPath}）：${error && error.message ? error.message : error}` }];
  }
}

function readJsonFile(file) {
  if (!file || !existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 数据文件体积：超过阈值说明 JSON 单文件方案快要到瓶颈，应启动迁移评估（见 runbook §7）。
function checkDataSize(sources, maxMb) {
  const limitBytes = maxMb * 1024 * 1024;
  const issues = [];
  for (const [name, file] of sources) {
    let size = 0;
    try {
      if (existsSync(file)) size = statSync(file).size;
    } catch {
      continue;
    }
    if (size > limitBytes) {
      issues.push({
        code: 'data-size',
        key: `data-size:${name}`,
        message: `数据文件 ${name} 已达 ${(size / 1024 / 1024).toFixed(1)} MB（阈值 ${maxMb} MB），达到迁移 SQLite/Postgres 的评估条件（docs/runbook.md §7）`,
      });
    }
  }
  return issues;
}

// 账号 SLA：实名待审超时、注销冷静期届满未清理。只读 auth.json，不修改任何数据。
function checkAccountSla({ authFile, now, reviewSlaHours }) {
  const issues = [];
  const data = readJsonFile(authFile);
  const users = data && Array.isArray(data.users) ? data.users : [];
  const nowMs = Number.isFinite(now) ? now : Date.now();
  let overdueRealname = 0;
  let oldestRealnameHours = 0;
  let dueDeletions = 0;
  for (const user of users) {
    const record = user && user.realname;
    if (record && record.status === 'PENDING') {
      const submitted = Date.parse(record.submittedAt || '');
      if (Number.isFinite(submitted)) {
        const hours = (nowMs - submitted) / 3600000;
        if (hours > reviewSlaHours) {
          overdueRealname += 1;
          oldestRealnameHours = Math.max(oldestRealnameHours, hours);
        }
      }
    }
    if (user && user.deletionScheduledAt) {
      const due = Date.parse(user.deletionScheduledAt);
      if (Number.isFinite(due) && due <= nowMs) dueDeletions += 1;
    }
  }
  if (overdueRealname > 0) {
    issues.push({
      code: 'review',
      key: 'review:realname-sla',
      message: `实名待审 ${overdueRealname} 人已超过 ${reviewSlaHours}h（最长 ${oldestRealnameHours.toFixed(1)}h），请到管理台「实名」页签审核`,
    });
  }
  if (dueDeletions > 0) {
    issues.push({
      code: 'account',
      key: 'account:deletion-due',
      message: `注销冷静期已届满 ${dueDeletions} 个账号尚未清理，请到管理台「用户」执行「完成注销清理」`,
    });
  }
  return issues;
}

function checkBackup({ backupDir, now, maxAgeHours }) {
  const issues = [];
  const newest = newestArchive(backupDir);
  if (!newest) {
    issues.push({ code: 'backup', key: 'backup:missing', message: `备份目录 ${backupDir} 里没有 data-*.tar.gz 归档` });
    return { issues, newest: null };
  }
  let mtimeMs = now;
  try {
    mtimeMs = statSync(newest).mtimeMs;
  } catch {
    mtimeMs = now;
  }
  const ageHours = (now - mtimeMs) / 3600000;
  if (ageHours > maxAgeHours) {
    issues.push({
      code: 'backup',
      key: 'backup:stale',
      message: `最新备份 ${newest.split(/[\\/]/).pop()} 已 ${ageHours.toFixed(1)} 小时未更新（阈值 ${maxAgeHours}h）`,
    });
  }
  const checked = inspectArchive(newest, { liveSources: dataSources(), liveCheck: true });
  for (const issue of checked.issues) {
    issues.push({ code: 'backup', key: `backup:${issue.code}`, message: `备份归档异常：${issue.message}` });
  }
  return { issues, newest };
}

function checkMirror({ backupDir, mirrorDir, newest }) {
  if (!mirrorDir) return [];
  if (!newest) return [];
  const name = newest.split(/[\\/]/).pop();
  const mirrorFile = join(mirrorDir, name);
  if (existsSync(mirrorFile)) return [];
  return [
    {
      code: 'mirror',
      key: 'mirror:missing',
      message: `镜像目录 ${mirrorDir} 缺少最新归档 ${name}（主备份存在，但尚未同步过去）`,
    },
  ];
}

function checkOffsite({ offsiteDir, newest }) {
  if (!offsiteDir || !newest) return [];
  const name = newest.split(/[\\/]/).pop();
  const offsiteFile = join(offsiteDir, name);
  if (existsSync(offsiteFile)) return [];
  return [
    {
      code: 'offsite',
      key: 'offsite:missing',
      message: `异地/NAS 目录 ${offsiteDir} 缺少最新归档 ${name}（运行 scripts/offsite-sync.mjs 同步到独立介质）`,
    },
  ];
}

export const WEBHOOK_TYPES = ['auto', 'wecom', 'dingtalk', 'feishu', 'generic'];

export function webhookTypeFor(url, configured = 'auto') {
  const wanted = String(configured || 'auto').trim().toLowerCase();
  if (wanted !== 'auto' && WEBHOOK_TYPES.includes(wanted)) return wanted;
  let host = '';
  try {
    host = new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    host = '';
  }
  if (host === 'qyapi.weixin.qq.com') return 'wecom';
  if (host === 'oapi.dingtalk.com') return 'dingtalk';
  if (host === 'open.feishu.cn' || host.endsWith('.feishu.cn') || host === 'open.larksuite.com' || host.endsWith('.larksuite.com')) {
    return 'feishu';
  }
  return 'generic';
}

export function buildWebhookPayload(type, { subject, text } = {}) {
  const content = `${subject || '巡检通知'}\n${text || ''}`.trim().slice(0, 3800);
  if (type === 'wecom') return { msgtype: 'text', text: { content } };
  if (type === 'dingtalk') return { msgtype: 'text', text: { content } };
  if (type === 'feishu') return { msg_type: 'text', content: { text: content } };
  return { source: 'ops-watch', subject: subject || '', text: text || '', ts: new Date().toISOString() };
}

// 推送一条群机器人消息；返回结果对象，不抛异常，邮件与 webhook 互不阻塞。
export async function sendWebhook({ url, type = 'auto', subject, text, fetchImpl = fetch } = {}) {
  if (!url) return { ok: false, skipped: true, detail: 'no-webhook-url' };
  const resolved = webhookTypeFor(url, type);
  const payload = buildWebhookPayload(resolved, { subject, text });
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const raw = await response.text();
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
    let ok = response.ok;
    if (ok && resolved === 'wecom' && data && data.errcode !== undefined && data.errcode !== 0) ok = false;
    if (ok && resolved === 'dingtalk' && data && data.errcode !== undefined && data.errcode !== 0) ok = false;
    if (ok && resolved === 'feishu' && data && data.code !== undefined && data.code !== 0) ok = false;
    return {
      ok,
      type: resolved,
      status: response.status,
      detail: ok ? 'sent' : `HTTP ${response.status}${data && data.errmsg ? ` ${String(data.errmsg).slice(0, 120)}` : ''}`,
    };
  } catch (error) {
    return { ok: false, type: resolved, status: 0, detail: error && error.message ? String(error.message).slice(0, 160) : 'request-failed' };
  }
}

// 渠道退款巡检（v43）：转人工的失败退款与长时间未确认的 PENDING 退款。
function checkRefunds({ paymentsFile, now, stuckMs }) {
  const issues = [];
  const data = readJsonFile(paymentsFile);
  const payments = data && Array.isArray(data.payments) ? data.payments : [];
  const nowMs = Number.isFinite(now) ? now : Date.now();
  let failed = 0;
  let stuck = 0;
  let oldestStuckHours = 0;
  const samples = [];
  for (const payment of payments) {
    const refund = payment && payment.refund;
    if (!refund || typeof refund !== 'object') continue;
    const failedNow =
      (refund.status === 'FAILED' && (refund.manual === true || !refund.nextTryAt)) ||
      (refund.manual === true && refund.status !== 'SUCCESS' && refund.status !== 'PENDING');
    if (failedNow) {
      failed += 1;
      if (samples.length < 3) samples.push(`${payment.id} ${refund.no || ''} ${String(refund.error || '失败').slice(0, 40)}`);
      continue;
    }
    if (refund.status === 'PENDING') {
      const since = Date.parse(refund.requestedAt || payment.refundedAt || payment.updatedAt || payment.createdAt || '');
      if (Number.isFinite(since)) {
        const ageMs = nowMs - since;
        if (ageMs > stuckMs) {
          stuck += 1;
          oldestStuckHours = Math.max(oldestStuckHours, ageMs / 3600000);
        }
      }
    }
  }
  if (failed > 0) {
    issues.push({
      code: 'refund',
      key: 'refund:failed',
      message: `渠道退款有 ${failed} 笔异常/转人工（如 ${samples.join('；')}），用 scripts/pay-refunds.mjs --retry <payId> 重推，见 docs/runbook.md §2.8`,
    });
  }
  if (stuck > 0) {
    issues.push({
      code: 'refund',
      key: 'refund:stuck',
      message: `渠道退款有 ${stuck} 笔超过 ${Math.round(stuckMs / 60000)} 分钟仍为 PENDING（最长 ${oldestStuckHours.toFixed(1)}h），检查退款 worker 与渠道回调/查询`,
    });
  }
  return issues;
}

// 日终对账应有日期（北京时间）：00:00–03:00 宽限期内仍看前天，等 02:10 的 pay-reconcile 生成昨天报告。
export function reconcileReportDate(now = Date.now()) {
  const beijing = new Date(now + 8 * 3600 * 1000);
  const hour = beijing.getUTCHours();
  const daysBack = hour < 3 ? 2 : 1;
  return new Date(now + 8 * 3600 * 1000 - daysBack * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

function checkReconcile({ reconcileDir, now, required }) {
  if (!required) return [];
  const date = reconcileReportDate(now);
  const file = join(reconcileDir, `reconcile-${date}.json`);
  if (!existsSync(file)) {
    return [
      {
        code: 'reconcile',
        key: 'reconcile:missing',
        message: `缺少 ${date} 的渠道对账报告 ${file}（运行 scripts/pay-reconcile.mjs --date ${date}，见 docs/runbook.md §2.9）`,
      },
    ];
  }
  const report = readJsonFile(file);
  if (!report || typeof report !== 'object') {
    return [{ code: 'reconcile', key: 'reconcile:missing', message: `对账报告 ${file} 无法解析，请重新运行 scripts/pay-reconcile.mjs --date ${date}` }];
  }
  const total = Number(report.summary && report.summary.diffs);
  const diffs = Array.isArray(report.diffs) ? report.diffs : [];
  if (report.ok === false || (Number.isFinite(total) && total > 0) || diffs.length > 0) {
    const count = Number.isFinite(total) && total > 0 ? total : diffs.length;
    const sample = diffs.slice(0, 2).map((item) => `[${item.type}] ${String(item.message || item.key || '').slice(0, 80)}`);
    return [
      {
        code: 'reconcile',
        key: 'reconcile:diff',
        message: `${date} 渠道对账有 ${count} 项差异${sample.length ? `（${sample.join('；')}）` : ''}，见 ${file}，先核对再按 docs/runbook.md §2.9 处理`,
      },
    ];
  }
  return [];
}

// 汇总所有检查；不写任何文件、不发信，便于测试与 --dry-run。
export async function evaluateOps(config, { now = Date.now() } = {}) {
  const issues = [];
  const sources = dataSources();
  issues.push(...(await checkHealth(config.baseUrl)));
  issues.push(...checkDisk(config.diskPath, config.diskWarnPct));
  issues.push(...checkDataSize(sources, config.dataMaxMb ?? 20));
  const authEntry = sources.find(([name]) => name === 'auth.json');
  issues.push(
    ...checkAccountSla({
      authFile: authEntry ? authEntry[1] : '',
      now,
      reviewSlaHours: config.reviewSlaHours ?? 24,
    })
  );
  const backup = checkBackup({ backupDir: config.backupDir, now, maxAgeHours: config.maxAgeHours });
  issues.push(...backup.issues);
  issues.push(...checkMirror({ mirrorDir: config.mirrorDir, newest: backup.newest }));
  issues.push(...checkOffsite({ offsiteDir: config.offsiteDir, newest: backup.newest }));
  const paymentsEntry = sources.find(([name]) => name === 'payments.json');
  issues.push(
    ...checkRefunds({
      paymentsFile: paymentsEntry ? paymentsEntry[1] : '',
      now,
      stuckMs: config.refundStuckMs ?? 30 * 60 * 1000,
    })
  );
  issues.push(
    ...checkReconcile({
      reconcileDir: config.reconcileDir,
      now,
      required: config.reconcileRequired !== false,
    })
  );
  return { ok: issues.length === 0, issues, newestArchive: backup.newest };
}

export function emptyState() {
  return { active: [], reportedAt: {} };
}

export function readState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      active: Array.isArray(parsed.active) ? parsed.active.filter((item) => typeof item === 'string') : [],
      reportedAt: parsed.reportedAt && typeof parsed.reportedAt === 'object' ? parsed.reportedAt : {},
    };
  } catch {
    return emptyState();
  }
}

// 根据上一次状态与本次问题集合，决定是否发信、发什么、下一份状态是什么。
export function decideNotification(state, issues, now, cooldownMs) {
  const keys = issues.map((issue) => issue.key);
  const previous = new Set(state.active || []);
  const added = keys.filter((key) => !previous.has(key));
  const nextState = { active: keys, reportedAt: { ...(state.reportedAt || {}) } };

  if (keys.length === 0) {
    if (previous.size > 0) {
      return { notify: 'recovery', recoveries: Array.from(previous), nextState, keys };
    }
    return { notify: null, recoveries: [], nextState, keys };
  }

  const lastSent = Number(state.reportedAt && state.reportedAt['*']) || 0;
  const cooledDown = now - lastSent >= cooldownMs;
  const shouldNotify = added.length > 0 || cooledDown;
  if (!shouldNotify) return { notify: null, recoveries: [], nextState, keys };

  nextState.reportedAt['*'] = now;
  return { notify: added.length > 0 ? 'alert-new' : 'alert-repeat', added, nextState, keys };
}

export function buildMessage({ notify, issues, recoveries = [], config, newestArchive }) {
  const subjectPrefix = process.env.OPS_ALERT_SUBJECT_PREFIX || '[交易站点巡检]';
  const host = new URL(config.baseUrl).host;
  if (notify === 'recovery') {
    return {
      subject: `${subjectPrefix} ${host} 已恢复`,
      text: [`巡检已恢复正常（${new Date().toISOString()}）。`, '', `之前异常项：`, ...recoveries.map((key) => `- ${key}`), ''].join('\n'),
    };
  }
  const lines = [
    `站点 ${config.baseUrl} 巡检发现 ${issues.length} 项异常（${new Date().toISOString()}）：`,
    '',
    ...issues.map((issue) => `- [${issue.code}] ${issue.message}`),
    '',
    `最新备份归档：${newestArchive || '(无)'}`,
    `备份目录：${config.backupDir}${config.mirrorDir ? `；镜像目录：${config.mirrorDir}` : ''}`,
    '',
    '处理建议：健康检查失败看 ~/watchdog.log 与 ~/app.log；备份异常看 ~/backup.log 并手动跑一次 scripts/backup.mjs；',
    '实名/注销提醒请登录管理台处理；数据体积告警请按 docs/runbook.md §7 评估迁移。',
  ];
  return { subject: `${subjectPrefix} ${host} ${notify === 'alert-repeat' ? '持续异常' : '发现异常'}（${issues.length} 项）`, text: lines.join('\n') };
}

function writeState(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8' });
  } catch (error) {
    console.error('[ops-watch] 写入状态文件失败：', error && error.message ? error.message : error);
  }
}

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

async function main() {
  const { hasFlag, option } = parseArgs(process.argv.slice(2));
  if (hasFlag('--help') || hasFlag('-h')) {
    console.log('用法: node scripts/ops-watch.mjs [--base <url>] [--backup-dir <dir>] [--mirror-dir <dir>] [--offsite-dir <dir>] [--reconcile-dir <dir>] [--disk-path <path>] [--to <email>] [--webhook-url <url>] [--webhook-type auto|wecom|dingtalk|feishu|generic] [--dry-run] [--json]');
    process.exit(0);
  }
  const dryRun = hasFlag('--dry-run');
  const config = opsConfig({
    baseUrl: option('--base', ''),
    backupDir: option('--backup-dir', '') || undefined,
    mirrorDir: option('--mirror-dir', '') || undefined,
    offsiteDir: option('--offsite-dir', '') || undefined,
    reconcileDir: option('--reconcile-dir', '') || undefined,
    diskPath: option('--disk-path', ''),
    to: option('--to', '') || undefined,
    webhookUrl: option('--webhook-url', '') || undefined,
    webhookType: option('--webhook-type', '') || undefined,
  });
  const now = Date.now();
  const result = await evaluateOps(config, { now });
  const state = dryRun ? emptyState() : readState(config.stateFile);
  const decision = decideNotification(state, result.issues, now, config.cooldownMs);

  let mail = null;
  let webhook = null;
  if (decision.notify && !dryRun) {
    const message = buildMessage({ notify: decision.notify, issues: result.issues, recoveries: decision.recoveries, config, newestArchive: result.newestArchive });
    if (!config.to) {
      console.error('[ops-watch] 已判定需要发信，但没有收件人（配置 OPS_ALERT_EMAIL 或 SMTP_FROM）');
    } else {
      try {
        const sent = await sendMail({ to: config.to, subject: message.subject, text: message.text });
        mail = { to: config.to, subject: message.subject, delivered: sent.delivered };
      } catch (error) {
        console.error('[ops-watch] 告警邮件发送失败：', error && error.message ? error.message : error);
        mail = { to: config.to, subject: message.subject, delivered: 'failed' };
      }
    }
    if (config.webhookUrl) {
      const pushed = await sendWebhook({ url: config.webhookUrl, type: config.webhookType, subject: message.subject, text: message.text });
      webhook = { type: pushed.type, delivered: pushed.ok ? 'sent' : 'failed', status: pushed.status, detail: pushed.detail };
      if (!pushed.ok) console.error(`[ops-watch] 群机器人告警发送失败：${pushed.type} ${pushed.detail}`);
    }
    writeState(config.stateFile, decision.nextState);
  } else if (!result.ok && decision.notify && dryRun) {
    const message = buildMessage({ notify: decision.notify, issues: result.issues, recoveries: decision.recoveries, config, newestArchive: result.newestArchive });
    mail = { to: config.to, subject: message.subject, delivered: 'dry-run' };
    if (config.webhookUrl) webhook = { type: webhookTypeFor(config.webhookUrl, config.webhookType), delivered: 'dry-run' };
  }

  if (hasFlag('--json')) {
    console.log(JSON.stringify({ ok: result.ok, issues: result.issues, newestArchive: result.newestArchive, notify: decision.notify, mail, webhook }, null, 2));
  } else if (result.ok) {
    console.log(`[ops-watch] OK ${new Date(now).toISOString()} 健康、磁盘、备份、镜像、异地目录、数据体积、账号 SLA、渠道退款与日终对账均正常${decision.notify === 'recovery' ? '（恢复通知已发送）' : ''}`);
  } else {
    const notified = [mail, webhook].filter(Boolean).map((item) => item.delivered).join('/');
    console.error(`[ops-watch] FAIL ${new Date(now).toISOString()} ${result.issues.length} 项异常${notified ? `，通知：${notified}` : ''}`);
    for (const issue of result.issues) console.error(`  - [${issue.code}] ${issue.message}`);
  }
  process.exit(result.ok ? 0 : 1);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error('[ops-watch] 未处理异常：', error && error.stack ? error.stack : error);
    process.exit(1);
  });
}
