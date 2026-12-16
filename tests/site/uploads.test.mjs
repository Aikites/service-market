// tests/site/uploads.test.mjs —— 图片上传（第二批 B2-6）。
//
// 覆盖：
//   1. 未登录 401；合法 PNG 上传 201 且能按 URL 取回（content-type 正确）；
//   2. 伪造图片（文本冒充 PNG）400；超过 8MB 413；CSP 允许 blob: 预览；
//   3. 帖子附图：4 张 400、伪造地址 400、真实地址 201 且详情返回 images；
//   4. 静态读取禁止路径穿越。

import { afterAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

// 1×1 透明 PNG。
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function threadBody(overrides = {}) {
  return {
    boardSlug: 'chat',
    title: '带图的帖子标题',
    content: '这是一段足够长的正文，用于验证帖子附图的上传与展示。',
    ...overrides,
  };
}

describe('图片上传', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('上传、取回、类型与大小校验、帖子附图', async () => {
    server = await startServer();
    const user = await registerUser(server.base, { name: '上传用户' });

    // 前端压缩依赖 URL.createObjectURL 的 blob: 预览；CSP 漏掉 blob: 会让
    // 所有上传在“读取本地图片”这一步就失败，且浏览器只在控制台报错。
    const page = await fetch(server.base + '/');
    const csp = page.headers.get('content-security-policy') || '';
    expect(csp, csp).toContain("img-src 'self' data: blob:");

    const anonymous = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 });
    expect(anonymous.status).toBe(401);

    const uploaded = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 }, user.cookie);
    const uploadedBody = await uploaded.json();
    expect(uploaded.status, JSON.stringify(uploadedBody)).toBe(201);
    expect(uploadedBody.mime).toBe('image/png');
    expect(uploadedBody.url).toMatch(/^\/uploads\/[A-Za-z0-9_-]{16,64}\.png$/);

    const fetched = await fetch(server.base + uploadedBody.url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-type')).toBe('image/png');
    expect(Number(fetched.headers.get('content-length'))).toBeGreaterThan(0);

    const fake = await postJson(
      server.base,
      '/api/uploads/image',
      { data: Buffer.from('this is definitely not an image').toString('base64') },
      user.cookie
    );
    expect(fake.status).toBe(400);

    const huge = Buffer.alloc(8 * 1024 * 1024 + 8, 0xff);
    huge[0] = 0xff;
    huge[1] = 0xd8;
    huge[2] = 0xff;
    const oversize = await postJson(
      server.base,
      '/api/uploads/image',
      { data: huge.toString('base64') },
      user.cookie
    );
    expect(oversize.status).toBe(413);
    // 文案必须说清楚上限是多少，否则用户只看到「请求体过大」不知道怎么改。
    expect((await oversize.json()).error).toContain('8MB');

    const goodThread = await postJson(
      server.base,
      '/api/forum/threads',
      threadBody({ images: [uploadedBody.url] }),
      user.cookie
    );
    expect(goodThread.status).toBe(201);
    const goodBody = await goodThread.json();
    expect(goodBody.thread.images).toEqual([uploadedBody.url]);

    const detail = await (await getJson(server.base, `/api/forum/threads/${goodBody.thread.id}`)).json();
    expect(detail.thread.images).toEqual([uploadedBody.url]);

    const tooMany = await postJson(
      server.base,
      '/api/forum/threads',
      threadBody({ images: Array(4).fill(uploadedBody.url) }),
      user.cookie
    );
    expect(tooMany.status).toBe(400);

    const fakeUrl = await postJson(
      server.base,
      '/api/forum/threads',
      threadBody({ images: ['/uploads/aaaaaaaaaaaaaaaa.png'] }),
      user.cookie
    );
    expect(fakeUrl.status).toBe(400);

    const traversal = await fetch(server.base + '/uploads/..%2Fauth.json');
    expect([404, 400]).toContain(traversal.status);
  }, 40000);
});
