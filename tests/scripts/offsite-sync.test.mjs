// tests/scripts/offsite-sync.test.mjs —— 异地/NAS 同步脚本（v41）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTarget } from '../../scripts/offsite-sync.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
let work;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'sm-offsite-'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function run(args, env = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'scripts', 'offsite-sync.mjs'), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function sha(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

describe('异地/NAS 同步', () => {
  it('parseTarget 区分本地目录、rclone 与 rsync，缺目标或格式错报错', () => {
    expect(parseTarget('/mnt/nas/backup').kind).toBe('local');
    expect(parseTarget('rclone:nas:backup').kind).toBe('rclone');
    expect(parseTarget('rsync:u@h:/srv/backup').kind).toBe('rsync');
    expect(parseTarget('').kind).toBe('none');
    expect(() => parseTarget('rclone:missing-remote-name')).toThrow();
    expect(() => parseTarget('rsync:missing-host')).toThrow();
  });

  it('复制最新归档到本地/NAS 目录并 sha256 校验；按 --keep 清理旧副本；重复执行幂等', () => {
    const from = join(work, 'backups');
    const to = join(work, 'nas', 'backup');
    mkdirSync(from, { recursive: true });
    const names = ['data-20261216-030000.tar.gz', 'data-20261217-030000.tar.gz', 'data-20261218-030000.tar.gz'];
    for (const name of names) writeFileSync(join(from, name), `archive-${name}`);
    // 目标目录已有三份旧副本：同步最新一份后共 4 份，按 --keep 2 清掉最旧两份
    mkdirSync(to, { recursive: true });
    for (const old of ['data-20261214-030000.tar.gz', 'data-20261215-030000.tar.gz', 'data-20261216-030000.tar.gz']) {
      writeFileSync(join(to, old), `old-${old}`);
    }

    const first = run(['--from', from, '--to', to, '--keep', '2', '--json']);
    expect(first.status, first.stderr).toBe(0);
    const payload = JSON.parse(first.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.kind).toBe('local');
    expect(payload.verified).toBe('sha256');
    expect(payload.pruned).toBe(2); // 14、15 两份旧副本被清理，保留 16 与 18
    const left = readdirSync(to).filter((name) => name.endsWith('.tar.gz')).sort();
    expect(left).toEqual(['data-20261216-030000.tar.gz', 'data-20261218-030000.tar.gz']);
    expect(sha(join(to, 'data-20261218-030000.tar.gz'))).toBe(sha(join(from, 'data-20261218-030000.tar.gz')));

    const second = run(['--from', from, '--to', to, '--keep', '2', '--json']);
    expect(second.status, second.stderr).toBe(0);
    const again = JSON.parse(second.stdout);
    expect(again.verified).toBe('already-present');
    expect(again.pruned).toBe(0);

    // 环境变量提供目标 + dry-run 不创建文件
    const dryDir = join(work, 'dry-target');
    const dry = run(['--from', from, '--dry-run', '--json'], { OPS_OFFSITE_TARGET: dryDir });
    expect(dry.status).toBe(0);
    expect(JSON.parse(dry.stdout).dryRun).toBe(true);
    expect(existsSync(dryDir)).toBe(false);
  });

  it('缺源归档/缺目标返回 2，不创建目标；--archive 可指定源文件', () => {
    const empty = join(work, 'empty');
    mkdirSync(empty, { recursive: true });
    expect(run(['--from', empty, '--to', join(work, 'x')]).status).toBe(2);
    expect(run(['--from', empty, '--to', join(work, 'x')], { OPS_OFFSITE_TARGET: '' }).status).toBe(2);

    const from = join(work, 'backups-one');
    mkdirSync(from, { recursive: true });
    const name = 'data-20261218-040000.tar.gz';
    writeFileSync(join(from, name), 'one');
    expect(run(['--from', from]).status).toBe(2); // 无 --to 且无环境变量
    const ok = run(['--from', join(work, 'nowhere'), '--archive', join(from, name), '--to', join(work, 'out-one')]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(run(['--from', from, '--archive', join(from, name), '--to', join(work, 'out-two'), '--json']).stdout).verified).toBe('sha256');
  });
});
