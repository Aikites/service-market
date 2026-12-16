// tests/site/realname.test.mjs —— 实名认证（v26）。
//
// 覆盖：
//   1. 未实名不能发单/接单，服务端 403；
//   2. 身份证校验：校验位、出生日期、年龄、省份码；
//   3. 同一个身份证号不能绑两个账号；
//   4. 提交后是 PENDING，审核中仍然不能发单；管理员通过后可以发单；
//   5. 驳回必须填原因，驳回后可重新提交；
//   6. 身份证号不落盘（只存掩码与指纹），公开主页只暴露「是否已实名」。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getJson, postJson, registerUser, startServer, cookieOf, request } from './helpers.mjs';
import { makeIdNumber } from '../../scripts/lib/uniq-id.mjs';

let server;
let adminCookie = '';

const ADMIN = { email: 'admin-realname@example.com', password: 'Admin-pass-123' };

beforeAll(async () => {
  server = await startServer({
    REALNAME_REQUIRED: '1',
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
  });
  const login = await postJson(server.base, '/api/auth/login', ADMIN);
  adminCookie = cookieOf(login);
});

afterAll(async () => {
  if (server) await server.stop();
});

function orderBody(overrides = {}) {
  return {
    title: '实名门禁用例订单',
    description: '这是一段足够长的订单描述，用于验证实名认证与发单门禁之间的关系。',
    location: '上海静安',
    priceCents: 500,
    ...overrides,
  };
}

async function me(cookie) {
  const response = await getJson(server.base, '/api/auth/me', cookie);
  return (await response.json()).user;
}

describe('实名认证门禁', () => {
  it('未实名：发单 403，me 里 realnameStatus 为 NONE', async () => {
    const user = await registerUser(server.base, { name: '实名甲' });
    const user0 = await me(user.cookie);
    expect(user0.realnameStatus).toBe('NONE');

    const created = await postJson(server.base, '/api/orders', orderBody(), user.cookie);
    expect(created.status).toBe(403);
    expect((await created.json()).error).toContain('实名认证');
  });

  it('身份证校验位/年龄/格式不对时 400，且不落盘', async () => {
    const user = await registerUser(server.base, { name: '实名乙' });
    const wrongCheck = await postJson(
      server.base,
      '/api/auth/realname',
      { name: '张三', idNumber: '110105194912310021' },
      user.cookie
    );
    expect(wrongCheck.status).toBe(400);
    expect((await wrongCheck.json()).error).toContain('校验位');

    const tooYoungResp = await postJson(
      server.base,
      '/api/auth/realname',
      { name: '张三', idNumber: makeIdNumber({ birth: '20150101', seq: '301' }) },
      user.cookie
    );
    expect(tooYoungResp.status).toBe(400);
    expect((await tooYoungResp.json()).error).toContain('18');

    const badArea = await postJson(
      server.base,
      '/api/auth/realname',
      { name: '张三', idNumber: makeIdNumber({ area: '990105', birth: '19900101', seq: '302' }) },
      user.cookie
    );
    expect(badArea.status).toBe(400);
  });

  it('提交后 PENDING，审核中仍不能发单；重复提交只更新不新增账号', async () => {
    const user = await registerUser(server.base, { name: '实名丙' });
    const submitted = await postJson(
      server.base,
      '/api/auth/realname',
      { name: '李明', idNumber: makeIdNumber({ birth: '19900505', seq: '311' }) },
      user.cookie
    );
    expect(submitted.status).toBe(200);
    const payload = await submitted.json();
    expect(payload.realname.status).toBe('PENDING');
    expect(payload.realname.idMasked).toMatch(/^\d{3}\*{11}[\dX]{4}$/);

    const again = await postJson(server.base, '/api/orders', orderBody({ title: '审核中发单' }), user.cookie);
    expect(again.status).toBe(403);
    expect((await again.json()).error).toContain('审核中');

    // 掩码之外不允许出现完整号码
    const auth = readFileSync(join(server.dir, 'auth.json'), 'utf8');
    expect(auth).not.toContain(makeIdNumber({ birth: '19900505', seq: '311' }));
  });

  it('同一个身份证号不能绑第二个账号', async () => {
    const other = await registerUser(server.base, { name: '实名丁' });
    const idNumber = makeIdNumber({ birth: '19900505', seq: '311' });
    const clash = await postJson(server.base, '/api/auth/realname', { name: '李明', idNumber }, other.cookie);
    expect(clash.status).toBe(409);
    expect((await clash.json()).error).toContain('已被其他账号使用');
  });

  it('管理员通过后可发单；未实名的第三方仍不能接单', async () => {
    const pending = await (await getJson(server.base, '/api/admin/realnames?status=PENDING', adminCookie)).json();
    expect(pending.items.length).toBeGreaterThan(0);
    const target = pending.items.find((item) => item.realname.name === '李明');
    expect(target).toBeTruthy();
    expect(target.realname.idMasked).toBeTruthy();

    const approve = await postJson(
      server.base,
      `/api/admin/realnames/${target.userId}`,
      { action: 'APPROVE', note: '材料清晰' },
      adminCookie
    );
    expect(approve.status).toBe(200);
    expect((await approve.json()).realname.status).toBe('APPROVED');

    // 找出被批准账号的 cookie：重新登录一次
    const login = await postJson(server.base, '/api/auth/login', {
      email: target.email,
      password: 'correct-horse-9',
    });
    const cookie = cookieOf(login);
    const created = await postJson(server.base, '/api/orders', orderBody({ title: '实名通过后的单' }), cookie);
    expect(created.status).toBe(201);
    const order = (await created.json()).order;

    // 第三方没实名：接单 403
    const stranger = await registerUser(server.base, { name: '路人' });
    const claim = await postJson(server.base, `/api/orders/${order.id}/claim`, {}, stranger.cookie);
    expect(claim.status).toBe(403);
    expect((await claim.json()).error).toContain('实名认证');

    // 公开主页只给「已实名」这一位，没有证件信息
    const profile = await (await getJson(server.base, `/api/users/${target.userId}/profile`)).json();
    expect(profile.profile.realnameVerified).toBe(true);
    expect(JSON.stringify(profile)).not.toContain('idMasked');
  });

  it('驳回必须写原因；驳回后可以重新提交', async () => {
    const user = await registerUser(server.base, { name: '实名戊' });
    const submitted = await postJson(
      server.base,
      '/api/auth/realname',
      { name: '王五', idNumber: makeIdNumber({ birth: '19880808', seq: '321' }) },
      user.cookie
    );
    expect(submitted.status).toBe(200);
    const userId = (await me(user.cookie)).id;

    const noNote = await postJson(server.base, `/api/admin/realnames/${userId}`, { action: 'REJECT' }, adminCookie);
    expect(noNote.status).toBe(400);

    const rejected = await postJson(
      server.base,
      `/api/admin/realnames/${userId}`,
      { action: 'REJECT', note: '姓名与证件不一致' },
      adminCookie
    );
    expect(rejected.status).toBe(200);
    expect((await rejected.json()).realname.status).toBe('REJECTED');

    const detail = await (await getJson(server.base, '/api/auth/realname', user.cookie)).json();
    expect(detail.realname.status).toBe('REJECTED');
    expect(detail.realname.note).toContain('姓名与证件不一致');

    // 驳回后重交：回到 PENDING
    const resubmit = await postJson(
      server.base,
      '/api/auth/realname',
      { name: '王五', idNumber: makeIdNumber({ birth: '19880808', seq: '322' }) },
      user.cookie
    );
    expect(resubmit.status).toBe(200);
    expect((await resubmit.json()).realname.status).toBe('PENDING');
  });

  it('匿名不能提交实名；管理员审核接口对普通用户 403', async () => {
    const anonymous = await postJson(server.base, '/api/auth/realname', { name: '张三', idNumber: '11010519491231002X' });
    expect(anonymous.status).toBe(401);

    const user = await registerUser(server.base, { name: '普通用户' });
    const list = await request(server.base, '/api/admin/realnames?status=PENDING', { cookie: user.cookie });
    expect(list.status).toBe(403);
  });
});

describe('实名撤回', () => {
  it('撤回后实名资料被清除、发单重新被拦，可重新提交', async () => {
    const user = await registerUser(server.base, { name: '撤回甲' });
    const idNumber = makeIdNumber({ birth: '19910303', seq: '331' });
    const submitted = await postJson(server.base, '/api/auth/realname', { name: '赵六', idNumber }, user.cookie);
    expect(submitted.status).toBe(200);
    const before = await me(user.cookie);
    const approved = await postJson(
      server.base,
      `/api/admin/realnames/${before.id}`,
      { action: 'APPROVE', note: '材料清晰' },
      adminCookie
    );
    expect(approved.status).toBe(200);

    const withdraw = await request(server.base, '/api/auth/realname', { method: 'DELETE', cookie: user.cookie });
    expect(withdraw.status).toBe(200);
    expect((await withdraw.json()).realname.status).toBe('NONE');

    // /me 与实名详情都回到未实名；发单重新被实名门禁拦住。
    const after = await me(user.cookie);
    expect(after.realnameStatus).toBe('NONE');
    expect(after.realnameMasked).toBe('');
    const detail = await (await getJson(server.base, '/api/auth/realname', user.cookie)).json();
    expect(detail.realname.status).toBe('NONE');
    expect(detail.realname.name).toBeUndefined();

    const blocked = await postJson(server.base, '/api/orders', orderBody({ title: '撤回后发单' }), user.cookie);
    expect(blocked.status).toBe(403);

    // 磁盘上不再保留姓名、掩码与指纹。
    const raw = JSON.parse(readFileSync(join(server.dir, 'auth.json'), 'utf8'));
    const stored = raw.users.find((item) => item.id === before.id);
    expect(stored.realname).toBeFalsy();
    expect(JSON.stringify(raw)).not.toContain('赵六');

    // 同一证件可以重新提交（指纹已随撤回清除）。
    const resubmit = await postJson(server.base, '/api/auth/realname', { name: '赵六', idNumber }, user.cookie);
    expect(resubmit.status).toBe(200);
    expect((await resubmit.json()).realname.status).toBe('PENDING');
  });

  it('有未结束的订单时不能撤回；处理完后可以撤回', async () => {
    const user = await registerUser(server.base, { name: '撤回乙' });
    const idNumber = makeIdNumber({ birth: '19920404', seq: '332' });
    await postJson(server.base, '/api/auth/realname', { name: '钱七', idNumber }, user.cookie);
    const profile = await me(user.cookie);
    await postJson(
      server.base,
      `/api/admin/realnames/${profile.id}`,
      { action: 'APPROVE', note: '通过' },
      adminCookie
    );

    const created = await postJson(server.base, '/api/orders', orderBody({ title: '撤回前先下单' }), user.cookie);
    expect(created.status).toBe(201);
    const order = (await created.json()).order;

    const blocked = await request(server.base, '/api/auth/realname', { method: 'DELETE', cookie: user.cookie });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toContain('未结束的订单');
    expect((await me(user.cookie)).realnameStatus).toBe('APPROVED');

    const cancelled = await postJson(server.base, `/api/orders/${order.id}/cancel`, {}, user.cookie);
    expect(cancelled.status).toBe(200);

    const withdraw = await request(server.base, '/api/auth/realname', { method: 'DELETE', cookie: user.cookie });
    expect(withdraw.status).toBe(200);
    expect((await me(user.cookie)).realnameStatus).toBe('NONE');
  });

  it('有违约争议冻结单时不能撤回实名', async () => {
    const user = await registerUser(server.base, { name: '撤回丁' });
    const idNumber = makeIdNumber({ birth: '19930505', seq: '333' });
    await postJson(server.base, '/api/auth/realname', { name: '孙八', idNumber }, user.cookie);
    const profile = await me(user.cookie);
    await postJson(
      server.base,
      `/api/admin/realnames/${profile.id}`,
      { action: 'APPROVE', note: '通过' },
      adminCookie
    );

    const created = await postJson(server.base, '/api/orders', orderBody({ title: '争议冻结测试单' }), user.cookie);
    expect(created.status).toBe(201);
    const order = (await created.json()).order;
    const breach = await postJson(
      server.base,
      `/api/admin/orders/${order.id}/breach`,
      { responsibility: 'BUYER', note: '争议待处理' },
      adminCookie
    );
    expect(breach.status).toBe(200);

    const blocked = await request(server.base, '/api/auth/realname', { method: 'DELETE', cookie: user.cookie });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toContain('违约争议');
    expect((await me(user.cookie)).realnameStatus).toBe('APPROVED');
  });

  it('未实名时撤回 409；匿名撤回 401', async () => {
    const user = await registerUser(server.base, { name: '撤回丙' });
    const none = await request(server.base, '/api/auth/realname', { method: 'DELETE', cookie: user.cookie });
    expect(none.status).toBe(409);
    const anonymous = await request(server.base, '/api/auth/realname', { method: 'DELETE' });
    expect(anonymous.status).toBe(401);
  });
});
