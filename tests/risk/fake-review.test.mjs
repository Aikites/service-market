// tests/risk/fake-review.test.mjs —— §2.2 刷量判定与后台处置（不经过 HTTP）。
//
// 用临时数据文件直接调 service：
//   - 履约时长低于品类均值 20% 的订单会被打 SUSPECT_FAST 标记；
//   - 后台 CONFIRM 后该单评价作废，不再计入信用分。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let dir;
let riskService;
let reviewStore;
let reviewService;

const DAY = 24 * 60 * 60 * 1000;

function iso(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function completedOrder({ id, category, durationMs, providerId = 'usr_provider' }) {
  const start = Date.now() - durationMs - 60_000;
  return {
    id,
    buyerId: 'usr_buyer',
    providerId,
    category,
    title: id,
    description: '用来测刷量判定的订单',
    location: '上海',
    priceCents: 100,
    status: 'COMPLETED',
    createdAt: iso(-DAY),
    claimedAt: new Date(start).toISOString(),
    startedAt: new Date(start).toISOString(),
    completedAt: new Date(start + durationMs).toISOString(),
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sm-risk-'));
  process.env.RISK_DATA_FILE = join(dir, 'risk.json');
  process.env.REVIEWS_DATA_FILE = join(dir, 'reviews.json');
  process.env.ORDERS_DATA_FILE = join(dir, 'orders.json');
  process.env.RISK_FAKE_MIN_SAMPLE = '20';

  riskService = await import('../../src/risk/service.mjs');
  reviewStore = await import('../../src/reviews/store.mjs');
  reviewService = await import('../../src/reviews/service.mjs');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('§2.2 疑似刷量订单', () => {
  it('履约时长只有品类均值 1% 时打标记；后台确认后评价作废、信用归零', async () => {
    const orders = [];
    for (let index = 1; index <= 20; index += 1) {
      orders.push(completedOrder({ id: `ord_normal${index}`, category: 'ERRAND', durationMs: 30 * 60 * 1000 }));
    }
    const fast = completedOrder({ id: 'ord_fast001', category: 'ERRAND', durationMs: 10 * 1000 });
    orders.push(fast);

    const flag = await riskService.flagSuspectOrder({ order: fast, orders });
    expect(flag).toBeTruthy();
    expect(flag.kind).toBe('SUSPECT_FAST');
    expect(flag.status).toBe('PENDING');
    expect(flag.detail.samples).toBe(20);

    // 样本不足时（换一个只有 2 单的品类）不判定
    const sparse = [
      completedOrder({ id: 'ord_sparse1', category: 'PRINT', durationMs: 30 * 60 * 1000 }),
      completedOrder({ id: 'ord_sparse2', category: 'PRINT', durationMs: 10 * 1000 }),
    ];
    const noFlag = await riskService.flagSuspectOrder({ order: sparse[1], orders: sparse });
    expect(noFlag).toBeNull();

    // 写入一条评价，确认一开始计分
    await reviewStore.mutateStore((store) => {
      store.reviews.push({
        id: 'rev_test01',
        orderId: 'ord_fast001',
        fromId: 'usr_buyer',
        toId: 'usr_provider',
        role: 'buyer',
        rating: 5,
        comment: '太快了',
        createdAt: iso(),
        counted: true,
        groupAt: iso(),
        groupOrderId: 'ord_fast001',
        voidedAt: null,
        voidedBy: null,
        voidedReason: null,
      });
    });
    expect(reviewService.reputationOf('usr_provider').count).toBe(1);

    // 后台确认刷单 → 评价作废
    const resolved = await riskService.resolveFlag({ flagId: flag.id, adminId: 'usr_admin', action: 'CONFIRM' });
    expect(resolved.status).toBe('CONFIRMED');

    const voided = await reviewService.voidOrderReviews({ orderId: 'ord_fast001', adminId: 'usr_admin' });
    expect(voided.voided).toBe(1);

    const reputation = reviewService.reputationOf('usr_provider');
    expect(reputation.count).toBe(0);
    expect(reputation.average).toBeNull();
  });
});
