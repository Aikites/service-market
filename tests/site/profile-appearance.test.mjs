// tests/site/profile-appearance.test.mjs —— 主页装扮（v27）。
//
// 覆盖：
//   1. 没设置过的账号有稳定默认外观（同一账号每次同一个主题）；
//   2. 保存预设主题：强调色跟着主题走，签名压平换行、超长拒绝；
//   3. 数值与枚举校验：模糊、遮罩、对齐、颜色格式、未知主题；
//   4. 自定义背景必须是自己的图：别人上传的 URL 一律 400；
//   5. 公开主页能拿到签名与装扮（匿名可见），但不含邮箱等私密字段；
//   6. 恢复默认：外观回到默认，自定义图被回收、配额清零；
//   7. 主页评价列表接口结构（空账号）。
//
// 这些用例只关心装扮本身，实名门禁关掉（REALNAME_REQUIRED=0）。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cookieOf, getJson, postJson, registerUser, request, startServer } from './helpers.mjs';

let server;

// 一张 1×1 的 PNG，够过文件头判定，也不会让测试变慢。
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+p0ZxAAAAAElFTkSuQmCC';

beforeAll(async () => {
  server = await startServer({ REALNAME_REQUIRED: '0' });
});

afterAll(async () => {
  if (server) await server.stop();
});

function putJson(pathname, body, cookie) {
  return request(server.base, pathname, { method: 'PUT', body, cookie });
}

async function json(response) {
  return response.json().catch(() => ({}));
}

async function meOf(cookie) {
  const response = await getJson(server.base, '/api/auth/me', cookie);
  return (await response.json()).user;
}

async function uploadPng(cookie) {
  const response = await postJson(server.base, '/api/uploads/image', { data: PNG }, cookie);
  const payload = await json(response);
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.url;
}

describe('主页装扮', () => {
  it('未登录读写都被拒', async () => {
    expect((await getJson(server.base, '/api/profile/appearance')).status).toBe(401);
    expect((await putJson('/api/profile/appearance', { theme: 'forest' }, '')).status).toBe(401);
  });

  it('新账号有稳定的默认主题，主题表与阈值随接口下发', async () => {
    const user = await registerUser(server.base, { name: '装扮新人' });
    const first = await json(await getJson(server.base, '/api/profile/appearance', user.cookie));
    const second = await json(await getJson(server.base, '/api/profile/appearance', user.cookie));

    expect(first.ok).toBe(true);
    expect(first.appearance.customized).toBe(false);
    expect(first.appearance.bio).toBe('');
    expect(first.appearance.theme).toBe(second.appearance.theme);
    expect(first.appearance.accent).toBe(second.appearance.accent);
    expect(first.defaults.theme).toBe(first.appearance.theme);
    expect(Array.isArray(first.themes)).toBe(true);
    expect(first.themes.length).toBeGreaterThanOrEqual(6);
    expect(first.limits.bioMax).toBe(60);
    expect(first.limits.blurMax).toBe(20);
    expect(first.limits.aligns).toEqual(['top', 'center', 'bottom']);
  });

  it('保存预设主题：强调色跟随主题，签名压平换行', async () => {
    const user = await registerUser(server.base, { name: '装扮乙' });
    const saved = await putJson(
      '/api/profile/appearance',
      { theme: 'forest', bio: '  接跑腿\n 浦东一带  ', blur: 6, overlay: 0.45, align: 'top' },
      user.cookie
    );
    const payload = await json(saved);
    expect(saved.status, JSON.stringify(payload)).toBe(200);
    expect(payload.appearance.theme).toBe('forest');
    expect(payload.appearance.accent).toBe('#34d399');
    expect(payload.appearance.bio).toBe('接跑腿 浦东一带');
    expect(payload.appearance.blur).toBe(6);
    expect(payload.appearance.overlay).toBe(0.45);
    expect(payload.appearance.align).toBe('top');
    expect(payload.appearance.customized).toBe(true);

    const again = await json(await getJson(server.base, '/api/profile/appearance', user.cookie));
    expect(again.appearance).toMatchObject({
      theme: 'forest',
      accent: '#34d399',
      bio: '接跑腿 浦东一带',
      blur: 6,
      overlay: 0.45,
      align: 'top',
    });
  });

  it('非法值一律 400，且不会改掉已有装扮', async () => {
    const user = await registerUser(server.base, { name: '装扮丙' });
    await putJson('/api/profile/appearance', { theme: 'ocean', bio: '原有签名' }, user.cookie);

    const cases = [
      [{ theme: 'no-such-theme' }, '主题不存在'],
      [{ blur: 21 }, '模糊'],
      [{ blur: -1 }, '模糊'],
      [{ overlay: 0.9 }, '遮罩'],
      [{ align: 'left' }, '对齐'],
      [{ accent: 'red' }, '强调色'],
      [{ bio: 'x'.repeat(61) }, '签名'],
      [{ theme: 'CUSTOM' }, '背景图'],
    ];
    for (const [body, hint] of cases) {
      const response = await putJson('/api/profile/appearance', body, user.cookie);
      const payload = await json(response);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(String(payload.error)).toContain(hint);
    }

    const after = await json(await getJson(server.base, '/api/profile/appearance', user.cookie));
    expect(after.appearance.theme).toBe('ocean');
    expect(after.appearance.bio).toBe('原有签名');
  });

  it('自定义背景只能用自己上传的图；公开主页匿名可见', async () => {
    const owner = await registerUser(server.base, { name: '装扮房主' });
    const other = await registerUser(server.base, { name: '装扮路人' });
    const url = await uploadPng(owner.cookie);

    const stolen = await putJson('/api/profile/appearance', { theme: 'CUSTOM', coverUrl: url }, other.cookie);
    expect(stolen.status).toBe(400);
    expect(String((await json(stolen)).error)).toContain('背景图');

    const saved = await putJson(
      '/api/profile/appearance',
      { theme: 'CUSTOM', coverUrl: url, accent: '#ff8800', bio: '主页有背景图' },
      owner.cookie
    );
    const payload = await json(saved);
    expect(saved.status, JSON.stringify(payload)).toBe(200);
    expect(payload.appearance.coverUrl).toBe(url);
    expect(payload.appearance.accent).toBe('#ff8800');

    const ownerId = (await meOf(owner.cookie)).id;
    const profile = await json(await getJson(server.base, `/api/users/${ownerId}/profile`));
    expect(profile.profile.bio).toBe('主页有背景图');
    expect(profile.profile.appearance.coverUrl).toBe(url);
    expect(profile.profile.appearance.customized).toBe(true);
    expect(profile.profile.appearance.colors).toBe(null);
    expect(JSON.stringify(profile)).not.toContain('@example.com');
    expect(profile.profile.email).toBeUndefined();
  });

  it('换预设主题会清掉背景图，旧文件被回收', async () => {
    const user = await registerUser(server.base, { name: '装扮回收' });
    const url = await uploadPng(user.cookie);
    const saved = await json(
      await putJson('/api/profile/appearance', { theme: 'CUSTOM', coverUrl: url }, user.cookie)
    );
    expect(saved.appearance.coverUrl).toBe(url);

    const name = url.replace('/uploads/', '');
    const file = join(server.dir, 'uploads', name);
    expect(existsSync(file)).toBe(true);

    const switched = await json(
      await putJson('/api/profile/appearance', { theme: 'rose', coverUrl: url }, user.cookie)
    );
    expect(switched.appearance.theme).toBe('rose');
    expect(switched.appearance.coverUrl).toBe(null);
    expect(existsSync(file)).toBe(false);

    const index = JSON.parse(readFileSync(join(server.dir, 'uploads.json'), 'utf8'));
    expect(index.files.some((item) => item.name === name)).toBe(false);
  });

  it('恢复默认：外观回到默认值，自定义图一并删除', async () => {
    const user = await registerUser(server.base, { name: '装扮重置' });
    const url = await uploadPng(user.cookie);
    await putJson('/api/profile/appearance', { theme: 'CUSTOM', coverUrl: url, bio: '即将被重置' }, user.cookie);
    const name = url.replace('/uploads/', '');

    const reset = await json(
      await request(server.base, '/api/profile/appearance', { method: 'DELETE', cookie: user.cookie })
    );
    expect(reset.appearance.customized).toBe(false);
    expect(reset.appearance.coverUrl).toBe(null);
    expect(reset.appearance.bio).toBe('');
    expect(reset.appearance.theme).toBe(reset.defaults.theme);

    expect(existsSync(join(server.dir, 'uploads', name))).toBe(false);
    const leftovers = existsSync(join(server.dir, 'uploads'))
      ? readdirSync(join(server.dir, 'uploads')).filter((item) => item === name)
      : [];
    expect(leftovers).toEqual([]);
  });

  it('主页评价列表：空账号返回 0 条与 NEW 摘要', async () => {
    const user = await registerUser(server.base, { name: '评价空号' });
    const id = (await meOf(user.cookie)).id;
    const payload = await json(await getJson(server.base, `/api/users/${id}/reviews`));
    expect(payload.ok).toBe(true);
    expect(payload.total).toBe(0);
    expect(payload.items).toEqual([]);
    expect(payload.summary).toMatchObject({ count: 0, average: null, level: 'NEW' });
  });
});
