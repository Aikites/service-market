// tests/site/static-cache.test.mjs —— 静态资源的 304 协商缓存。
// 之前只有 last-modified 头但没有比对逻辑，浏览器每次都得整份重下 CSS/JS。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  server = await startServer({ SITE_ORIGIN: '' });
});

afterAll(async () => {
  await server.stop();
});

describe('静态资源协商缓存', () => {
  it('首次请求返回 200 + last-modified', async () => {
    const res = await request(server.base, '/assets/nav.css');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('last-modified')).toBeTruthy();
    expect((await res.text()).length).toBeGreaterThan(500);
  });

  it('If-Modified-Since 等于 last-modified 时返回 304 且无正文', async () => {
    const first = await request(server.base, '/assets/nav.css');
    const lm = first.headers.get('last-modified');
    await first.text();

    const res = await request(server.base, '/assets/nav.css', { headers: { 'if-modified-since': lm } });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
  });

  it('If-Modified-Since 早于文件时间时返回完整内容', async () => {
    const res = await request(server.base, '/assets/nav.css', {
      headers: { 'if-modified-since': new Date(0).toUTCString() },
    });
    expect(res.status).toBe(200);
    expect((await res.text()).length).toBeGreaterThan(500);
  });

  it('HEAD 也走 304，不返回正文', async () => {
    const head = await request(server.base, '/assets/nav.js', { method: 'HEAD' });
    const lm = head.headers.get('last-modified');
    expect(head.status).toBe(200);

    const res = await request(server.base, '/assets/nav.js', {
      method: 'HEAD',
      headers: { 'if-modified-since': lm },
    });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
  });

  it('HTML 页面同样支持 304（内容由前端渲染，外壳没变就不用重下）', async () => {
    const first = await request(server.base, '/terms');
    const lm = first.headers.get('last-modified');
    await first.text();

    const res = await request(server.base, '/terms', { headers: { 'if-modified-since': lm } });
    expect(res.status).toBe(304);
  });

  it('304 响应仍带安全头（不能因为没正文就漏掉）', async () => {
    const first = await request(server.base, '/assets/nav.css');
    const lm = first.headers.get('last-modified');
    await first.text();

    const res = await request(server.base, '/assets/nav.css', { headers: { 'if-modified-since': lm } });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });
});
