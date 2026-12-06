// tests/site/follow-feed.test.mjs —— 个人主页 + 关注/动态流（第二批 B2-4 / B2-5）。
//
// 覆盖：
//   1. 关注/取关切换、重复关注不产生重复关系，自己/不存在用户被拒；
//   2. 个人主页统计正确，且不泄露邮箱与 IP；
//   3. 动态流只含关注对象 + 自己，取关后消失；
//   4. 无关注时回全站热门并标 fallback；匿名访问 401；分页 total 正确。

import { afterAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

function threadBody(overrides = {}) {
  return {
    boardSlug: 'chat',
    title: '关注动态测试帖',
    content: '这是一段足够长的正文，用于验证个人主页与关注动态。',
    ...overrides,
  };
}

describe('关注与动态流', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('关注切换、主页统计、动态流与脱敏', async () => {
    server = await startServer();
    const alice = await registerUser(server.base, { name: '动态用户甲' });
    const bob = await registerUser(server.base, { name: '动态用户乙' });
    const carol = await registerUser(server.base, { name: '动态用户丙' });
    const bobId = bob.payload.user.id;

    for (const title of ['乙的第一帖', '乙的第二帖']) {
      const response = await postJson(server.base, '/api/forum/threads', threadBody({ title }), bob.cookie);
      expect(response.status).toBe(201);
    }
    const carolThread = await postJson(
      server.base,
      '/api/forum/threads',
      threadBody({ title: '丙的独立帖' }),
      carol.cookie
    );
    expect(carolThread.status).toBe(201);

    // 不能关注自己 / 不存在的用户
    const self = await postJson(
      server.base,
      `/api/users/${alice.payload.user.id}/follow`,
      {},
      alice.cookie
    );
    expect(self.status).toBe(400);
    const missing = await postJson(server.base, '/api/users/usr_notexist/follow', {}, alice.cookie);
    expect(missing.status).toBe(404);

    const follow = await postJson(server.base, `/api/users/${bobId}/follow`, {}, alice.cookie);
    expect(follow.status).toBe(200);
    expect((await follow.json()).following).toBe(true);

    // 再点一次是取关（切换语义），第三次重新关注
    const unfollow = await postJson(server.base, `/api/users/${bobId}/follow`, {}, alice.cookie);
    expect((await unfollow.json()).following).toBe(false);
    const refollow = await postJson(server.base, `/api/users/${bobId}/follow`, {}, alice.cookie);
    expect((await refollow.json()).following).toBe(true);

    const profileResponse = await getJson(server.base, `/api/users/${bobId}/profile`, alice.cookie);
    const profileBody = await profileResponse.json();
    expect(profileResponse.status).toBe(200);
    expect(profileBody.profile.name).toBe('动态用户乙');
    expect(profileBody.profile.stats.threadCount).toBe(2);
    expect(profileBody.profile.recentThreads.length).toBe(2);
    expect(profileBody.profile.following).toBe(true);
    expect(profileBody.profile.stats.followerCount).toBe(1);
    // 脱敏：主页响应不能带邮箱、IP、密码哈希
    const profileJson = JSON.stringify(profileBody);
    expect(profileJson).not.toContain(bob.email);
    expect(profileJson).not.toContain('lastIp');
    expect(profileJson).not.toContain('passwordHash');

    const followers = await (await getJson(server.base, `/api/users/${bobId}/followers`)).json();
    expect(followers.total).toBe(1);
    expect(followers.items[0].name).toBe('动态用户甲');

    // 动态流：关注乙 + 自己；丙的帖子不应出现
    await postJson(server.base, '/api/forum/threads', threadBody({ title: '甲的自留帖' }), alice.cookie);
    const feedResponse = await getJson(server.base, '/api/feed', alice.cookie);
    const feed = await feedResponse.json();
    expect(feedResponse.status).toBe(200);
    expect(feed.fallback).toBe(false);
    const titles = feed.items.map((item) => item.title);
    expect(titles).toContain('乙的第一帖');
    expect(titles).toContain('乙的第二帖');
    expect(titles).toContain('甲的自留帖');
    expect(titles).not.toContain('丙的独立帖');

    const paged = await (await getJson(server.base, '/api/feed?pageSize=2&page=2', alice.cookie)).json();
    expect(paged.total).toBe(3);
    expect(paged.items.length).toBe(1);

    // 取关后没有关注对象 → 回落到全站热门（fallback=true），不再只显示关注内容
    await postJson(server.base, `/api/users/${bobId}/follow`, {}, alice.cookie);
    const afterUnfollow = await (await getJson(server.base, '/api/feed', alice.cookie)).json();
    expect(afterUnfollow.fallback).toBe(true);
    expect(afterUnfollow.items.map((item) => item.title)).toContain('甲的自留帖');

    const anonymous = await getJson(server.base, '/api/feed');
    expect(anonymous.status).toBe(401);
  }, 40000);

  it('无关注时回全站热门并标 fallback', async () => {
    const dave = await registerUser(server.base, { name: '无关注用户' });
    const feed = await (await getJson(server.base, '/api/feed', dave.cookie)).json();
    expect(feed.fallback).toBe(true);
    expect(feed.items.length).toBeGreaterThan(0);
    expect(feed.items[0].title).toBeTruthy();
  }, 30000);
});
