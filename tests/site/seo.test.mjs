// tests/site/seo.test.mjs —— robots.txt / sitemap.xml / og 描述。
// 这三样都不参与业务，但缺了搜索引擎抓不到、分享出去没有标题摘要。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request, startServer } from './helpers.mjs';

let server;

beforeAll(async () => {
  // SITE_ORIGIN 留空 → 走请求头推断，正好覆盖「按 Host 拼绝对地址」这条分支。
  server = await startServer({ SITE_ORIGIN: '' });
});

afterAll(async () => {
  await server.stop();
});

describe('搜索引擎描述文件', () => {
  it('robots.txt 放行页面、封禁后台与接口，并指向 sitemap', async () => {
    const res = await request(server.base, '/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');

    const text = await res.text();
    expect(text).toContain('User-agent: *');
    expect(text).toContain('Allow: /');
    // 要登录才有意义的页面不该被抓
    for (const path of ['/admin.html', '/messages', '/my-orders', '/api/']) {
      expect(text).toContain(`Disallow: ${path}`);
    }
    expect(text).toContain(`Sitemap: ${server.base}/sitemap.xml`);
  });

  it('sitemap.xml 是合法 urlset，loc 为绝对地址且不含受限页面', async () => {
    const res = await request(server.base, '/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/xml');

    const xml = await res.text();
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');

    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
    expect(locs.length).toBeGreaterThanOrEqual(5);
    for (const loc of locs) {
      expect(loc.startsWith(server.base)).toBe(true);
      expect(loc).not.toContain('/admin');
      expect(loc).not.toContain('/api/');
    }
    expect(locs).toContain(`${server.base}/`);
  });

  it('公开页面带 og 标题与描述', async () => {
    for (const path of ['/', '/hall', '/terms', '/privacy']) {
      const html = await (await request(server.base, path)).text();
      expect(html, path).toContain('property="og:title"');
      expect(html, path).toContain('name="description"');
    }
  });

  it('每页至多一条 meta description（重复会让抓取口径不确定）', async () => {
    for (const path of ['/', '/hall', '/terms', '/privacy', '/forum', '/login', '/register']) {
      const html = await (await request(server.base, path)).text();
      const count = (html.match(/name="description"/g) || []).length;
      expect(count, `${path} 有 ${count} 条 description`).toBeLessThanOrEqual(1);
    }
  });
});
