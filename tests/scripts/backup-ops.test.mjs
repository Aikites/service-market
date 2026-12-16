// tests/scripts/backup-ops.test.mjs —— 备份校验 / 镜像 / 恢复演练 / 日志切割 / 发布清单（v38）。
// 全部在系统临时目录里跑，不碰仓库 data/ 与 backups/。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, checkManifest, formatManifest, parseManifest } from '../../scripts/release-manifest.mjs';
import { rotateFile } from '../../scripts/log-rotate.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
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

function envFor(sourceDir, extra = {}) {
  const env = { ...process.env };
  for (const [key, name] of Object.entries(SOURCE_FILES)) env[key] = join(sourceDir, name);
  return { ...env, UPLOAD_DIR: join(sourceDir, 'no-uploads'), MAIL_OUTBOX_DIR: join(sourceDir, 'outbox'), ...extra };
}

function run(script, args = [], options = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    ...options,
  });
}

let work;
let source;
let env;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'sm-backupops-'));
  source = join(work, 'data');
  const seeded = run('seed.mjs', ['--yes', '--data-dir', source]);
  if (seeded.status !== 0) throw new Error(`seed 失败：${seeded.stderr}`);
  env = envFor(source);
}, 30000);

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('备份镜像与完整性校验', () => {
  it('--mirror 复制到镜像目录，backup-check 与 restore-drill 通过', () => {
    const outDir = join(work, 'bk');
    const mirrorDir = join(work, 'bk-mirror');
    const backup = run('backup.mjs', ['--out', outDir, '--mirror', mirrorDir, '--keep', '0'], { env });
    expect(backup.status).toBe(0);
    expect(backup.stdout).toContain('已镜像到');

    const archive = readdirSync(outDir).find((name) => name.endsWith('.tar.gz'));
    expect(archive).toBeTruthy();
    expect(existsSync(join(mirrorDir, archive))).toBe(true);
    expect(statSync(join(mirrorDir, archive)).size).toBe(statSync(join(outDir, archive)).size);

    const check = run('backup-check.mjs', ['--dir', outDir], { env });
    expect(check.status, check.stderr + check.stdout).toBe(0);
    expect(check.stdout).toContain('PASS');
    expect(check.stdout).toContain('当前数据文件无遗漏');

    const drill = run('restore-drill.mjs', ['--dir', outDir], { env });
    expect(drill.status, drill.stderr + drill.stdout).toBe(0);
    expect(drill.stdout).toContain('健康检查 ok');
    expect(drill.stdout).toContain('保证金对账 ok');
  }, 30000);

  it('现存数据文件没进归档时 backup-check 判失败（对应漏 payments.json 的旧故障）', () => {
    const outDir = join(work, 'bk-live');
    const backup = run('backup.mjs', ['--out', outDir, '--keep', '0'], { env });
    expect(backup.status).toBe(0);
    // 备份之后才出现的新业务文件（收藏）不在刚生成的归档里，必须被检查出来。
    writeFileSync(join(source, 'favorites.json'), '{"version":1,"items":[]}');
    try {
      const check = run('backup-check.mjs', ['--dir', outDir], { env });
      expect(check.status).toBe(1);
      expect(check.stderr).toContain('live-file-not-archived');
      expect(check.stderr).toContain('favorites.json');
      // 不比对当前 data/ 时归档本身仍算完整
      const isolated = run('backup-check.mjs', ['--dir', outDir, '--no-live-check'], { env });
      expect(isolated.status, isolated.stderr).toBe(0);
    } finally {
      rmSync(join(source, 'favorites.json'), { force: true });
    }
  }, 30000);

  it('归档内容被篡改时 backup-check 报 sha256 不一致', () => {
    const outDir = join(work, 'bk-good');
    const backup = run('backup.mjs', ['--out', outDir, '--keep', '0'], { env });
    expect(backup.status).toBe(0);
    const archive = readdirSync(outDir).find((name) => name.endsWith('.tar.gz'));

    const tamperDir = join(work, 'tamper');
    const stage = join(tamperDir, 'stage');
    mkdirSync(stage, { recursive: true });
    copyFileSync(join(outDir, archive), join(stage, 'x.tar.gz'));
    const unpack = spawnSync('tar', ['-xzf', 'x.tar.gz'], { cwd: stage, encoding: 'utf8' });
    expect(unpack.status).toBe(0);
    rmSync(join(stage, 'x.tar.gz'));
    const target = readdirSync(stage).find((name) => name.endsWith('.json') && name !== 'manifest.json');
    writeFileSync(join(stage, target), `${readFileSync(join(stage, target), 'utf8')} `);
    // 输出到上一级目录（相对路径），避免归档文件写在被归档目录里触发 file changed。
    const repack = spawnSync('tar', ['-czf', join('..', 'bad.tar.gz'), '.'], { cwd: stage, encoding: 'utf8' });
    expect(repack.status, repack.stderr).toBe(0);

    const check = run('backup-check.mjs', ['--archive', join(tamperDir, 'bad.tar.gz')], { env });
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('file-sha-mismatch');
  }, 30000);
});

describe('日志切割', () => {
  it('超限复制后截断，保留最近 keep 份，未超限不动', () => {
    const dir = join(work, 'logs');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'app.log');
    writeFileSync(log, '0123456789');
    expect(rotateFile(log, { maxBytes: 100, keep: 2 }).action).toBe('under-limit');
    expect(readFileSync(log, 'utf8')).toBe('0123456789');

    expect(rotateFile(log, { maxBytes: 5, keep: 2 })).toMatchObject({ action: 'rotated', size: 10 });
    expect(readFileSync(log, 'utf8')).toBe('');
    expect(readFileSync(`${log}.1`, 'utf8')).toBe('0123456789');

    writeFileSync(log, 'abcdefghij');
    rotateFile(log, { maxBytes: 5, keep: 2 });
    writeFileSync(log, 'klmnopqrst');
    rotateFile(log, { maxBytes: 5, keep: 2 });
    expect(readFileSync(`${log}.1`, 'utf8')).toBe('klmnopqrst');
    expect(readFileSync(`${log}.2`, 'utf8')).toBe('abcdefghij');
    expect(existsSync(`${log}.3`)).toBe(false);
    expect(readFileSync(log, 'utf8')).toBe('');
  });
});

describe('发布清单', () => {
  it('collect/build/check 覆盖 server.js、package.json、html、assets、src、scripts', () => {
    const dir = join(work, 'rel');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'src', 'x'), { recursive: true });
    mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
    mkdirSync(join(dir, 'tests'), { recursive: true });
    writeFileSync(join(dir, 'server.js'), 'export {};\n');
    writeFileSync(join(dir, 'package.json'), '{}\n');
    writeFileSync(join(dir, 'index.html'), '<!doctype html>\n');
    writeFileSync(join(dir, 'assets', 'nav.js'), '1;\n');
    writeFileSync(join(dir, 'src', 'x', 'a.mjs'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'scripts', 'lib', 'b.mjs'), 'export const b = 1;\n');
    writeFileSync(join(dir, 'tests', 'skip.test.mjs'), '// 不属于发布\n');

    const rows = buildManifest(dir);
    expect(rows.map((row) => row.path)).toEqual([
      'assets/nav.js',
      'index.html',
      'package.json',
      'scripts/lib/b.mjs',
      'server.js',
      'src/x/a.mjs',
    ]);
    expect(rows.every((row) => /^[0-9a-f]{64}$/.test(row.sha256))).toBe(true);

    const parsed = parseManifest(formatManifest(rows));
    expect(parsed).toEqual(rows);
    expect(checkManifest(dir, rows).ok).toBe(true);

    writeFileSync(join(dir, 'src', 'x', 'a.mjs'), 'export const a = 2;\n');
    const changed = checkManifest(dir, rows);
    expect(changed.ok).toBe(false);
    expect(changed.issues.map((issue) => issue.code)).toContain('mismatch');

    rmSync(join(dir, 'assets', 'nav.js'));
    const missing = checkManifest(dir, rows);
    expect(missing.issues.map((issue) => issue.code)).toContain('missing');
  });
});
