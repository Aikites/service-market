// 演示运维脚本测试：scripts/verify-demo-emails.mjs（演示账号邮箱验证）与 scripts/demo-reset.mjs（演示基线）。
// 全部在临时目录运行，不碰仓库 data/。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
let dir;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sm-demo-ops-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runScript(script, args, env = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

describe('演示账号邮箱验证脚本', () => {
  it('默认只预览；--yes 只标记白名单演示账号并先备份 auth.json', () => {
    const work = join(dir, 'emails');
    mkdirSync(work, { recursive: true });
    const authFile = join(work, 'auth.json');
    writeFileSync(
      authFile,
      JSON.stringify({
        version: 1,
        users: [
          { id: 'u1', email: 'liming@qq.com', name: '李明', status: 'ACTIVE', emailVerified: false },
          { id: 'u2', email: 'real-user@163.com', name: '路人', status: 'ACTIVE' },
          { id: 'u3', email: 'demo-admin@example.com', name: '管理员', status: 'ACTIVE', emailVerified: true },
        ],
        sessions: [],
        emailTokens: [],
      })
    );
    const env = { AUTH_DATA_FILE: authFile };

    const preview = runScript('verify-demo-emails.mjs', [], env);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain('liming@qq.com');
    expect(readJson(authFile).users[0].emailVerified).toBe(false);

    const backupDir = join(work, 'backups');
    const applied = runScript('verify-demo-emails.mjs', ['--yes', '--backup-dir', backupDir], env);
    expect(applied.status, applied.stderr).toBe(0);
    const users = readJson(authFile).users;
    expect(users.find((user) => user.email === 'liming@qq.com').emailVerified).toBe(true);
    expect(users.find((user) => user.email === 'real-user@163.com').emailVerified).toBe(false);
    expect(readJson(authFile).users.find((user) => user.id === 'u1').emailVerifiedAt).toBeTruthy();
    expect(readdirSync(backupDir).some((name) => /^auth\.pre-demo-email-verify-\d{14}\.json$/.test(name))).toBe(true);
  });
});


describe('演示基线快照与还原', () => {
  it('快照 → 修改 → 预览不动数据 → --yes 还原并保留还原前备份 → 校验一致', () => {
    const work = join(dir, 'reset');
    const dataDir = join(work, 'data');
    const baseline = join(work, 'baseline');
    const backups = join(work, 'backups');
    mkdirSync(join(dataDir, 'uploads'), { recursive: true });
    writeFileSync(join(dataDir, 'auth.json'), JSON.stringify({ version: 1, users: [{ id: 'u1' }], sessions: [], emailTokens: [] }));
    writeFileSync(join(dataDir, 'orders.json'), JSON.stringify({ version: 1, orders: [{ id: 'o1' }] }));
    writeFileSync(join(dataDir, 'uploads.json'), JSON.stringify({ version: 1, files: [] }));
    writeFileSync(join(dataDir, 'uploads', 'a.png'), 'baseline-image');

    const snap = runScript('demo-reset.mjs', ['--snapshot', '--data-dir', dataDir, '--baseline', baseline]);
    expect(snap.status, snap.stderr).toBe(0);
    expect(existsSync(join(baseline, 'baseline.json'))).toBe(true);
    expect(existsSync(join(baseline, 'uploads', 'a.png'))).toBe(true);

    const again = runScript('demo-reset.mjs', ['--snapshot', '--data-dir', dataDir, '--baseline', baseline]);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('--force');

    // 模拟演练产生的改动：订单变了、图片被删
    writeFileSync(join(dataDir, 'orders.json'), JSON.stringify({ version: 1, orders: [] }));
    rmSync(join(dataDir, 'uploads', 'a.png'));
    const dirty = runScript('demo-reset.mjs', ['--check', '--data-dir', dataDir, '--baseline', baseline]);
    expect(dirty.status).toBe(1);
    expect(dirty.stdout).toContain('orders.json');

    const preview = runScript('demo-reset.mjs', ['--restore', '--data-dir', dataDir, '--baseline', baseline]);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain('未加 --yes');
    expect(readJson(join(dataDir, 'orders.json')).orders).toHaveLength(0);

    const backupsMirror = join(work, 'backups-mirror');
    const restored = runScript('demo-reset.mjs', [
      '--restore',
      '--yes',
      '--data-dir',
      dataDir,
      '--baseline',
      baseline,
      '--backup-dir',
      backups,
      '--mirror-dir',
      backupsMirror,
    ]);
    expect(restored.status, restored.stderr).toBe(0);
    expect(readJson(join(dataDir, 'orders.json')).orders[0].id).toBe('o1');
    expect(readFileSync(join(dataDir, 'uploads', 'a.png'), 'utf8')).toBe('baseline-image');
    // 还原前备份存在（tar 归档）
    expect(readdirSync(backups).some((name) => /^data-\d{8}-\d{6}\.tar\.gz$/.test(name))).toBe(true);
    expect(readdirSync(backupsMirror).some((name) => /^data-\d{8}-\d{6}\.tar\.gz$/.test(name))).toBe(true);

    const clean = runScript('demo-reset.mjs', ['--check', '--data-dir', dataDir, '--baseline', baseline]);
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);
    expect(clean.stdout).toContain('与基线一致');
  });
});
