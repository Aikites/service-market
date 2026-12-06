// tests/site/display-name.test.mjs —— 称呼（昵称）校验（V21-2）。
//
// 为什么单独一组：昵称是长期展示位（会进别人的通知正文、帖子作者、订单卡片），
// 且注册后没有改名入口，入口卡不住就等于把审核口子开在了最显眼的位置。
//
// 覆盖：
//   1. 敏感词与官方保留词（管理员 / Admin / 全角 / 空格拆字）；
//   2. 零宽与不可见字符：直接 400，不做静默剥离；
//   3. 可见长度边界 2–30；
//   4. 正常昵称（含 emoji、中间空格）原样通过，不被改写。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerUser, startServer } from './helpers.mjs';

describe('称呼校验', () => {
  let server;

  beforeAll(async () => {
    server = await startServer();
  });

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('敏感词与官方保留词一律 400', async () => {
    const cases = [
      { name: '代考包过', expect: '违规内容' },
      { name: '管理员', expect: '官方或管理' },
      { name: 'Admin', expect: '官方或管理' },
      { name: 'ａｄｍｉｎ', expect: '官方或管理' },
      { name: '管 理 员', expect: '官方或管理' },
      { name: '平台官方客服', expect: '官方或管理' },
      { name: '实习版主', expect: '官方或管理' },
    ];

    for (const item of cases) {
      const { response, payload } = await registerUser(server.base, { name: item.name });
      expect(response.status, `${item.name} 应被拒绝`).toBe(400);
      expect(payload.ok).toBe(false);
      expect(payload.error, `${item.name} 的文案`).toContain(item.expect);
    }
  }, 40000);

  it('零宽与不可见字符直接拒绝，不静默剥离', async () => {
    const cases = ['\u200b\u200b', '赌\u200b博', 'a\u200db', '名字\u202e', '带\u0000控制符'];

    for (const name of cases) {
      const { response, payload } = await registerUser(server.base, { name });
      expect(response.status, `${JSON.stringify(name)} 应被拒绝`).toBe(400);
      expect(payload.error).toContain('零宽或控制字符');
    }
  }, 40000);

  it('长度按可见字符算：1 个字符和小数点外都拒绝', async () => {
    const tooShort = await registerUser(server.base, { name: '甲' });
    expect(tooShort.response.status).toBe(400);
    expect(tooShort.payload.error).toContain('称呼需');

    const tooLong = await registerUser(server.base, { name: '甲'.repeat(31) });
    expect(tooLong.response.status).toBe(400);
    expect(tooLong.payload.error).toContain('称呼需');

    // 30 个字符是上限内，必须能注册成功。
    const atLimit = await registerUser(server.base, { name: '甲'.repeat(30) });
    expect(atLimit.response.status).toBe(201);
  }, 40000);

  it('正常昵称原样通过（emoji、中文、中间空格）', async () => {
    const names = ['小明同学', '🌱🌱', 'Alice Wu', '阿强·修电脑'];

    for (const name of names) {
      const { response, payload } = await registerUser(server.base, { name });
      expect(response.status, `${name} 应注册成功`).toBe(201);
      expect(payload.user.name).toBe(name);
    }
  }, 40000);

  it('首尾空白被裁掉，中间连续空格压成一个', async () => {
    const { response, payload } = await registerUser(server.base, { name: '  小   明  ' });
    expect(response.status).toBe(201);
    expect(payload.user.name).toBe('小 明');
  }, 30000);
});
