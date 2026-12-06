// tests/site/sensitive-words.test.mjs —— 敏感词拦截（第二批 B2-2）。
//
// 覆盖：
//   1. 发帖标题/正文命中 → 400，且响应体不回显命中词；
//   2. 回复 / 订单 / 私信命中同样 400，正常内容不受影响；
//   3. SENSITIVE_WORDS 追加词生效；
//   4. MODERATION_DISABLED=1 时放行（应急开关）。
//
// 注意：本文件与已有的 moderation.test.mjs（私信拉黑与举报）不是一回事，勿合并。

import { afterAll, describe, expect, it } from 'vitest';
import { postJson, registerUser, startServer } from './helpers.mjs';

function orderBody(overrides = {}) {
  return {
    title: '敏感词测试订单',
    description: '这是一段足够长的订单描述，用于验证敏感词拦截逻辑。',
    location: '上海徐汇',
    priceCents: 800,
    ...overrides,
  };
}

describe('敏感词拦截', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('发帖 / 回复 / 订单 / 私信命中即 400，且不回显命中词', async () => {
    server = await startServer({ SENSITIVE_WORDS: '测试专用词' });
    const alice = await registerUser(server.base, { name: '敏感词用户甲' });
    const bob = await registerUser(server.base, { name: '敏感词用户乙' });

    const thread = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'chat', title: '这里有博彩信息', content: '正文写得很长很长，足够通过长度校验。' },
      alice.cookie
    );
    const threadBody = await thread.json();
    expect(thread.status).toBe(400);
    expect(threadBody.error).toContain('标题或正文');
    expect(JSON.stringify(threadBody)).not.toContain('博彩');

    const okThread = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'chat', title: '正常的技术讨论帖', content: '这是一段完全正常的正文内容，用于确认不误伤。' },
      alice.cookie
    );
    expect(okThread.status).toBe(201);
    const threadId = (await okThread.json()).thread.id;

    const reply = await postJson(
      server.base,
      `/api/forum/threads/${threadId}/replies`,
      { content: '代考包过，联系我' },
      bob.cookie
    );
    expect(reply.status).toBe(400);

    const order = await postJson(
      server.base,
      '/api/orders',
      orderBody({ description: '需要处理一些赌博相关的内容，长度足够通过校验。' }),
      alice.cookie
    );
    expect(order.status).toBe(400);

    const message = await postJson(
      server.base,
      `/api/messages/with/${bob.payload.user.id}`,
      { body: '色情内容测试' },
      alice.cookie
    );
    expect(message.status).toBe(400);

    const custom = await postJson(
      server.base,
      '/api/forum/threads',
      { boardSlug: 'chat', title: '追加词也要拦住', content: '这一段包含测试专用词，应该被拦下来。' },
      alice.cookie
    );
    expect(custom.status).toBe(400);
  }, 40000);

  it('零宽字符与标点拆字绕不过去（V21-3）', async () => {
    const user = await registerUser(server.base, { name: '拆字测试用户' });

    // 零宽/格式字符不属于 \s，旧实现只去空白，插一个 U+200B 就能通过。
    const zeroWidth = ['赌\u200b博', '赌\u200c博', '赌\u200d博', '赌\ufeff博', '赌\u00ad博'];
    // 去标点的二次匹配：这些在映射成「赌博」后命中。
    const splitByPunctuation = ['赌·博', '赌-博', '赌.博'];

    for (const phrase of [...zeroWidth, ...splitByPunctuation]) {
      const response = await postJson(
        server.base,
        '/api/forum/threads',
        {
          boardSlug: 'chat',
          title: '拆字绕过测试帖',
          content: `正文里写了${phrase}两个字，长度足够通过校验。`,
        },
        user.cookie
      );
      expect(response.status, `${JSON.stringify(phrase)} 应被拦截`).toBe(400);
    }

    // 对照：把这些字符用在正常内容里不该误伤。
    const fine = await postJson(
      server.base,
      '/api/forum/threads',
      {
        boardSlug: 'chat',
        title: '正常的时间·地点说明',
        content: '活动地点在上海-静安，欢迎正常交流，中间带标点没有问题。',
      },
      user.cookie
    );
    expect(fine.status).toBe(201);
  }, 40000);

  it('MODERATION_DISABLED=1 时放行（应急开关）', async () => {
    const off = await startServer({ MODERATION_DISABLED: '1' });
    try {
      const user = await registerUser(off.base, { name: '关闭拦截用户' });
      const response = await postJson(
        off.base,
        '/api/forum/threads',
        { boardSlug: 'chat', title: '博彩也能发出去', content: '这是一段足够长的正文，用于验证应急开关。' },
        user.cookie
      );
      expect(response.status).toBe(201);
    } finally {
      await off.stop();
    }
  }, 30000);
});
