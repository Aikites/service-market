#!/usr/bin/env node
/* global window, document */
// scripts/ui-smoke.mjs —— Playwright 浏览器冒烟（v40）。
//
// 两种用法：
//   node scripts/ui-smoke.mjs
//       自起临时服务（临时数据目录，不碰仓库 data/；REALNAME_REQUIRED=0、DEPOSIT_REQUIRED=1）：
//       匿名页与窄屏检查 → 浏览器注册买家 → 未验证提醒/额度/黑名单/验证面板 →
//       浏览器发单并缴纳发布保证金 → 管理台概览与实名待办审核 → 浏览器接单并缴纳接单保证金。
//   node scripts/ui-smoke.mjs --base http://127.0.0.1:3000 [--email a@b.c --password xxx]
//       打已有站点（本地或线上）：匿名页必查；给了账号则额外检查登录后的页面。
//       这是只读冒烟，不注册、不改数据。
//
// 退出码：0 通过 / 1 页面断言或 JS 异常 / 2 缺少 Playwright 或浏览器（先 npx playwright install chromium）。

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIdNumber } from './lib/uniq-id.mjs';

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

async function waitForText(page, needle, timeout = 15000) {
  await page.waitForFunction(
    (text) => Boolean(document.body) && document.body.innerText.includes(text),
    needle,
    { timeout }
  );
}

async function login(page, base, email, password) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login-form', { timeout: 15000 });
  await page.fill('#email', email);
  await page.fill('#password', password);
  await page.click('#submit');
  await page.waitForSelector('.appnav-user:not([hidden])', { timeout: 15000 });
}

async function apiCall(base, pathname, { method = 'GET', body = null, cookie = '' } = {}) {
  const headers = { accept: 'application/json' };
  if (cookie) headers.cookie = cookie;
  const init = { method, headers };
  if (body !== null && body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${pathname}`, init);
  const payload = await response.json().catch(() => ({}));
  const setCookie = response.headers.get('set-cookie') || '';
  return { status: response.status, payload, cookie: setCookie ? setCookie.split(';')[0] : '' };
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
  // 未登录时侧栏应有登录/注册入口：nav.js 异步取 /api/auth/me，线上慢一点要给渲染留出等待时间。
  await page
    .waitForFunction(
      () => {
        const row = document.querySelector('#appnav-authrow');
        return Boolean(row) && /登录/.test(row.innerText || '');
      },
      { timeout: 8000 }
    )
    .catch(() => {});
  const authRow = await page.locator('#appnav-authrow').innerText().catch(() => '');
  if (!/登录/.test(authRow)) throw new Error('匿名页面未渲染侧栏登录入口');
  await context.close();
}

// 窄屏表单与卡片：整页不应出现横向滚动条。
async function checkNarrowViewport(browser, base, errors, steps) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  watchPage(page, errors, 'mobile');
  for (const pathname of ['/login', '/register', '/hall']) {
    await page.goto(`${base}${pathname}`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(350);
    const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
    if (overflow > 2) throw new Error(`窄屏 ${pathname} 出现整页横向溢出 ${overflow}px`);
    steps.push(`窄屏 ${pathname} 无横向溢出`);
  }
  await context.close();
}

// 登录用户界面：未验证侧栏提醒、发单额度、私信黑名单、个人页验证面板（或正常资料）。
async function checkUserSurface(page, base, steps, { expectUnverified = null } = {}) {
  const me = await page.evaluate(() => (window.AppNav && window.AppNav.currentUser ? window.AppNav.currentUser() : null));
  const unverified = Boolean(me && me.emailVerified !== true);
  if (expectUnverified === true && !unverified) {
    throw new Error(`临时账号应为未验证邮箱，实际 emailVerified=${me && me.emailVerified}`);
  }
  if (expectUnverified === false && unverified) {
    throw new Error('账号邮箱应已验证，但界面仍是未验证状态');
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
}

async function registerViaUi(browser, base, errors, steps, account) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchPage(page, errors, 'register');
  await page.goto(`${base}/register`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#register-form', { timeout: 15000 });
  await page.fill('#name', account.name);
  await page.fill('#email', account.email);
  await page.fill('#password', account.password);
  await page.check('#age');
  await page.check('#agree');
  await page.click('#submit');
  await page.waitForSelector('.appnav-user:not([hidden])', { timeout: 15000 });
  steps.push('浏览器注册并自动登录');
  return { context, page };
}

// 买家：浏览器注册 → 页面功能检查 → 提交实名（待管理台审核）。
async function registerBuyer(browser, base, errors, steps, stamp) {
  const account = { name: `冒烟买家${String(stamp).slice(-4)}`, email: `ui-buyer-${stamp}@example.com`, password: PASSWORD };
  const { context, page } = await registerViaUi(browser, base, errors, steps, account);
  await checkUserSurface(page, base, steps, { expectUnverified: true });

  // 提交实名，驱动管理台「实名」待办页签；发单页仍由前端按实名状态决定按钮是否可用。
  const realname = await page.evaluate(
    async ({ name, idNumber }) => {
      const response = await fetch('/api/auth/realname', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ name, idNumber }),
      });
      return { status: response.status, payload: await response.json().catch(() => ({})) };
    },
    { name: '界面测试买家', idNumber: makeIdNumber({ birth: '19900101', seq: '811' }) }
  );
  if (realname.status !== 200 || !realname.payload.realname || realname.payload.realname.status !== 'PENDING') {
    throw new Error(`提交买家实名失败：HTTP ${realname.status} ${JSON.stringify(realname.payload).slice(0, 160)}`);
  }
  steps.push('浏览器提交买家实名待审');
  await context.close();
  return account;
}

// 买家：浏览器登录 → 填发单表单 → 发布保证金支付 → 订单待接单。
async function runBuyerOrder(browser, base, errors, steps, account) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchPage(page, errors, 'buyer');
  await login(page, base, account.email, account.password);
  steps.push('浏览器登录买家');

  await page.goto(`${base}/orders/new`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#category option:nth-child(2)', { state: 'attached', timeout: 10000 });
  await page.waitForSelector('#submit:not([disabled])', { timeout: 10000 });
  const title = `UI 冒烟订单 ${Date.now()}`;
  await page.fill('#title', title);
  await page.fill('#description', '这是浏览器冒烟自动创建的订单，用于验证发单、发布保证金与接单链路。');
  await page.selectOption('#category', 'ERRAND');
  await page.fill('#location', '上海浦东');
  await page.fill('#price', '66');
  await page.fill('#deposit', '10');
  await page.click('#submit');
  await page.waitForURL(/\/pay\?order=/, { timeout: 15000 });
  const orderId = new URL(page.url()).searchParams.get('order') || '';
  if (!orderId) throw new Error('发单后未跳转到保证金支付页');
  await page.waitForSelector('#pay:not([disabled])', { timeout: 15000 });
  await page.click('#pay');
  await page.waitForSelector('#result:not([hidden])', { timeout: 15000 });
  const resultText = await page.locator('#result').innerText();
  if (!resultText.includes('发布保证金已缴纳')) throw new Error(`发布保证金支付结果异常：${resultText.slice(0, 120)}`);
  steps.push('浏览器发单并缴纳发布保证金');

  await page.goto(`${base}/orders/${encodeURIComponent(orderId)}`, { waitUntil: 'domcontentloaded' });
  await waitForText(page, '待接单');
  steps.push('订单进入待接单');
  await context.close();
  return { orderId };
}

// 服务方：API 注册与提交实名（待审核），随后由管理台在页面上审核通过。
async function createProvider(base, stamp) {
  const account = {
    name: `冒烟服务方${String(stamp).slice(-4)}`,
    email: `ui-provider-${stamp}@example.com`,
    password: PASSWORD,
  };
  const reg = await apiCall(base, '/api/auth/register', {
    method: 'POST',
    body: { name: account.name, email: account.email, password: account.password, acceptTerms: true, ageConfirmed: true },
  });
  if (reg.status !== 201 || !reg.payload.user || !reg.cookie) {
    throw new Error(`注册服务方失败：HTTP ${reg.status} ${JSON.stringify(reg.payload).slice(0, 160)}`);
  }
  // REALNAME_REQUIRED=0 只关掉发单/接单门禁；提交实名接口仍可用，用来驱动管理台待办页。
  const realname = await apiCall(base, '/api/auth/realname', {
    method: 'POST',
    body: { name: '界面测试服务方', idNumber: makeIdNumber({ birth: '19900101', seq: '812' }) },
    cookie: reg.cookie,
  });
  if (realname.status !== 200 || !realname.payload.realname || realname.payload.realname.status !== 'PENDING') {
    throw new Error(`提交服务方实名失败：HTTP ${realname.status} ${JSON.stringify(realname.payload).slice(0, 160)}`);
  }
  return account;
}

// 服务方：浏览器登录 → 订单页点接单 → 接单保证金支付 → 订单已接单。
async function runProviderClaim(browser, base, errors, steps, orderId, account) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchPage(page, errors, 'provider');
  await login(page, base, account.email, account.password);
  steps.push('浏览器登录服务方');

  const orderUrl = `${base}/orders/${encodeURIComponent(orderId)}`;
  await page.goto(orderUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-action="claim"]', { timeout: 15000 });
  const claimLabel = await page.locator('[data-action="claim"]').innerText();
  if (!claimLabel.includes('接单')) throw new Error(`接单按钮文案异常：${claimLabel}`);
  await page.click('[data-action="claim"]');
  await page.waitForURL(/\/pay\?order=.*role=PROVIDER/, { timeout: 15000 });
  await page.waitForSelector('#pay:not([disabled])', { timeout: 15000 });
  await page.click('#pay');
  await page.waitForSelector('#result:not([hidden])', { timeout: 15000 });
  const resultText = await page.locator('#result').innerText();
  if (!resultText.includes('接单保证金已缴纳') || !resultText.includes('已接单')) {
    throw new Error(`接单保证金支付结果异常：${resultText.slice(0, 120)}`);
  }
  steps.push('浏览器接单并缴纳接单保证金');

  await page.goto(orderUrl, { waitUntil: 'domcontentloaded' });
  await waitForText(page, '已接单');
  steps.push('订单进入已接单');
  await context.close();
}

async function checkAdmin(browser, base, errors, steps, credentials, { pendingNames = [] } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watchPage(page, errors, 'admin');
  await login(page, base, credentials.email, credentials.password);
  await page.goto(`${base}/admin.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#ov-users', { timeout: 10000 });
  await page.waitForFunction(
    () => {
      const users = document.querySelector('#ov-users');
      const orders = document.querySelector('#ov-orders');
      return users && orders && users.textContent.trim() !== '—' && /\d/.test(orders.textContent);
    },
    { timeout: 15000 }
  );
  steps.push('管理台概览数字加载');

  if (pendingNames.length) {
    await page.click('#tabs button[data-tab="realname"]');
    await page.waitForSelector('#realname-rows tr', { timeout: 15000 });
    await page.waitForFunction(
      (names) => {
        const rows = document.querySelector('#realname-rows');
        return Boolean(rows) && names.every((name) => rows.innerText.includes(name));
      },
      pendingNames,
      { timeout: 15000 }
    );
    steps.push('管理台实名待办页签显示待审记录');
    for (const name of pendingNames) {
      const row = page.locator('#realname-rows tr', { hasText: name }).first();
      await row.locator('button', { hasText: '通过' }).first().click();
      await page.waitForFunction(
        (needle) => {
          const rows = Array.from(document.querySelectorAll('#realname-rows tr'));
          const target = rows.find((tr) => tr.innerText.includes(needle));
          return !target || !Array.from(target.querySelectorAll('button')).some((btn) => /通过|驳回/.test(btn.innerText));
        },
        name,
        { timeout: 15000 }
      );
    }
    steps.push(`管理台审核实名通过（${pendingNames.length} 人）`);
  }

  await page.click('#tabs button[data-tab="payments"]');
  await page.waitForFunction(
    () => {
      const panel = document.querySelector('[data-panel="payments"]');
      const count = document.querySelector('#payment-count');
      const rows = document.querySelectorAll('#payment-rows tr');
      return Boolean(panel) && !panel.classList.contains('hidden') && Boolean(count) && count.textContent.includes('共') && rows.length > 0;
    },
    { timeout: 15000 }
  );
  steps.push('管理台支付退款页签加载');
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
    let browserMode = 'inspect';
    let externalUser = null;

    if (!base) {
      browserMode = 'full';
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
        DEPOSIT_REQUIRED: '1',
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
    } else if (args.email && args.password) {
      externalUser = { email: args.email, password: args.password };
    }

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      console.error(`[ui-smoke] 无法启动 Chromium（先运行 npx playwright install chromium）：${error && error.message ? error.message : error}`);
      process.exit(2);
    }

    await checkAnonymous(browser, base, errors, steps);
    await checkNarrowViewport(browser, base, errors, steps);

    if (browserMode === 'full') {
      const stamp = Date.now();
      const buyer = await registerBuyer(browser, base, errors, steps, stamp);
      const provider = await createProvider(base, stamp);
      await checkAdmin(browser, base, errors, steps, ADMIN, { pendingNames: [buyer.name, provider.name] });
      const buyerOrder = await runBuyerOrder(browser, base, errors, steps, buyer);
      await runProviderClaim(browser, base, errors, steps, buyerOrder.orderId, provider);
    } else if (externalUser) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      watchPage(page, errors, 'user');
      await login(page, base, externalUser.email, externalUser.password);
      steps.push('登录普通用户');
      await checkUserSurface(page, base, steps);
      await context.close();
      if (/admin/i.test(externalUser.email)) {
        await checkAdmin(browser, base, errors, steps, externalUser);
      }
    }

    if (errors.length) {
      throw new Error(`页面出现 ${errors.length} 个 JS/控制台错误：\n  - ${errors.slice(0, 8).join('\n  - ')}`);
    }
    console.log(`[ui-smoke] PASS 共 ${steps.length} 项：${steps.join(' → ')}`);
  } catch (error) {
    console.error(`[ui-smoke] FAIL：${error && error.message ? error.message : error}`);
    if (steps.length) console.error(`--- 已完成步骤 ---\n${steps.join(' → ')}`);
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
