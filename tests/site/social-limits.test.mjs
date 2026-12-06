// tests/site/social-limits.test.mjs —— 关注上限与频控（v21）。
//
// 背景：social.json 是整文件重写，关注没有上限也没有频控时，一个脚本就能把文件
// 灌到十几 MB，之后每次关注/取关都要重写整份文件（写放大）。
//
// 覆盖：
//   1. 关注数达到 MAX_FOLLOWING 后再关注 → 409，文案带实际上限；
//   2. 上限不是死的：取关一个之后可以继续关注；
//   3. 10 秒内第 11 次关注/取关 → 429，带 retry-after 与 retryAfter 字段。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, registerUser, startServer } from './helpers.mjs';

async function toggleFollow(base, me, targetId) {
  const response = await postJson(base, `/api/users/${targetId}/follow`, {}, me.cookie);
  return { response, payload: await response.json().catch(() => ({})) };
}

describe('关注上限', () => {
  let server;
  let me;
  let targets;

  beforeAll(async () => {
    server = await startServer({ MAX_FOLLOWING: '2' });
    me = await registerUser(server.base, { name: '上限测试关注者' });
    targets = [];
    for (let index = 0; index < 3; index += 1) {
      targets.push(await registerUser(server.base, { name: `上限测试目标${index + 1}` }));
    }
  });

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('达到上限后关注返回 409，取关一个后可以继续', async () => {
    for (const target of targets.slice(0, 2)) {
      const { response, payload } = await toggleFollow(server.base, me, target.payload.user.id);
      expect(response.status, JSON.stringify(payload)).toBe(200);
      expect(payload.following).toBe(true);
    }

    const blocked = await toggleFollow(server.base, me, targets[2].payload.user.id);
    expect(blocked.response.status).toBe(409);
    expect(blocked.payload.error).toContain('最多关注 2 人');

    // 上限是可释放的：取关一个，再关注第 3 个应当成功。
    const off = await toggleFollow(server.base, me, targets[0].payload.user.id);
    expect(off.response.status).toBe(200);
    expect(off.payload.following).toBe(false);

    const again = await toggleFollow(server.base, me, targets[2].payload.user.id);
    expect(again.response.status, JSON.stringify(again.payload)).toBe(200);
    expect(again.payload.following).toBe(true);
  }, 40000);
});

describe('关注频控', () => {
  let server;
  let me;
  let target;

  beforeAll(async () => {
    server = await startServer({ MAX_FOLLOWING: '200' });
    me = await registerUser(server.base, { name: '频控测试关注者' });
    target = await registerUser(server.base, { name: '频控测试目标' });
  });

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('10 秒内第 11 次关注/取关返回 429，并给出等待秒数', async () => {
    const targetId = target.payload.user.id;
    // 关注 / 取关交替，10 次都是合法操作。
    for (let index = 0; index < 10; index += 1) {
      const { response } = await toggleFollow(server.base, me, targetId);
      expect(response.status, `第 ${index + 1} 次`).toBe(200);
    }

    const limited = await toggleFollow(server.base, me, targetId);
    expect(limited.response.status).toBe(429);
    expect(limited.response.headers.get('retry-after')).toBeTruthy();
    expect(limited.payload.error).toContain('关注太频繁');
    expect(limited.payload.retryAfter).toBeGreaterThan(0);
  }, 40000);
});
