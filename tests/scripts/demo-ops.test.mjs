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


describe('演示管理员账号脚本（口令不入库）', () => {
  it('口令只从环境变量读取；--reset 更新哈希并清理会话，输出不含明文', () => {
    const work = join(dir, 'admin');
    mkdirSync(work, { recursive: true });
    const authFile = join(work, 'auth.json');
    writeFileSync(
      authFile,
      JSON.stringify({
        version: 1,
        users: [
          {
            id: 'usr_demo_admin_01',
            email: 'demo-admin@example.com',
            name: '站点管理员',
            passwordHash: 'old-hash',
            role: 'ADMIN',
            status: 'ACTIVE',
          },
        ],
        sessions: [
          { id: 's1', userId: 'usr_demo_admin_01', tokenHash: 'h1', expiresAt: new Date(Date.now() + 86400000).toISOString() },
          { id: 's2', userId: 'other', tokenHash: 'h2', expiresAt: new Date(Date.now() + 86400000).toISOString() },
        ],
        emailTokens: [],
      })
    );
    const env = { AUTH_DATA_FILE: authFile };

    const missing = runScript('ensure-demo-admin.mjs', ['--reset'], env);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('DEMO_ADMIN_PASSWORD');

    const weak = runScript('ensure-demo-admin.mjs', ['--reset'], { ...env, DEMO_ADMIN_PASSWORD: 'short' });
    expect(weak.status).toBe(2);

    const next = 'Strong-Pass-2026-xyz';
    const reset = runScript('ensure-demo-admin.mjs', ['--reset'], { ...env, DEMO_ADMIN_PASSWORD: next });
    expect(reset.status, reset.stderr).toBe(0);
    expect(reset.stdout + reset.stderr).not.toContain(next);
    const after = readJson(authFile);
    expect(after.users[0].passwordHash).not.toBe('old-hash');
    expect(after.sessions.map((item) => item.id)).toEqual(['s2']);

    // 已存在且未加 --reset：不改口令；加 --remove 删除
    const skip = runScript('ensure-demo-admin.mjs', [], { ...env, DEMO_ADMIN_PASSWORD: 'Another-Pass-2026' });
    expect(skip.status).toBe(0);
    expect(readJson(authFile).users[0].passwordHash).toBe(after.users[0].passwordHash);
    const removed = runScript('ensure-demo-admin.mjs', ['--remove'], env);
    expect(removed.status).toBe(0);
    expect(readJson(authFile).users).toHaveLength(0);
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

  it('--restore --retime 把过期 ORDER 与流水时间对齐到当前时间并更新基线哈希，未来时间不动', () => {
    const work = join(dir, 'retime');
    const dataDir = join(work, 'data');
    const baseline = join(work, 'baseline');
    const backups = join(work, 'backups');
    mkdirSync(join(dataDir, 'uploads'), { recursive: true });
    const oldOpen = new Date(Date.now() - 200 * 3600 * 1000).toISOString();
    const oldPaid = new Date(Date.parse(oldOpen) + 60 * 1000).toISOString();
    const oldUpdated = new Date(Date.parse(oldOpen) + 5 * 60 * 1000).toISOString();
    const future = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    writeFileSync(
      join(dataDir, 'auth.json'),
      JSON.stringify({ version: 1, users: [{ id: 'u1', createdAt: oldOpen }], sessions: [{ id: 's1', expiresAt: future }], emailTokens: [] })
    );
    writeFileSync(
      join(dataDir, 'orders.json'),
      JSON.stringify({
        version: 1,
        orders: [
          { id: 'o-open', status: 'OPEN', createdAt: oldOpen, updatedAt: oldOpen },
          { id: 'o-done', status: 'COMPLETED', createdAt: oldPaid, updatedAt: oldUpdated },
        ],
      })
    );
    writeFileSync(
      join(dataDir, 'payments.json'),
      JSON.stringify({
        version: 1,
        payments: [
          { id: 'pay_1', orderId: 'o-open', userId: 'u1', role: 'BUYER', amountCents: 1000, status: 'PAID', createdAt: oldOpen, paidAt: oldPaid, updatedAt: oldPaid },
        ],
      })
    );
    writeFileSync(join(dataDir, 'uploads.json'), JSON.stringify({ version: 1, files: [] }));

    const snap = runScript('demo-reset.mjs', ['--snapshot', '--data-dir', dataDir, '--baseline', baseline]);
    expect(snap.status, snap.stderr).toBe(0);

    // 未加 --yes 的预览不改基线、不写数据
    const before = readFileSync(join(baseline, 'baseline.json'), 'utf8');
    const preview = runScript('demo-reset.mjs', ['--restore', '--retime', '--data-dir', dataDir, '--baseline', baseline]);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain('--retime');
    expect(readFileSync(join(baseline, 'baseline.json'), 'utf8')).toBe(before);

    const restored = runScript('demo-reset.mjs', [
      '--restore',
      '--yes',
      '--retime',
      '--data-dir',
      dataDir,
      '--baseline',
      baseline,
      '--backup-dir',
      backups,
    ]);
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toContain('已重排基线时间');

    const orders = readJson(join(dataDir, 'orders.json')).orders;
    const open = orders.find((item) => item.id === 'o-open');
    const done = orders.find((item) => item.id === 'o-done');
    const openAgeMs = Date.now() - Date.parse(open.createdAt);
    // 最新 createdAt 对齐到 now-20m，OPEN 单与它相差 1 分钟 → 约 21 分钟前，不再过期。
    expect(openAgeMs).toBeGreaterThan(15 * 60 * 1000);
    expect(openAgeMs).toBeLessThan(30 * 60 * 1000);
    // 记录内相对先后保留（完成单创建比 OPEN 单晚 1 分钟、更新比创建晚 4 分钟）
    expect(Date.parse(done.createdAt) - Date.parse(open.createdAt)).toBe(60 * 1000);
    expect(Date.parse(done.updatedAt) - Date.parse(done.createdAt)).toBe(4 * 60 * 1000);
    const pay = readJson(join(dataDir, 'payments.json')).payments[0];
    expect(Date.parse(pay.paidAt) - Date.parse(pay.createdAt)).toBe(60 * 1000);
    // 未来时间不参与平移（会话仍有效）
    expect(readJson(join(dataDir, 'auth.json')).sessions[0].expiresAt).toBe(future);

    const manifest = readJson(join(baseline, 'baseline.json'));
    expect(Number.isFinite(Date.parse(manifest.retimedAt))).toBe(true);
    expect(manifest.retime.map((item) => item.name)).toEqual(expect.arrayContaining(['orders.json', 'payments.json']));
    const check = runScript('demo-reset.mjs', ['--check', '--data-dir', dataDir, '--baseline', baseline]);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain('与基线一致');
  });
});
