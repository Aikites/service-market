// 数据工具测试：scripts/seed.mjs（演示数据）与 scripts/backup.mjs（备份）。
// 全部在系统临时目录里跑，不碰仓库 data/。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
    expect(first.stdout).toContain('用户 2、实名 2、订单 5、评价 2');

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
    expect(second.stdout).toContain('新增     用户 0、实名 0、订单 0、评价 0');
    expect(readJson(join(target, 'orders.json')).orders).toHaveLength(5);
    expect(readJson(join(target, 'reviews.json')).reviews).toHaveLength(2);
  });
});

describe('演习数据种子', () => {
  it('不加 --yes 只打印计划，不写文件', () => {
    const target = join(dir, 'drill-plan-only');
    const result = runTool('seed-drill.mjs', ['--data-dir', target]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('未做任何修改');
    expect(existsSync(join(target, 'auth.json'))).toBe(false);
  });

  it('--yes 生成 5 账号 7 订单（全状态 + 凭证 + 评价），重复执行幂等', () => {
    const target = join(dir, 'drill');
    const first = runTool('seed-drill.mjs', ['--yes', '--data-dir', target]);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('用户 5、实名 4、装扮 4、订单 7');

    const users = readJson(join(target, 'auth.json')).users;
    expect(users).toHaveLength(5);
    // 三个已验证、两个未验证（留一个未验证账号演示重发验证邮件）
    expect(users.filter((user) => user.emailVerifiedAt)).toHaveLength(3);

    const orders = readJson(join(target, 'orders.json')).orders;
    expect(orders).toHaveLength(7);
    expect(new Set(orders.map((order) => order.status))).toEqual(
      new Set(['OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'])
    );
    // 服务中的单带一张服务凭证，待接的单带一张发单附图
    expect(orders.find((order) => order.status === 'IN_PROGRESS').proofs).toHaveLength(1);
    expect(orders.filter((order) => (order.images || []).length > 0)).toHaveLength(1);

    // 三张图都真实落盘（发单附图 + 服务凭证 + 主演示号的主页封面），且是合法 PNG
    const images = readdirSync(join(target, 'uploads')).filter((name) => name.endsWith('.png'));
    expect(images).toHaveLength(3);

    // 装扮：4 个账号有皮肤，主演示号是自定义封面，新人保持默认
    const profiles = readJson(join(target, 'profiles.json')).profiles;
    expect(profiles).toHaveLength(4);
    const main = profiles.find((row) => row.theme === 'CUSTOM');
    expect(main.coverUrl).toMatch(/^\/uploads\/[A-Za-z0-9_-]+\.png$/);
    expect(profiles.some((row) => row.bio.includes('浦东'))).toBe(true);

    expect(readJson(join(target, 'reviews.json')).reviews).toHaveLength(2);
    expect(readJson(join(target, 'forum.json')).threads.filter((t) => t.status === 'PUBLISHED')).toHaveLength(2);
    expect(readJson(join(target, 'messages.json')).messages).toHaveLength(3);

    const second = runTool('seed-drill.mjs', ['--yes', '--data-dir', target]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('新增 用户 0、实名 0、装扮 0、订单 0');
    expect(readJson(join(target, 'orders.json')).orders).toHaveLength(7);
  }, 30000);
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
  it('打包全部业务数据文件 + uploads.json + manifest，并按 --keep 清理旧包', async () => {
    const source = join(dir, 'seeded');
    const outDir = join(dir, 'backups');
    // 种子不生成收藏，这里手动放一份，确认 favorites.json 会进归档（v37 补漏）。
    writeFileSync(join(source, 'favorites.json'), '{"version":1,"items":[]}');
    const env = {
      ...process.env,
      AUTH_DATA_FILE: join(source, 'auth.json'),
      FORUM_DATA_FILE: join(source, 'forum.json'),
      ORDERS_DATA_FILE: join(source, 'orders.json'),
      MESSAGES_DATA_FILE: join(source, 'messages.json'),
      REVIEWS_DATA_FILE: join(source, 'reviews.json'),
      REPORTS_DATA_FILE: join(source, 'reports.json'),
      // 其余数据文件也必须指向临时目录：否则仓库 data/ 里存在 notifications.json 之类的文件时，
      // 备份会把它们一并算进 manifest，条目数就随本地开发数据漂移。
      RISK_DATA_FILE: join(source, 'risk.json'),
      NOTIFICATIONS_DATA_FILE: join(source, 'notifications.json'),
      SOCIAL_DATA_FILE: join(source, 'social.json'),
      PROFILES_DATA_FILE: join(source, 'profiles.json'),
      SHARES_DATA_FILE: join(source, 'shares.json'),
      PAYMENTS_DATA_FILE: join(source, 'payments.json'),
      FAVORITES_DATA_FILE: join(source, 'favorites.json'),
      UPLOAD_INDEX_FILE: join(dir, 'no-uploads.json'),
      // 备份会顺带打包图片目录，这里指向不存在的路径，避免把仓库 data/uploads 卷进用例
      UPLOAD_DIR: join(dir, 'no-uploads'),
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
    for (const name of ['auth.json', 'forum.json', 'orders.json', 'messages.json', 'reviews.json', 'favorites.json', 'payments.json', 'manifest.json']) {
      expect(listed.stdout).toContain(name);
    }

    const manifest = spawnSync('tar', ['-xzOf', latest, './manifest.json'], { cwd: outDir, encoding: 'utf8' });
    expect(manifest.status).toBe(0);
    const parsed = JSON.parse(manifest.stdout);
    // 列名字比数字更稳：以后再加数据文件时，这里会直接说清楚是哪几个。
    expect(parsed.files.map((file) => file.name).sort()).toEqual([
      'auth.json',
      'favorites.json',
      'forum.json',
      'messages.json',
      'notifications.json',
      'orders.json',
      'payments.json',
      'reviews.json',
    ]);
    expect(parsed.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256))).toBe(true);
  }, 30000);

  it('图片目录一并打包，manifest.uploads 记数量与 sha256', () => {
    const source = join(dir, 'with-uploads');
    const uploads = join(source, 'uploads');
    const outDir = join(dir, 'backups-uploads');
    mkdirSync(uploads, { recursive: true });
    // 文件头为 PNG 的最小图，命名符合 /uploads/<name> 规则
    const image = join(uploads, 'abcdefghijklmnop.png');
    writeFileSync(
      image,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AL+2w0AAAAASUVORK5CYII=',
        'base64'
      )
    );
    // 命名不合规的文件不该进归档（上传目录里可能有误放的东西）
    writeFileSync(join(uploads, 'notes.txt'), 'junk');
    writeFileSync(join(source, 'auth.json'), '{"users":[]}');
    // 装扮配置也要进归档：恢复备份后皮肤不能凭空消失（v27 起）。
    writeFileSync(join(source, 'profiles.json'), '{"profiles":[]}');
    // 上传配额账本也要进归档，否则恢复后每用户配额记录清零（v37 起）。
    writeFileSync(join(source, 'uploads.json'), '{"version":1,"files":[]}');

    const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'backup.mjs'), '--out', outDir, '--keep', '0'], {
      cwd: ROOT,
      env: {
        ...process.env,
        AUTH_DATA_FILE: join(source, 'auth.json'),
        FORUM_DATA_FILE: join(source, 'forum.json'),
        ORDERS_DATA_FILE: join(source, 'orders.json'),
        MESSAGES_DATA_FILE: join(source, 'messages.json'),
        REVIEWS_DATA_FILE: join(source, 'reviews.json'),
        REPORTS_DATA_FILE: join(source, 'reports.json'),
        RISK_DATA_FILE: join(source, 'risk.json'),
        NOTIFICATIONS_DATA_FILE: join(source, 'notifications.json'),
        SOCIAL_DATA_FILE: join(source, 'social.json'),
        PROFILES_DATA_FILE: join(source, 'profiles.json'),
        SHARES_DATA_FILE: join(source, 'shares.json'),
        PAYMENTS_DATA_FILE: join(source, 'payments.json'),
        FAVORITES_DATA_FILE: join(source, 'favorites.json'),
        UPLOAD_INDEX_FILE: join(source, 'uploads.json'),
        UPLOAD_DIR: uploads,
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('1 张图片');

    const archive = readdirSync(outDir).find((name) => name.endsWith('.tar.gz'));
    const listed = spawnSync('tar', ['-tzf', archive], { cwd: outDir, encoding: 'utf8' });
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain('./uploads/abcdefghijklmnop.png');
    expect(listed.stdout).toContain('./profiles.json');
    expect(listed.stdout).toContain('./uploads.json');
    expect(listed.stdout).not.toContain('notes.txt');

    const manifest = spawnSync('tar', ['-xzOf', archive, './manifest.json'], { cwd: outDir, encoding: 'utf8' });
    const parsed = JSON.parse(manifest.stdout);
    expect(parsed.uploads.count).toBe(1);
    expect(parsed.uploads.files).toHaveLength(1);
    expect(parsed.uploads.files[0].name).toBe('abcdefghijklmnop.png');
    expect(parsed.uploads.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.uploads.skipped).toEqual([]);
  }, 30000);
});
