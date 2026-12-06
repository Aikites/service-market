// tests/site/storage-cache.test.mjs —— 数据文件解析缓存（src/storage/read-cache.mjs）。
//
// 两层验证：
//   1) 单元层：命中缓存不重复解析、文件变化/forget 后失效、解析失败不缓存、文件不存在不缓存；
//   2) 集成层：接口写入后立刻能读到（writeStore 会 forget），外部直接改文件也能被下一次请求读到。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { forget, forgetAll, readCached } from '../../src/storage/read-cache.mjs';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

const dir = mkdtempSync(join(tmpdir(), 'sm-cache-'));

afterAll(() => {
  forgetAll();
  rmSync(dir, { recursive: true, force: true });
});

describe('解析缓存', () => {
  it('同一文件连续读取只解析一次，返回同一个对象', () => {
    const file = join(dir, 'hit.json');
    writeFileSync(file, '{"a":1}', 'utf8');
    let calls = 0;
    const load = () => {
      calls += 1;
      return JSON.parse(readFileSync(file, 'utf8'));
    };

    const first = readCached(file, load);
    const second = readCached(file, load);

    expect(calls).toBe(1);
    expect(second).toBe(first);
    expect(second.a).toBe(1);
  });

  it('文件被改写（大小变化）自动失效', () => {
    const file = join(dir, 'change.json');
    writeFileSync(file, '{"a":1}', 'utf8');
    let calls = 0;
    const load = () => {
      calls += 1;
      return JSON.parse(readFileSync(file, 'utf8'));
    };

    expect(readCached(file, load).a).toBe(1);
    writeFileSync(file, '{"a":2,"b":3}', 'utf8');
    const reloaded = readCached(file, load);

    expect(calls).toBe(2);
    expect(reloaded.b).toBe(3);
  });

  it('forget 后强制重新解析', () => {
    const file = join(dir, 'forget.json');
    writeFileSync(file, '{"n":1}', 'utf8');
    let calls = 0;
    const load = () => {
      calls += 1;
      return JSON.parse(readFileSync(file, 'utf8'));
    };

    readCached(file, load);
    forget(file);
    readCached(file, load);

    expect(calls).toBe(2);
  });

  it('解析失败不缓存：文件修好后立刻正常', () => {
    const file = join(dir, 'broken.json');
    const load = () => JSON.parse(readFileSync(file, 'utf8'));

    writeFileSync(file, '{"broken":', 'utf8');
    expect(() => readCached(file, load)).toThrow();

    writeFileSync(file, '{"ok":true}', 'utf8');
    expect(readCached(file, load).ok).toBe(true);
  });

  it('文件不存在时不缓存，每次交给 loader 且不抛错', () => {
    const file = join(dir, 'missing.json');
    let calls = 0;
    const load = () => {
      calls += 1;
      return { empty: true };
    };

    readCached(file, load);
    readCached(file, load);

    expect(calls).toBe(2);
  });
});

describe('缓存与接口的一致性', () => {
  it('接口写入后立刻可读；外部改数据文件后，下一次请求读到新内容', async () => {
    const server = await startServer();
    try {
      const user = await registerUser(server.base, { name: '缓存测试用户' });
      const created = await postJson(
        server.base,
        '/api/orders',
        {
          title: '缓存一致性测试订单',
          description: '用于验证写入后缓存是否失效的订单描述。',
          location: '图书馆一层',
          priceCents: 1500,
        },
        user.cookie
      );
      expect(created.status).toBe(201);
      const createdId = (await created.json()).order.id;

      // 写路径必须让缓存失效，否则第二次列表会看不到自己刚发的单。
      for (let round = 0; round < 3; round += 1) {
        const list = await (await getJson(server.base, '/api/orders?limit=50')).json();
        expect(list.orders.some((order) => order.id === createdId)).toBe(true);
      }

      // 绕过接口直接改文件：stat 变了，缓存必须失效。
      writeFileSync(
        server.ordersFile,
        JSON.stringify(
          {
            version: 1,
            orders: [
              {
                id: 'ord_external00001',
                buyerId: user.payload.user.id,
                providerId: null,
                title: '外部写入的订单',
                description: '直接改数据文件后，下一次请求应当读到新内容。',
                location: '测试楼',
                priceCents: 1234,
                status: 'OPEN',
                createdAt: new Date().toISOString(),
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      const external = await (await getJson(server.base, '/api/orders?limit=50')).json();
      expect(external.orders).toHaveLength(1);
      expect(external.orders[0].id).toBe('ord_external00001');
      expect(external.orders[0].title).toBe('外部写入的订单');
    } finally {
      await server.stop();
    }
  });
});
