#!/usr/bin/env node
// scripts/e2e-smoke.mjs —— 端到端冒烟（v38）：临时数据目录 + 真实 HTTP 服务走完交易主链路。
//
// 链路：注册买家/接单方 → 提交实名 → 管理员审核通过 → 买家发单（待缴发布保证金）
//       → 买家缴发布保证金（订单进大厅 OPEN）→ 接单方缴接单保证金并抢单（CLAIMED）
//       → 服务方开始（IN_PROGRESS）→ 买家确认完成（COMPLETED）→ 双方保证金退回（REFUNDED）。
//
// 特点：
//   - 零依赖（只用 node:http 与内置模块），CI 上可直接 `node scripts/e2e-smoke.mjs`；
//   - 端口随机、数据全部在系统临时目录，不碰仓库 data/，跑完自动清理；
//   - REALNAME_REQUIRED=1、DEPOSIT_REQUIRED=1、EMAIL_VERIFY_REQUIRED=0（默认口径）。
//
// 退出码：0 全链路通过 / 1 任一步骤失败（打印失败步骤与服务端日志尾部）。

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIdNumber } from './lib/uniq-id.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PASSWORD = 'E2e-smoke-pass-9';
const ADMIN = { email: 'admin-e2e@example.com', password: 'Admin-e2e-pass-123' };

function makeClient(base) {
  return async function call(pathname, { method = 'GET', body = null, cookie = '' } = {}) {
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
  };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'sm-e2e-'));
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: '0',
    NODE_ENV: 'test',
    AUTH_DATA_FILE: join(dir, 'auth.json'),
    FORUM_DATA_FILE: join(dir, 'forum.json'),
    ORDERS_DATA_FILE: join(dir, 'orders.json'),
    MESSAGES_DATA_FILE: join(dir, 'messages.json'),
    REVIEWS_DATA_FILE: join(dir, 'reviews.json'),
    REPORTS_DATA_FILE: join(dir, 'reports.json'),
    RISK_DATA_FILE: join(dir, 'risk.json'),
    NOTIFICATIONS_DATA_FILE: join(dir, 'notifications.json'),
    SOCIAL_DATA_FILE: join(dir, 'social.json'),
    PROFILES_DATA_FILE: join(dir, 'profiles.json'),
    SHARES_DATA_FILE: join(dir, 'shares.json'),
    PAYMENTS_DATA_FILE: join(dir, 'payments.json'),
    FAVORITES_DATA_FILE: join(dir, 'favorites.json'),
    UPLOAD_DIR: join(dir, 'uploads'),
    UPLOAD_INDEX_FILE: join(dir, 'uploads.json'),
    MAIL_OUTBOX_DIR: join(dir, 'outbox'),
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    REALNAME_REQUIRED: '1',
    DEPOSIT_REQUIRED: '1',
    EMAIL_VERIFY_REQUIRED: '0',
  };

  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let base = '';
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

  const steps = [];
  const check = (name, condition, detail = '') => {
    if (!condition) {
      const error = new Error(`步骤失败：${name}${detail ? `（${detail}）` : ''}`);
      error.step = name;
      throw error;
    }
    steps.push(name);
    console.log(`PASS  ${name}`);
  };

  try {
    await started;
    const call = makeClient(base);
    const stamp = Date.now();
    const orderBody = {
      title: `端到端冒烟订单 ${stamp}`,
      description: '这是一段足够长的订单描述，用于端到端冒烟验证注册、实名、保证金、接单与完成全链路。',
      location: '上海浦东',
      priceCents: 2000,
      depositCents: 1000,
    };

    // 1. 注册两个账号
    const buyerReg = await call('/api/auth/register', {
      method: 'POST',
      body: { name: '冒烟买家', email: `e2e-buyer-${stamp}@example.com`, password: PASSWORD, acceptTerms: true, ageConfirmed: true },
    });
    check('注册买家', buyerReg.status === 201 && buyerReg.payload.user && buyerReg.cookie, `HTTP ${buyerReg.status} ${JSON.stringify(buyerReg.payload).slice(0, 160)}`);
    const buyer = { id: buyerReg.payload.user.id, cookie: buyerReg.cookie };

    const providerReg = await call('/api/auth/register', {
      method: 'POST',
      body: { name: '冒烟接单方', email: `e2e-provider-${stamp}@example.com`, password: PASSWORD, acceptTerms: true, ageConfirmed: true },
    });
    check('注册接单方', providerReg.status === 201 && providerReg.payload.user && providerReg.cookie, `HTTP ${providerReg.status} ${JSON.stringify(providerReg.payload).slice(0, 160)}`);
    const provider = { id: providerReg.payload.user.id, cookie: providerReg.cookie };

    // 2. 管理员登录并审核双方实名
    const adminLogin = await call('/api/auth/login', { method: 'POST', body: ADMIN });
    check('管理员登录', adminLogin.status === 200 && adminLogin.cookie, `HTTP ${adminLogin.status}`);
    const adminCookie = adminLogin.cookie;

    const submitRealname = async (user, name, seq) => {
      const res = await call('/api/auth/realname', {
        method: 'POST',
        body: { name, idNumber: makeIdNumber({ birth: '19900101', seq }) },
        cookie: user.cookie,
      });
      check(`提交实名（${name}）`, res.status === 200 && res.payload.realname && res.payload.realname.status === 'PENDING', `HTTP ${res.status} ${JSON.stringify(res.payload).slice(0, 160)}`);
      const approve = await call(`/api/admin/realnames/${user.id}`, {
        method: 'POST',
        body: { action: 'APPROVE', note: 'E2E 冒烟自动审核' },
        cookie: adminCookie,
      });
      check(`审核通过实名（${name}）`, approve.status === 200 && approve.payload.realname && approve.payload.realname.status === 'APPROVED', `HTTP ${approve.status} ${JSON.stringify(approve.payload).slice(0, 160)}`);
    };
    await submitRealname(buyer, '冒烟买家', '811');
    await submitRealname(provider, '冒烟接单方', '812');

    // 3. 买家发单（待缴发布保证金）
    const created = await call('/api/orders', { method: 'POST', body: orderBody, cookie: buyer.cookie });
    check('买家发单并进入待缴保证金', created.status === 201 && created.payload.order && created.payload.order.status === 'PENDING_DEPOSIT', `HTTP ${created.status} ${JSON.stringify(created.payload).slice(0, 200)}`);
    const orderId = created.payload.order.id;

    // 4. 买家缴发布保证金 → 订单进入大厅
    const buyerDeposit = await call('/api/payments/deposit', {
      method: 'POST',
      body: { orderId, role: 'BUYER', amountCents: 1000 },
      cookie: buyer.cookie,
    });
    check('创建买家保证金流水', [200, 201].includes(buyerDeposit.status) && buyerDeposit.payload.payment && buyerDeposit.payload.payment.id, `HTTP ${buyerDeposit.status}`);
    const buyerConfirm = await call(`/api/payments/${buyerDeposit.payload.payment.id}/confirm`, { method: 'POST', body: {}, cookie: buyer.cookie });
    check('买家确认支付（演示）', buyerConfirm.status === 200, `HTTP ${buyerConfirm.status} ${JSON.stringify(buyerConfirm.payload).slice(0, 160)}`);
    const afterBuyerPay = await call(`/api/orders/${orderId}`, { cookie: buyer.cookie });
    check('订单进入待接单（OPEN）', afterBuyerPay.status === 200 && afterBuyerPay.payload.order && afterBuyerPay.payload.order.status === 'OPEN', `HTTP ${afterBuyerPay.status}`);

    // 5. 接单方缴保证金并抢单 → CLAIMED
    const providerDeposit = await call('/api/payments/deposit', {
      method: 'POST',
      body: { orderId, role: 'PROVIDER', amountCents: 1000 },
      cookie: provider.cookie,
    });
    check('创建接单方保证金流水', [200, 201].includes(providerDeposit.status) && providerDeposit.payload.payment && providerDeposit.payload.payment.id, `HTTP ${providerDeposit.status}`);
    const providerConfirm = await call(`/api/payments/${providerDeposit.payload.payment.id}/confirm`, { method: 'POST', body: {}, cookie: provider.cookie });
    check('接单方确认支付并抢单成功', providerConfirm.status === 200, `HTTP ${providerConfirm.status} ${JSON.stringify(providerConfirm.payload).slice(0, 200)}`);
    const claimed = await call(`/api/orders/${orderId}`, { cookie: provider.cookie });
    check('订单已接单（CLAIMED）', claimed.status === 200 && claimed.payload.order && claimed.payload.order.status === 'CLAIMED', `HTTP ${claimed.status} ${claimed.payload.order && claimed.payload.order.status}`);

    // 6. 开始服务 → 完成订单
    const startRes = await call(`/api/orders/${orderId}/start`, { method: 'POST', body: {}, cookie: provider.cookie });
    check('接单方开始服务（IN_PROGRESS）', startRes.status === 200, `HTTP ${startRes.status} ${JSON.stringify(startRes.payload).slice(0, 160)}`);
    const doneRes = await call(`/api/orders/${orderId}/complete`, { method: 'POST', body: {}, cookie: buyer.cookie });
    check('买家确认完成（COMPLETED）', doneRes.status === 200, `HTTP ${doneRes.status} ${JSON.stringify(doneRes.payload).slice(0, 160)}`);

    // 7. 完成后双方保证金退回
    const finalOrder = await call(`/api/orders/${orderId}`, { cookie: buyer.cookie });
    const order = finalOrder.payload.order || {};
    check(
      '订单完成且双方保证金已退回',
      order.status === 'COMPLETED' &&
        order.buyerDeposit && order.buyerDeposit.status === 'REFUNDED' &&
        order.providerDeposit && order.providerDeposit.status === 'REFUNDED',
      `status=${order.status} buyer=${order.buyerDeposit && order.buyerDeposit.status} provider=${order.providerDeposit && order.providerDeposit.status}`
    );

    console.log(`[e2e-smoke] PASS 共 ${steps.length} 步：注册 → 实名审核 → 发单 → 缴发布保证金 → 缴接单保证金抢单 → 开始 → 完成 → 保证金退回`);
  } catch (error) {
    console.error(`[e2e-smoke] FAIL：${error && error.message ? error.message : error}`);
    const tail = output.split(/\r?\n/).slice(-15).join('\n');
    if (tail.trim()) console.error(`--- 服务端日志尾部 ---\n${tail}`);
    process.exitCode = 1;
  } finally {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null || !existsSync(dir)) resolve();
      else {
        child.once('exit', resolve);
        setTimeout(resolve, 2000);
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('[e2e-smoke] 未处理异常：', error && error.stack ? error.stack : error);
  process.exit(1);
});
