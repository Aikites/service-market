// tests/site/email-gate.test.mjs —— 邮箱验证门禁（v38）：EMAIL_VERIFY_REQUIRED=1 时未验证不能发单/接单。
//
// 覆盖：
//   1. 实名已通过但邮箱未验证：发单 403、错误信息提示邮箱验证；
//   2. 完成邮箱验证后同一账号可以发单；
//   3. 未验证邮箱的接单方抢单 403；验证后可接单；
//   4. 管理员的邮箱状态不影响后台入口（不受门禁限制，由其它用例覆盖）。
// 默认关闭（未设 EMAIL_VERIFY_REQUIRED）时的行为由全部既有用例覆盖。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { cookieOf, getJson, postJson, registerUser, startServer } from './helpers.mjs';
import { makeIdNumber } from '../../scripts/lib/uniq-id.mjs';

let server;
let adminCookie = '';
const ADMIN = { email: 'admin-emailgate@example.com', password: 'Admin-pass-123' };

beforeAll(async () => {
  server = await startServer({
    REALNAME_REQUIRED: '1',
    EMAIL_VERIFY_REQUIRED: '1',
    DEPOSIT_REQUIRED: '0',
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
  });
  server.outboxDir = `${server.dir}/outbox`;
  const login = await postJson(server.base, '/api/auth/login', ADMIN);
  adminCookie = cookieOf(login);
});

afterAll(async () => {
  if (server) await server.stop();
});

function orderBody(overrides = {}) {
  return {
    title: '邮箱门禁用例订单',
    description: '这是一段足够长的订单描述，用于验证邮箱验证门禁与发单接单之间的关系。',
    location: '上海浦东',
    priceCents: 500,
    ...overrides,
  };
}

async function verifyRealname(cookie, name, seq) {
  const submitted = await postJson(
    server.base,
    '/api/auth/realname',
    { name, idNumber: makeIdNumber({ birth: '19920303', seq }) },
    cookie
  );
  expect(submitted.status).toBe(200);
  const me = await (await getJson(server.base, '/api/auth/me', cookie)).json();
  const approved = await postJson(
    server.base,
    `/api/admin/realnames/${me.user.id}`,
    { action: 'APPROVE', note: '邮箱门禁用例' },
    adminCookie
  );
  expect(approved.status, await approved.clone().text()).toBe(200);
}

function verificationTokenFor(email) {
  const files = readdirSync(server.outboxDir).sort();
  for (let index = files.length - 1; index >= 0; index -= 1) {
    const text = readFileSync(`${server.outboxDir}/${files[index]}`, 'utf8');
    if (!text.includes(email)) continue;
    const match = /\/verify-email\?token=([A-Za-z0-9_-]+)/.exec(text);
    if (match) return match[1];
  }
  return '';
}

describe('邮箱验证门禁（EMAIL_VERIFY_REQUIRED=1）', () => {
  it('未验证邮箱不能发单，验证后可以发单；未验证不能接单，验证后可以接单', async () => {
    const buyer = await registerUser(server.base, { name: '邮箱买家' });
    expect(buyer.response.status, JSON.stringify(buyer.payload)).toBe(201);
    expect(buyer.payload.user.emailVerified).toBe(false);
    await verifyRealname(buyer.cookie, '邮箱买家', '711');

    const me = await (await getJson(server.base, '/api/auth/me', buyer.cookie)).json();
    expect(me.user.realnameStatus).toBe('APPROVED');
    expect(me.user.emailVerified).toBe(false);

    const blocked = await postJson(server.base, '/api/orders', orderBody({ title: '未验证邮箱发单' }), buyer.cookie);
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error).toContain('邮箱验证');

    const token = verificationTokenFor(buyer.email);
    expect(token).toBeTruthy();
    const verified = await postJson(server.base, '/api/auth/verify-email', { token }, buyer.cookie);
    expect(verified.status).toBe(200);

    const created = await postJson(server.base, '/api/orders', orderBody({ title: '已验证邮箱发单' }), buyer.cookie);
    const createdBody = await created.json();
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    const orderId = createdBody.order.id;
    expect(orderId).toBeTruthy();

    // 接单方：实名通过但邮箱未验证 → 接单 403
    const provider = await registerUser(server.base, { name: '邮箱接单方' });
    expect(provider.response.status, JSON.stringify(provider.payload)).toBe(201);
    await verifyRealname(provider.cookie, '邮箱接单方', '712');

    const claimBlocked = await postJson(server.base, `/api/orders/${orderId}/claim`, {}, provider.cookie);
    expect(claimBlocked.status).toBe(403);
    expect((await claimBlocked.json()).error).toContain('邮箱验证');

    const providerToken = verificationTokenFor(provider.email);
    expect(providerToken).toBeTruthy();
    const providerVerified = await postJson(server.base, '/api/auth/verify-email', { token: providerToken }, provider.cookie);
    expect(providerVerified.status).toBe(200);

    const claimed = await postJson(server.base, `/api/orders/${orderId}/claim`, {}, provider.cookie);
    const claimedBody = await claimed.json();
    expect(claimed.status, JSON.stringify(claimedBody)).toBe(200);
    expect(claimedBody.order.status).toBe('CLAIMED');
  }, 30000);
});
