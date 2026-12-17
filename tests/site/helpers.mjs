// tests/site/helpers.mjs —— 论坛测试共用：临时认证/论坛数据文件 + 真实 HTTP 服务。
// 所有测试都通过 AUTH_DATA_FILE / FORUM_DATA_FILE 指向系统临时目录，不写仓库 data/。

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const TEST_PASSWORD = 'correct-horse-9';

let emailSeq = 0;

export function nextEmail(prefix = 'forum') {
  emailSeq += 1;
  return `${prefix}${emailSeq}@example.com`;
}

export async function startServer(extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sm-forum-'));
  const authFile = join(dir, 'auth.json');
  const forumFile = join(dir, 'forum.json');
  const ordersFile = join(dir, 'orders.json');

  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: '0',
    NODE_ENV: 'test',
    AUTH_DATA_FILE: authFile,
    FORUM_DATA_FILE: forumFile,
    ORDERS_DATA_FILE: ordersFile,
    MESSAGES_DATA_FILE: join(dir, 'messages.json'),
    REVIEWS_DATA_FILE: join(dir, 'reviews.json'),
    REPORTS_DATA_FILE: join(dir, 'reports.json'),
    RISK_DATA_FILE: join(dir, 'risk.json'),
    NOTIFICATIONS_DATA_FILE: join(dir, 'notifications.json'),
    SOCIAL_DATA_FILE: join(dir, 'social.json'),
    SHARES_DATA_FILE: join(dir, 'shares.json'),
    PROFILES_DATA_FILE: join(dir, 'profiles.json'),
    FAVORITES_DATA_FILE: join(dir, 'favorites.json'),
    PAYMENTS_DATA_FILE: join(dir, 'payments.json'),
    // 老用例只关心交易规则本身，实名门禁另有 tests/site/realname.test.mjs 专门覆盖。
    // 需要门禁的用例在 startServer({ REALNAME_REQUIRED: '1' }) 里显式打开。
    REALNAME_REQUIRED: '0',
    // 保证金同理：默认关掉，避免几十个老用例都要先缴一遍钱；
    // tests/site/deposit.test.mjs 用 DEPOSIT_REQUIRED: '1' 专门覆盖缴/退/没收。
    DEPOSIT_REQUIRED: '0',
    UPLOAD_DIR: join(dir, 'uploads'),
    // 归属索引必须一起指到临时目录，否则测试会把配额账本写进仓库 data/。
    UPLOAD_INDEX_FILE: join(dir, 'uploads.json'),
    MAIL_OUTBOX_DIR: join(dir, 'outbox'),
    ADMIN_EMAIL: '',
    ADMIN_PASSWORD: '',
    ...extraEnv,
  };

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`服务启动超时：${output}`)), 20000);

    const onData = (chunk) => {
      output += chunk.toString('utf8');
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务退出 ${code}：${output}`));
    });
  });

  return {
    base,
    dir,
    authFile,
    forumFile,
    ordersFile,
    readForum() {
      if (!existsSync(forumFile)) return null;
      return JSON.parse(readFileSync(forumFile, 'utf8'));
    },
    readOrders() {
      if (!existsSync(ordersFile)) return null;
      return JSON.parse(readFileSync(ordersFile, 'utf8'));
    },
    async stop() {
      await new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.kill();
      });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function request(base, pathname, { method = 'GET', body = null, cookie = '', headers = {} } = {}) {
  const init = { method, headers: { accept: 'application/json', ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (body !== null && body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return fetch(`${base}${pathname}`, init);
}

export function getJson(base, pathname, cookie = '') {
  return request(base, pathname, { cookie });
}

export function postJson(base, pathname, body, cookie = '') {
  return request(base, pathname, { method: 'POST', body, cookie });
}

export function deleteJson(base, pathname, cookie = '') {
  return request(base, pathname, { method: 'DELETE', cookie });
}

export function cookieOf(response) {
  const raw = response.headers.get('set-cookie');
  if (!raw) return '';
  return raw.split(';')[0];
}

export function registerUser(base, overrides = {}) {
  const email = overrides.email || nextEmail();
  return postJson(base, '/api/auth/register', {
    name: overrides.name || '论坛测试用户',
    email,
    password: overrides.password || TEST_PASSWORD,
    // 前端注册页必勾协议，测试默认跟随；要测「没勾」就在 body 里显式传 false。
    acceptTerms: true,
    ageConfirmed: true,
    ...overrides.body,
  }).then(async (response) => ({
    response,
    payload: await response.json().catch(() => ({})),
    email,
    cookie: cookieOf(response),
  }));
}
