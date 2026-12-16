#!/usr/bin/env node
/* global window, document */
// scripts/ui-smoke.mjs —— Playwright 浏览器冒烟（v39）。
//
// 两种用法：
//   node scripts/ui-smoke.mjs
//       自起临时服务（临时数据目录，不碰仓库 data/）：检查匿名页面、注册一个未验证用户，
//       登录后检查侧栏「邮箱未验证」入口、发单额度提示、私信黑名单面板、个人页验证面板，
//       以及管理员后台能正常打开。
//   node scripts/ui-smoke.mjs --base http://127.0.0.1:3000 [--email a@b.c --password xxx]
//       打已有站点（本地或线上）：匿名页面必查；给了账号则额外检查登录后的页面。
//       这是只读冒烟，不注册、不改数据。
//
// 退出码：0 通过 / 1 页面断言或 JS 异常 / 2 缺少 Playwright 或浏览器（先 npx playwright install chromium）。

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PASSWORD = 'Ui-smoke-pass-9';
const ADMIN = { email: 'admin-ui@example.com', password: 'Admin-ui-pass-123' };

function parseArgs(argv) {
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name, fallback = '') => {
    const index = argv.indexOf(name);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : fallback;
  };
  return {
    base: option('--base', '').replace(/\/+$/, ''),
    email: option('--email', ''),
    password: option('--password', ''),
    help: hasFlag('--help') || hasFlag('-h'),
  };
}

function watchPage(page, errors, label) {
  page.on('pageerror', (error) => errors.push(`[${label}] pageerror: ${error && error.message ? error.message : error}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`[${label}] console.error: ${message.text()}`);
  });
}

async function login(page, base, email, password) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login-form', { timeout: 15000 });
  await page.fill('#email', email);
  await page.fill('#password', password);
  await page.click('#submit');
  await page.waitForSelector('.appnav-user:not([hidden])', { timeout: 15000 });
}

async function checkAnonymous(browser, base, errors, steps) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchPage(page, errors, 'anonymous');
  for (const [pathname, needle] of [
    ['/login', '登录'],
    ['/register', '注册'],
    ['/hall', '发单广场'],
    ['/forum', '论坛'],
    ['/terms', '用户协议'],
    ['/privacy', '隐私政策'],
  ]) {
    await page.goto(`${base}${pathname}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.appnav, #login-form, main, .wrap, .container', { timeout: 10000 }).catch(() => {});
    const text = await page.locator('body').innerText();
    const ok = text.includes(needle) || text.length > 80;
    if (!ok) throw new Error(`匿名页 ${pathname} 内容为空：${text.slice(0, 80)}`);
    await page.waitForTimeout(150);
    steps.push(`匿名页 ${pathname}`);
  }
  // 未登录时侧栏应有登录/注册入口
  const authRow = await page.locator('#appnav-authrow').innerText().catch(() => '');
  if (!/登录/.test(authRow)) throw new Error('匿名页面未渲染侧栏登录入口');
  await context.close();
}

async function checkUnverifiedUser(browser, base, errors, steps, credentials, { expectUnverified }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchPage(page, errors, 'user');
  await login(page, base, credentials.email, credentials.password);
  steps.push('登录普通用户');

  const me = await page.evaluate(() => (window.AppNav && window.AppNav.currentUser ? window.AppNav.currentUser() : null));
  const unverified = Boolean(me && me.emailVerified !== true);
  if (expectUnverified && !unverified) {
    throw new Error(`临时账号应为未验证邮箱，实际 emailVerified=${me && me.emailVerified}`);
  }
  if (unverified) {
    await page.waitForSelector('.appnav-verify', { timeout: 10000 });
    const verifyText = await page.locator('.appnav-verify').innerText();
    if (!verifyText.includes('邮箱未验证')) throw new Error(`侧栏验证提醒文案异常：${verifyText}`);
    steps.push('侧栏显示未验证邮箱入口');
  }

  await page.goto(`${base}/orders/new`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#quota-line:not(.hidden)', { timeout: 10000 });
  const quotaText = await page.locator('#quota-line').innerText();
  if (!quotaText.includes('今日还可发')) throw new Error(`发单额度提示未渲染：${quotaText}`);
  steps.push('发单页显示额度提示');

  await page.goto(`${base}/messages`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#blocks-panel', { timeout: 10000 });
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#blocks-list');
      return el && !/加载中/.test(el.textContent || '');
    },
    { timeout: 10000 }
  );
  steps.push('私信页显示黑名单面板');

  await page.goto(`${base}/profile#verify`, { waitUntil: 'domcontentloaded' });
  if (unverified) {
    await page.waitForSelector('#verify-panel:not(.hidden)', { timeout: 10000 });
    const panelText = await page.locator('#verify-panel').innerText();
    if (!panelText.includes('尚未验证')) throw new Error(`邮箱验证面板文案异常：${panelText}`);
    steps.push('个人页显示邮箱验证面板');
  } else {
    await page.waitForSelector('#realname', { timeout: 10000 });
    steps.push('个人页正常加载');
  }
  await context.close();
}

async function checkAdmin(browser, base, errors, steps, credentials) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchPage(page, errors, 'admin');
  await login(page, base, credentials.email, credentials.password);
  await page.goto(`${base}/admin.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#ov-users', { timeout: 10000 });
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#ov-users');
      return el && el.textContent && el.textContent.trim() !== '—';
    },
    { timeout: 10000 }
  );
  steps.push('管理台概览正常加载');
  await context.close();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/ui-smoke.mjs [--base <url>] [--email <email> --password <pw>]');
    process.exit(0);
  }

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (error) {
    console.error(`[ui-smoke] 未安装 playwright：请先运行 npm install（${error && error.message ? error.message : error}）`);
    process.exit(2);
  }

  let child = null;
  let tempDir = null;
  let output = '';
  let browser = null;
  const errors = [];
  const steps = [];

  try {
    let base = args.base;
    let userCredentials = null;
    let adminCredentials = null;
    let expectUnverified = false;

    if (!base) {
      tempDir = mkdtempSync(join(tmpdir(), 'sm-ui-'));
      const env = {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        NODE_ENV: 'test',
        AUTH_DATA_FILE: join(tempDir, 'auth.json'),
        FORUM_DATA_FILE: join(tempDir, 'forum.json'),
        ORDERS_DATA_FILE: join(tempDir, 'orders.json'),
        MESSAGES_DATA_FILE: join(tempDir, 'messages.json'),
        REVIEWS_DATA_FILE: join(tempDir, 'reviews.json'),
        REPORTS_DATA_FILE: join(tempDir, 'reports.json'),
        RISK_DATA_FILE: join(tempDir, 'risk.json'),
        NOTIFICATIONS_DATA_FILE: join(tempDir, 'notifications.json'),
        SOCIAL_DATA_FILE: join(tempDir, 'social.json'),
        PROFILES_DATA_FILE: join(tempDir, 'profiles.json'),
        SHARES_DATA_FILE: join(tempDir, 'shares.json'),
        PAYMENTS_DATA_FILE: join(tempDir, 'payments.json'),
        FAVORITES_DATA_FILE: join(tempDir, 'favorites.json'),
        UPLOAD_DIR: join(tempDir, 'uploads'),
        UPLOAD_INDEX_FILE: join(tempDir, 'uploads.json'),
        MAIL_OUTBOX_DIR: join(tempDir, 'outbox'),
        ADMIN_EMAIL: ADMIN.email,
        ADMIN_PASSWORD: ADMIN.password,
        REALNAME_REQUIRED: '0',
        DEPOSIT_REQUIRED: '0',
        EMAIL_VERIFY_REQUIRED: '0',
      };
      child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const started = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`服务启动超时：${output.slice(-500)}`)), 25000);
        const onData = (chunk) => {
          output += chunk.toString('utf8');
          const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
          if (match && !base) {
            base = `http://127.0.0.1:${match[1]}`;
            clearTimeout(timer);
            resolve();
          }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`服务提前退出 ${code}：${output.slice(-800)}`));
        });
      });
      await started;

      const email = `ui-smoke-${Date.now()}@example.com`;
      const response = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ name: '界面冒烟用户', email, password: PASSWORD, acceptTerms: true }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status !== 201 || !payload.ok) {
        throw new Error(`临时用户注册失败：HTTP ${response.status} ${JSON.stringify(payload).slice(0, 200)}`);
      }
      userCredentials = { email, password: PASSWORD };
      adminCredentials = ADMIN;
      expectUnverified = true;
    } else {
      if (args.email && args.password) userCredentials = { email: args.email, password: args.password };
      if (userCredentials && /admin/i.test(userCredentials.email)) adminCredentials = userCredentials;
    }

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      console.error(`[ui-smoke] 无法启动 Chromium（先运行 npx playwright install chromium）：${error && error.message ? error.message : error}`);
      process.exit(2);
    }

    await checkAnonymous(browser, base, errors, steps);
    if (userCredentials) {
      await checkUnverifiedUser(browser, base, errors, steps, userCredentials, { expectUnverified });
    }
    if (adminCredentials) {
      await checkAdmin(browser, base, errors, steps, adminCredentials);
    }

    if (errors.length) {
      throw new Error(`页面出现 ${errors.length} 个 JS/控制台错误：\n  - ${errors.slice(0, 8).join('\n  - ')}`);
    }
    console.log(`[ui-smoke] PASS 共 ${steps.length} 项：${steps.join(' → ')}`);
  } catch (error) {
    console.error(`[ui-smoke] FAIL：${error && error.message ? error.message : error}`);
    if (errors.length) console.error(`--- 前端错误 ---\n${errors.slice(0, 10).join('\n')}`);
    if (output) {
      const tail = output.split(/\r?\n/).slice(-12).join('\n');
      if (tail.trim()) console.error(`--- 服务端日志尾部 ---\n${tail}`);
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child) {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      await new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else {
          child.once('exit', resolve);
          setTimeout(resolve, 2000);
        }
      });
    }
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('[ui-smoke] 未处理异常：', error && error.stack ? error.stack : error);
  process.exit(1);
});
