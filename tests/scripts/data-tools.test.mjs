// 数据工具测试：scripts/seed.mjs（演示数据）与 scripts/backup.mjs（备份）。
// 全部在系统临时目录里跑，不碰仓库 data/。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let dir;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sm-tools-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runTool(script, args = []) {
  return spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

describe('演示数据种子', () => {
  it('不加 --yes 只打印计划，不写文件', () => {
    const target = join(dir, 'plan-only');
    const result = runTool('seed.mjs', ['--data-dir', target]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('未做任何修改');
    expect(existsSync(join(target, 'auth.json'))).toBe(false);
  });

  it('--yes 生成完整演示数据，重复执行保持幂等', () => {
    const target = join(dir, 'seeded');
    const first = runTool('seed.mjs', ['--yes', '--data-dir', target]);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('用户 2、订单 5、评价 2');

    const orders = readJson(join(target, 'orders.json')).orders;
    expect(orders).toHaveLength(5);
    expect(new Set(orders.map((order) => order.status))).toEqual(
      new Set(['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'])
    );

    const reviews = readJson(join(target, 'reviews.json')).reviews;
    expect(reviews).toHaveLength(2);
    expect(new Set(reviews.map((review) => review.role))).toEqual(new Set(['buyer', 'provider']));

    const threads = readJson(join(target, 'forum.json')).threads.filter(
      (thread) => thread.status === 'PUBLISHED'
    );
    // 订单与论坛分离：种子只手动创建 1 个技术帖，5 个订单不再生成讨论帖。
    expect(threads.length).toBe(1);
    expect(threads[0].boardSlug).toBe('tech');

    const messages = readJson(join(target, 'messages.json')).messages;
    expect(messages).toHaveLength(2);

    const second = runTool('seed.mjs', ['--yes', '--data-dir', target]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('新增     用户 0、订单 0、评价 0');
    expect(readJson(join(target, 'orders.json')).orders).toHaveLength(5);
    expect(readJson(join(target, 'reviews.json')).reviews).toHaveLength(2);
  });
});

describe('chain 入口', () => {
  it('npm run chain 指向的入口明确失败，不假装成功', () => {
    const result = spawnSync(process.execPath, [join(ROOT, 'chain', 'loop.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('不提供自动任务链');
    expect(result.stdout).toBe('');
  });
});

describe('数据备份', () => {
  it('打包五个数据文件 + manifest，并按 --keep 清理旧包', async () => {
    const source = join(dir, 'seeded');
    const outDir = join(dir, 'backups');
    const env = {
      ...process.env,
      AUTH_DATA_FILE: join(source, 'auth.json'),
      FORUM_DATA_FILE: join(source, 'forum.json'),
      ORDERS_DATA_FILE: join(source, 'orders.json'),
      MESSAGES_DATA_FILE: join(source, 'messages.json'),
      REVIEWS_DATA_FILE: join(source, 'reviews.json'),
      REPORTS_DATA_FILE: join(source, 'reports.json'),
    };

    for (let index = 0; index < 3; index += 1) {
      if (index > 0) await sleep(1100); // 归档名精确到秒，避免同名覆盖
      const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'backup.mjs'), '--out', outDir, '--keep', '2'], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('已生成');
    }

    const archives = readdirSync(outDir).filter((name) => name.endsWith('.tar.gz'));
    expect(archives).toHaveLength(2);

    const latest = archives.sort().at(-1);
    const listed = spawnSync('tar', ['-tzf', latest], { cwd: outDir, encoding: 'utf8' });
    expect(listed.status).toBe(0);
    for (const name of ['auth.json', 'forum.json', 'orders.json', 'messages.json', 'reviews.json', 'manifest.json']) {
      expect(listed.stdout).toContain(name);
    }

    const manifest = spawnSync('tar', ['-xzOf', latest, './manifest.json'], { cwd: outDir, encoding: 'utf8' });
    expect(manifest.status).toBe(0);
    const parsed = JSON.parse(manifest.stdout);
    expect(parsed.files).toHaveLength(5);
    expect(parsed.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256))).toBe(true);
  }, 30000);
});
