#!/usr/bin/env node
// scripts/demo-reset.mjs —— 演示数据基线：快照与一键还原（v40）。
//
// 答辩/演示前把站点恢复到「有内容且状态一致」的基线：演示账号、订单、帖子、保证金流水与
// 上传图片都回到快照时刻，演练中产生的测试注册/订单不会留在台面上。
//
// 用法：
//   node scripts/demo-reset.mjs --snapshot --baseline demo-baseline
//       把当前数据（13+1 份业务 JSON + uploads/ 图片）存成基线（已存在需加 --force 刷新）。
//   node scripts/demo-reset.mjs --restore --baseline ~/demo-baseline [--backup-dir ~/backups] [--mirror-dir ~/backups-mirror]
//       预览将还原哪些文件；加 --yes 才写入，写入前会先调用 backup.mjs 打包当前数据（可同时镜像）。
//   node scripts/demo-reset.mjs --check --baseline ~/demo-baseline
//       逐份比对 sha256，确认当前数据是否与基线一致（还原后自检用）。
//
// 通用参数：--data-dir <dir>（操作指定数据目录，演练/测试用；默认取当前环境配置的数据路径）。
// 运行中的单实例服务按文件 inode/mtime/size 失效读取缓存，还原后无需重启；建议还原后刷新页面。
//
// 退出码：0 成功/预览或一致 / 1 校验失败或写入失败 / 2 用法错误。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataSources } from './lib/backup-sources.mjs';
import { uploadDir } from '../src/uploads/service.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DATA_KEYS = {
  AUTH_DATA_FILE: 'auth.json',
  FORUM_DATA_FILE: 'forum.json',
  ORDERS_DATA_FILE: 'orders.json',
  MESSAGES_DATA_FILE: 'messages.json',
  REVIEWS_DATA_FILE: 'reviews.json',
  REPORTS_DATA_FILE: 'reports.json',
  RISK_DATA_FILE: 'risk.json',
  NOTIFICATIONS_DATA_FILE: 'notifications.json',
  SOCIAL_DATA_FILE: 'social.json',
  FAVORITES_DATA_FILE: 'favorites.json',
  PROFILES_DATA_FILE: 'profiles.json',
  SHARES_DATA_FILE: 'shares.json',
  PAYMENTS_DATA_FILE: 'payments.json',
  UPLOAD_INDEX_FILE: 'uploads.json',
};

function parseArgs(argv) {
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name, fallback = '') => {
    const index = argv.indexOf(name);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : fallback;
  };
  const dataDirRaw = option('--data-dir', '');
  const baselineRaw = option('--baseline', process.env.DEMO_BASELINE_DIR || join(ROOT, 'demo-baseline'));
  const backupRaw = option('--backup-dir', resolve(process.cwd(), 'backups'));
  const mirrorRaw = option('--mirror-dir', '');
  return {
    snapshot: hasFlag('--snapshot'),
    restore: hasFlag('--restore'),
    check: hasFlag('--check'),
    yes: hasFlag('--yes'),
    force: hasFlag('--force'),
    help: hasFlag('--help') || hasFlag('-h'),
    dataDir: dataDirRaw ? resolve(process.cwd(), dataDirRaw) : null,
    baseline: resolve(process.cwd(), baselineRaw),
    backupDir: resolve(process.cwd(), backupRaw),
    mirrorDir: mirrorRaw ? resolve(process.cwd(), mirrorRaw) : null,
  };
}

function applyDataDir(dataDir) {
  if (!dataDir) return;
  for (const [key, file] of Object.entries(DATA_KEYS)) {
    process.env[key] = join(dataDir, file);
  }
  process.env.UPLOAD_DIR = join(dataDir, 'uploads');
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function walkFiles(dir, base = dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, acc);
    else if (entry.isFile()) acc.push(relative(base, full).split(sep).join('/'));
  }
  return acc;
}

function assertSafeName(name) {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..' || name.includes('..')) {
    throw new Error(`基线条目名不合法：${name}`);
  }
}

function readManifest(baseline) {
  const file = join(baseline, 'baseline.json');
  if (!existsSync(file)) throw new Error(`找不到基线清单 ${file}，请先执行 --snapshot`);
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error(`基线清单格式不认识：${file}`);
  }
  for (const entry of manifest.files) assertSafeName(entry.name);
  for (const entry of (manifest.uploads && manifest.uploads.files) || []) {
    const parts = String(entry.name || '').split('/');
    if (!parts.length || parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part))) {
      throw new Error(`基线图片路径不合法：${entry.name}`);
    }
  }
  return manifest;
}

function verifyBaseline(baseline, manifest) {
  const problems = [];
  for (const entry of manifest.files) {
    const file = join(baseline, entry.name);
    if (!existsSync(file)) problems.push(`缺少文件 ${entry.name}`);
    else if (sha256(file) !== entry.sha256) problems.push(`${entry.name} 的 sha256 与清单不一致`);
  }
  for (const entry of (manifest.uploads && manifest.uploads.files) || []) {
    const file = join(baseline, 'uploads', entry.name);
    if (!existsSync(file)) problems.push(`缺少图片 uploads/${entry.name}`);
    else if (sha256(file) !== entry.sha256) problems.push(`uploads/${entry.name} 的 sha256 与清单不一致`);
  }
  if (problems.length) throw new Error(`基线校验失败：\n  - ${problems.slice(0, 10).join('\n  - ')}`);
}

function snapshot(args) {
  if (args.baseline === args.dataDir) throw new Error('--baseline 不能与 --data-dir 相同');
  if (existsSync(join(args.baseline, 'baseline.json')) && !args.force) {
    throw new Error(`基线已存在：${args.baseline}；确认要刷新请加 --force`);
  }
  const sources = dataSources();
  const present = sources.filter(([, file]) => existsSync(file));
  if (!present.length) throw new Error('当前数据目录没有任何业务 JSON，先别做快照');

  const stage = `${args.baseline}.tmp-${process.pid}`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const files = [];
  for (const [name, file] of present) {
    copyFileSync(file, join(stage, name));
    files.push({ name, size: statSync(file).size, sha256: sha256(file) });
  }
  const uploads = [];
  const imageDir = uploadDir();
  for (const rel of walkFiles(imageDir)) {
    const dest = join(stage, 'uploads', rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(imageDir, rel), dest);
    uploads.push({
      name: rel,
      size: statSync(join(imageDir, rel)).size,
      sha256: sha256(join(imageDir, rel)),
    });
  }
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    files,
    uploads: { count: uploads.length, files: uploads },
    skipped: sources.filter(([, file]) => !existsSync(file)).map(([name]) => name),
  };
  writeFileSync(join(stage, 'baseline.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  rmSync(args.baseline, { recursive: true, force: true });
  mkdirSync(dirname(args.baseline), { recursive: true });
  renameSync(stage, args.baseline);

  console.log(`[demo-reset] 已生成基线 ${args.baseline}`);
  console.log(`  业务 JSON ${files.length} 份：${files.map((item) => item.name).join(', ')}`);
  console.log(`  图片 ${uploads.length} 张${manifest.skipped.length ? `；当前未生成、未纳入：${manifest.skipped.join(', ')}` : ''}`);
}

function backupCurrent(args) {
  const current = dataSources().filter(([, file]) => existsSync(file));
  if (!current.length) return null;
  mkdirSync(args.backupDir, { recursive: true });
  const backupArgs = [join(ROOT, 'scripts', 'backup.mjs'), '--out', args.backupDir, '--keep', '0'];
  if (args.mirrorDir) backupArgs.push('--mirror', args.mirrorDir);
  const result = spawnSync(process.execPath, backupArgs, { cwd: ROOT, env: process.env, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`还原前备份失败，已中止：${(result.stderr || result.stdout || '').slice(-400)}`);
  }
  const line = (result.stdout || '').split(/\r?\n/).filter(Boolean).pop() || '';
  return { dir: args.backupDir, note: line };
}

function restore(args) {
  const manifest = readManifest(args.baseline);
  verifyBaseline(args.baseline, manifest);
  const uploads = (manifest.uploads && manifest.uploads.files) || [];
  console.log(`[demo-reset] 基线时间 ${manifest.createdAt}；将还原 ${manifest.files.length} 份 JSON + ${uploads.length} 张图片：`);
  for (const entry of manifest.files) console.log(`  - ${entry.name}（${entry.size} B）`);
  if (!args.yes) {
    console.log(`[demo-reset] 未加 --yes：只预览，不写文件。确认还原请重跑并加 --yes（会先备份当前数据到 ${args.backupDir}）。`);
    return;
  }

  const backup = backupCurrent(args);
  if (backup) console.log(`[demo-reset] 还原前备份已生成：${backup.dir}${backup.note ? `（${backup.note}）` : ''}`);

  const sources = dataSources();
  const nameToTarget = new Map(sources.map(([name, file]) => [name, file]));
  const targetUploadDir = uploadDir();
  for (const entry of manifest.files) {
    const target = nameToTarget.get(entry.name);
    if (!target) throw new Error(`当前数据配置里没有 ${entry.name}，无法还原`);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.demo-restore-${process.pid}.tmp`;
    copyFileSync(join(args.baseline, entry.name), tmp);
    renameSync(tmp, target);
  }
  for (const entry of uploads) {
    const dest = join(targetUploadDir, ...entry.name.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(args.baseline, 'uploads', ...entry.name.split('/')), dest);
  }
  console.log(`[demo-reset] 已还原 ${manifest.files.length} 份 JSON 与 ${uploads.length} 张图片。`);
  console.log('[demo-reset] 如站点正在运行：单实例按文件变化自动失效缓存，无需重启；打开页面刷新即可。');
}

function check(args) {
  const manifest = readManifest(args.baseline);
  verifyBaseline(args.baseline, manifest);
  const sources = dataSources();
  const current = new Map(sources.map(([name, file]) => [name, { file, exists: existsSync(file) }]));
  const diffs = [];
  let same = 0;
  for (const entry of manifest.files) {
    const item = current.get(entry.name);
    if (!item || !item.exists) {
      diffs.push(`缺少 ${entry.name}`);
      continue;
    }
    if (sha256(item.file) === entry.sha256) same += 1;
    else diffs.push(`${entry.name} 与基线不一致`);
  }
  const baselineNames = new Set(manifest.files.map((entry) => entry.name));
  for (const [name, item] of current) {
    if (item.exists && !baselineNames.has(name)) diffs.push(`${name} 是基线之后新增的`);
  }
  let uploadMissing = 0;
  let uploadDiff = 0;
  const uploads = (manifest.uploads && manifest.uploads.files) || [];
  for (const entry of uploads) {
    const file = join(uploadDir(), ...entry.name.split('/'));
    if (!existsSync(file)) uploadMissing += 1;
    else if (sha256(file) !== entry.sha256) uploadDiff += 1;
  }
  if (diffs.length || uploadMissing || uploadDiff) {
    console.log(`[demo-reset] 不一致：JSON 相同 ${same}/${manifest.files.length}；图片缺失 ${uploadMissing}、变化 ${uploadDiff}`);
    for (const diff of diffs) console.log(`  - ${diff}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[demo-reset] 与基线一致：JSON ${manifest.files.length} 份、图片 ${uploads.length} 张 sha256 全部相同。`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.snapshot && !args.restore && !args.check)) {
    console.log(
      '用法: node scripts/demo-reset.mjs --snapshot|--restore|--check [--baseline <dir>] [--data-dir <dir>] [--backup-dir <dir>] [--mirror-dir <dir>] [--yes] [--force]'
    );
    if (args.help) return;
    process.exitCode = 2;
    return;
  }
  const picked = [args.snapshot, args.restore, args.check].filter(Boolean).length;
  if (picked > 1) {
    console.error('[demo-reset] --snapshot / --restore / --check 一次只能选一个');
    process.exitCode = 2;
    return;
  }
  applyDataDir(args.dataDir);
  if (args.snapshot) snapshot(args);
  else if (args.restore) restore(args);
  else check(args);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(`[demo-reset] 失败：${error && error.message ? error.message : error}`);
    process.exitCode = 1;
  }
}
