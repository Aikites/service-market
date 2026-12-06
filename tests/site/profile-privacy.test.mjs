// tests/site/profile-privacy.test.mjs —— 公开资料不泄露角色（v22 收尾第 1 项）。
//
// 背景：个人主页对匿名访客开放，之前 profile 直接下发 role。
// 管理员账号一旦被识别，等于给攻击者一张"优先攻击目标"名单。
//
// 覆盖：
//   1. 匿名 / 登录看别人的 profile 都没有 role 字段；
//   2. 看自己的 profile 也没有（本人角色从 /api/auth/me 拿）；
//   3. 管理员账号的公开资料与普通用户字段集一致。

import { afterAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

describe('公开资料的字段边界', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('profile 不下发 role，管理员与普通用户字段一致', async () => {
    server = await startServer({ ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'Admin-pass-123' });
    const normal = await registerUser(server.base, { name: '普通资料用户' });
    const other = await registerUser(server.base, { name: '旁观看资料用户' });

    // 注册第一个用户时会创建 ADMIN_EMAIL 对应的管理员，登录拿真实 ADMIN 账号。
    const login = await postJson(server.base, '/api/auth/login', {
      email: 'admin@example.com',
      password: 'Admin-pass-123',
    });
    const loginBody = await login.json();
    expect(login.status, JSON.stringify(loginBody)).toBe(200);
    const adminId = loginBody.user.id;

    const fieldsOf = (profile) => Object.keys(profile).sort();

    const normalProfile = await (await getJson(server.base, `/api/users/${normal.payload.user.id}/profile`)).json();
    const adminProfile = await (await getJson(server.base, `/api/users/${adminId}/profile`)).json();
    // 两个账号的公开字段集完全一致 —— 否则"字段多出来的那个"本身就是线索。
    expect(fieldsOf(adminProfile.profile)).toEqual(fieldsOf(normalProfile.profile));

    for (const [label, id, cookie] of [
      ['匿名看普通用户', normal.payload.user.id, ''],
      ['登录看普通用户', normal.payload.user.id, other.cookie],
      ['匿名看管理员', adminId, ''],
      ['登录看管理员', adminId, other.cookie],
      ['看自己', normal.payload.user.id, normal.cookie],
    ]) {
      const response = await getJson(server.base, `/api/users/${id}/profile`, cookie);
      const body = await response.json();
      expect(response.status, `${label}: ${JSON.stringify(body)}`).toBe(200);
      expect(body.profile, label).toBeTruthy();
      expect(Object.keys(body.profile), label).not.toContain('role');
      expect(body.profile.creditTier, label).toBeTruthy();
    }

    // 本人的角色仍然能从 /api/auth/me 拿到，登录页/导航不受影响。
    const me = await (await getJson(server.base, '/api/auth/me', normal.cookie)).json();
    expect(me.user.role).toBe('USER');
  }, 40000);
});
