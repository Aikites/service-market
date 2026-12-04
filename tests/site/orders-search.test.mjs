// tests/site/orders-search.test.mjs —— 订单分类与搜索（v11）。
// 覆盖：分类字典、分类筛选、关键词搜索、排序、分页、非法参数、缺省分类推断。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

let server;
let buyerCookie;

async function get(path) {
  const response = await getJson(server.base, path);
  return { status: response.status, body: await response.json() };
}

async function createOrder(body, cookie) {
  const response = await postJson(server.base, '/api/orders', body, cookie);
  return { status: response.status, body: await response.json() };
}

const q = (text) => encodeURIComponent(text);

beforeAll(async () => {
  server = await startServer();
  const buyer = await registerUser(server.base, { name: '分类发单方' });
  buyerCookie = buyer.cookie;

  // 刻意打乱价格顺序，验证排序不是靠插入顺序碰巧对上的。
  await createOrder(
    {
      title: '帮我打印三份简历',
      description: 'A4 双面打印，明天上午要用。',
      location: '图书馆一楼',
      priceCents: 900,
      category: 'PRINT',
    },
    buyerCookie
  );
  await createOrder(
    {
      title: '代取两个快递到宿舍',
      description: '菜鸟驿站取件，送到六号楼。',
      location: '六号宿舍楼',
      priceCents: 500,
      category: 'ERRAND',
    },
    buyerCookie
  );
  await createOrder(
    {
      title: '高数第三章答疑',
      description: '极限与连续部分不太懂，想找人讲一小时。',
      location: '教学楼 A203',
      priceCents: 3000,
      category: 'STUDY',
    },
    buyerCookie
  );
});

afterAll(async () => {
  await server.stop();
});

describe('T-005 订单分类与搜索', () => {
  it('分类字典返回全部 8 个分类', async () => {
    const { status, body } = await get('/api/orders/categories');
    expect(status).toBe(200);
    expect(body.categories).toHaveLength(8);
    expect(body.categories.map((item) => item.id)).toContain('ERRAND');
    expect(body.categories[0]).toHaveProperty('label');
  });

  it('不传分类时按标题关键词推断', async () => {
    const created = await createOrder(
      {
        title: '帮忙寄一个快递',
        description: '到南门驿站寄件，东西不重。',
        location: '南门',
        priceCents: 400,
      },
      buyerCookie
    );
    expect(created.status).toBe(201);
    expect(created.body.order.category).toBe('ERRAND');
    expect(created.body.order.categoryLabel).toBe('跑腿代办');
  });

  it('非法分类返回 400', async () => {
    const created = await createOrder(
      {
        title: '分类写错的单',
        description: '这一段描述足够长，能通过校验。',
        location: '测试楼',
        priceCents: 100,
        category: 'NOT_A_CATEGORY',
      },
      buyerCookie
    );
    expect(created.status).toBe(400);
  });

  it('按分类筛选只返回该分类的订单', async () => {
    const { body } = await get('/api/orders?status=OPEN&category=PRINT');
    expect(body.orders.length).toBeGreaterThan(0);
    expect(body.orders.every((order) => order.category === 'PRINT')).toBe(true);
    expect(body.total).toBe(body.orders.length);
  });

  it('关键词能命中标题、描述与分类名', async () => {
    const title = await get('/api/orders?status=OPEN&q=' + q('简历'));
    expect(title.body.orders.some((order) => order.title.includes('简历'))).toBe(true);

    const desc = await get('/api/orders?status=OPEN&q=' + q('菜鸟'));
    expect(desc.body.orders).toHaveLength(1);

    // 搜「学习辅导」这类分类名，应该命中该分类下的单，而不是空结果。
    const label = await get('/api/orders?status=OPEN&q=' + q('学习辅导'));
    expect(label.body.orders.length).toBeGreaterThan(0);
    expect(label.body.orders.every((order) => order.category === 'STUDY')).toBe(true);
  });

  it('搜索无结果时 total 为 0 且各分类计数归零', async () => {
    const { body } = await get('/api/orders?status=OPEN&q=' + q('绝对不存在的关键词xyz'));
    expect(body.total).toBe(0);
    expect(body.orders).toHaveLength(0);
    expect(body.facets.every((item) => item.count === 0)).toBe(true);
  });

  it('排序支持价格升降与最新发布', async () => {
    const asc = await get('/api/orders?status=OPEN&sort=price_asc&limit=50');
    const prices = asc.body.orders.map((order) => order.priceCents);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));

    const desc = await get('/api/orders?status=OPEN&sort=price_desc&limit=50');
    const descPrices = desc.body.orders.map((order) => order.priceCents);
    expect(descPrices).toEqual([...descPrices].sort((a, b) => b - a));

    const latest = await get('/api/orders?status=OPEN&sort=latest&limit=50');
    const times = latest.body.orders.map((order) => Date.parse(order.createdAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('分页返回 total / hasMore，且两页不重复', async () => {
    const first = await get('/api/orders?status=OPEN&limit=2&offset=0');
    expect(first.body.orders).toHaveLength(2);
    expect(first.body.total).toBeGreaterThan(2);
    expect(first.body.hasMore).toBe(true);

    const second = await get('/api/orders?status=OPEN&limit=2&offset=2');
    const firstIds = first.body.orders.map((order) => order.id);
    expect(second.body.orders.every((order) => !firstIds.includes(order.id))).toBe(true);
  });

  it('非法排序返回 400，limit 超上限被夹紧', async () => {
    const bad = await get('/api/orders?status=OPEN&sort=random');
    expect(bad.status).toBe(400);

    const capped = await get('/api/orders?status=OPEN&limit=9999');
    expect(capped.body.limit).toBe(50);
  });

  it('category=ALL 等价于不筛分类', async () => {
    const all = await get('/api/orders?status=OPEN&category=ALL');
    const plain = await get('/api/orders?status=OPEN');
    expect(all.body.total).toBe(plain.body.total);
  });
});
