import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, registerUser, startServer } from './helpers.mjs';

let server;

function makeThread(title) {
  return {
    boardSlug: 'chat',
    title,
    content: '这是一段足够长的帖子正文，用来验证举报频控与冷却期。',
  };
}

async function promoteToAdmin(userId) {
  const data = JSON.parse(readFileSync(server.authFile, 'utf8'));
  const user = data.users.find((item) => item.id === userId);
  user.role = 'ADMIN';
  writeFileSync(server.authFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

describe('举报频控与驳回冷却', () => {
  it('同一用户 60 秒内第 6 次举报返回 429，并带 Retry-After', async () => {
    const author = await registerUser(server.base, { name: '频控帖作者' });
    const reporter = await registerUser(server.base, { name: '频控举报人' });

    const created = await postJson(server.base, '/api/forum/threads', makeThread('举报频控测试帖'), author.cookie);
    const threadId = (await created.json()).thread.id;

    const first = await postJson(
      server.base,
      `/api/forum/threads/${threadId}/report`,
      { reason: '这是第一条举报理由' },
      reporter.cookie
    );
    expect(first.status).toBe(201);

    // 重复举报本身是 409，但同样要占用配额——否则脚本可以用重复请求把服务打满。
    for (let index = 0; index < 4; index += 1) {
      const duplicate = await postJson(
        server.base,
        `/api/forum/threads/${threadId}/report`,
        { reason: '重复举报也计数' },
        reporter.cookie
      );
      expect(duplicate.status).toBe(409);
    }

    const sixth = await postJson(
      server.base,
      `/api/forum/threads/${threadId}/report`,
      { reason: '第六次应当被限流' },
      reporter.cookie
    );
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get('retry-after')).toBeTruthy();
  });

  it('举报被驳回后 24 小时内不能对同一目标重报', async () => {
    const admin = await registerUser(server.base, { name: '冷却巡检员' });
    await promoteToAdmin(admin.payload.user.id);
    const author = await registerUser(server.base, { name: '冷却帖作者' });
    const reporter = await registerUser(server.base, { name: '冷却举报人' });

    const created = await postJson(server.base, '/api/forum/threads', makeThread('驳回冷却测试帖'), author.cookie);
    const threadId = (await created.json()).thread.id;

    const report = await postJson(
      server.base,
      `/api/forum/threads/${threadId}/report`,
      { reason: '第一次举报内容' },
      reporter.cookie
    );
    expect(report.status).toBe(201);
    const reportId = (await report.json()).report.id;

    const dismissed = await postJson(
      server.base,
      `/api/admin/reports/${reportId}/handle`,
      { action: 'DISMISS', note: '证据不足' },
      admin.cookie
    );
    expect(dismissed.status).toBe(200);

    // 驳回后立刻重报：不再 201，而是带冷却时间的 429。
    const again = await postJson(
      server.base,
      `/api/forum/threads/${threadId}/report`,
      { reason: '驳回后马上再报一次' },
      reporter.cookie
    );
    expect(again.status).toBe(429);
    expect(again.headers.get('retry-after')).toBeTruthy();
    expect((await again.json()).error).toContain('驳回');
  });

  it('管理员处置能写入备注，并在列表里读回', async () => {
    const admin = await registerUser(server.base, { name: '备注巡检员' });
    await promoteToAdmin(admin.payload.user.id);
    const author = await registerUser(server.base, { name: '备注帖作者' });
    const reporter = await registerUser(server.base, { name: '备注举报人' });

    const created = await postJson(server.base, '/api/forum/threads', makeThread('处置备注测试帖'), author.cookie);
    const threadId = (await created.json()).thread.id;

    const report = await postJson(
      server.base,
      `/api/forum/threads/${threadId}/report`,
      { reason: '需要管理员看的内容' },
      reporter.cookie
    );
    const reportId = (await report.json()).report.id;

    const handled = await postJson(
      server.base,
      `/api/admin/reports/${reportId}/handle`,
      { action: 'RESOLVE', note: '已删除并警告作者' },
      admin.cookie
    );
    expect(handled.status).toBe(200);

    const list = await fetch(`${server.base}/api/admin/reports?status=RESOLVED`, {
      headers: { accept: 'application/json', cookie: admin.cookie },
    }).then((r) => r.json());
    const found = list.reports.find((item) => item.id === reportId);
    expect(found.note).toBe('已删除并警告作者');
  });
});

describe('订单举报', () => {
  it('登录用户可举报订单，后台能看到订单类型与标题快照', async () => {
    const buyer = await registerUser(server.base, { name: '订单举报发单方' });
    const reporter = await registerUser(server.base, { name: '订单举报路人' });
    const admin = await registerUser(server.base, { name: '后台复核丙' });
    await promoteToAdmin(admin.payload.user.id);

    const created = await postJson(
      server.base,
      '/api/orders',
      {
        title: '订单举报测试单',
        description: '一段足够长的描述，用来验证订单举报能否进入后台队列。',
        location: '上海杨浦',
        priceCents: 600,
      },
      buyer.cookie
    );
    const orderId = (await created.json()).order.id;

    const anonymous = await postJson(server.base, `/api/orders/${orderId}/report`, { reason: '匿名举报' }, '');
    expect(anonymous.status).toBe(401);

    const report = await postJson(
      server.base,
      `/api/orders/${orderId}/report`,
      { reason: '接单人要求私下转账' },
      reporter.cookie
    );
    expect(report.status).toBe(201);
    const payload = await report.json();
    expect(payload.report.kind).toBe('ORDER');
    expect(payload.report.context.title).toBe('订单举报测试单');

    const duplicate = await postJson(
      server.base,
      `/api/orders/${orderId}/report`,
      { reason: '再说一次' },
      reporter.cookie
    );
    expect(duplicate.status).toBe(409);

    const missing = await postJson(
      server.base,
      '/api/orders/ord_nosuch12345/report',
      { reason: '不存在的单' },
      reporter.cookie
    );
    expect(missing.status).toBe(404);

    const list = await fetch(`${server.base}/api/admin/reports?status=OPEN`, {
      headers: { accept: 'application/json', cookie: admin.cookie },
    }).then((r) => r.json());
    const found = list.reports.find((item) => item.id === payload.report.id);
    expect(found.kind).toBe('ORDER');
    expect(found.targetName).toBe('订单举报测试单');
  });
});
