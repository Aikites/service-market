// tests/site/orders-images.test.mjs —— 订单附图与服务凭证（v22 收尾第 2 项）。
//
// 背景：跑腿/维修类需求"拍一张要修的东西"是刚需，之前只能挤进私信；
// 服务完成后也没有凭证可留，纠纷时双方各说各话。
//
// 覆盖：
//   1. 带图发单 201，详情返回 images；伪造 /uploads/ 地址 400，4 张 400；
//   2. 只有该单接单人可以传凭证：发单方 403、路人 403；
//   3. CLAIMED 可传、重复传同一张 409、超过 4 张 400；
//   4. 完成后不能再传；详情里 proofs 带上传者昵称与时间；
//   5. 取消后不能再传。

import { afterAll, describe, expect, it } from 'vitest';
import { getJson, postJson, registerUser, startServer } from './helpers.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function orderBody(overrides = {}) {
  return {
    title: '帮我修一下宿舍台灯',
    description: '灯不亮了，怀疑是开关接触不良，需要拆开看一下并换件。',
    location: '东区 3 号楼 502',
    category: 'TECH',
    priceCents: 3000,
    ...overrides,
  };
}

async function upload(base, cookie) {
  const response = await postJson(base, '/api/uploads/image', { data: PNG_BASE64 }, cookie);
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.url;
}

describe('订单附图与服务凭证', () => {
  let server;
  let buyer;
  let provider;
  let stranger;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('发单带图、接单人传凭证、状态与权限边界', async () => {
    server = await startServer();
    buyer = await registerUser(server.base, { name: '修灯发单方' });
    provider = await registerUser(server.base, { name: '修灯接单人' });
    stranger = await registerUser(server.base, { name: '无关路人' });

    const image = await upload(server.base, buyer.cookie);

    const fake = await postJson(
      server.base,
      '/api/orders',
      orderBody({ images: ['/uploads/aaaaaaaaaaaaaaaa.png'] }),
      buyer.cookie
    );
    expect(fake.status).toBe(400);

    // 4 张不同的真实图才触发上限（同一张重复会先去重，不算超限）。
    const four = [image];
    for (let index = 0; index < 3; index += 1) four.push(await upload(server.base, buyer.cookie));
    const tooMany = await postJson(server.base, '/api/orders', orderBody({ images: four }), buyer.cookie);
    expect(tooMany.status).toBe(400);

    const created = await postJson(server.base, '/api/orders', orderBody({ images: [image] }), buyer.cookie);
    const createdBody = await created.json();
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    expect(createdBody.order.images).toEqual([image]);
    expect(createdBody.order.proofs).toEqual([]);

    const orderId = createdBody.order.id;

    // 路人 / 发单方都不能传凭证。
    const byStranger = await postJson(server.base, `/api/orders/${orderId}/proofs`, { images: [image] }, stranger.cookie);
    expect(byStranger.status).toBe(403);
    const byBuyer = await postJson(server.base, `/api/orders/${orderId}/proofs`, { images: [image] }, buyer.cookie);
    expect(byBuyer.status).toBe(403);

    // OPEN 状态也不能传（还没接单，没有"服务"可证明）。
    const beforeClaim = await postJson(server.base, `/api/orders/${orderId}/proofs`, { images: [image] }, provider.cookie);
    expect(beforeClaim.status).toBe(403);

    const claim = await postJson(server.base, `/api/orders/${orderId}/claim`, {}, provider.cookie);
    expect(claim.status).toBe(200);

    // 凭证必须是接单人自己上传的图：引用发单方的图现在会被拒（归属校验）。
    const proofImage = await upload(server.base, provider.cookie);
    const proof = await postJson(
      server.base,
      `/api/orders/${orderId}/proofs`,
      { images: [proofImage] },
      provider.cookie
    );
    const proofBody = await proof.json();
    expect(proof.status, JSON.stringify(proofBody)).toBe(200);
    expect(proofBody.order.proofs).toHaveLength(1);
    expect(proofBody.order.proofs[0].url).toBe(proofImage);
    expect(proofBody.order.proofs[0].byName).toBe('修灯接单人');
    expect(proofBody.order.proofs[0].at).toBeTruthy();

    const duplicate = await postJson(
      server.base,
      `/api/orders/${orderId}/proofs`,
      { images: [proofImage] },
      provider.cookie
    );
    expect(duplicate.status).toBe(409);

    // 4 张上限：再造 4 张不同图，一次提交 5 张应 400。
    const more = [];
    for (let index = 0; index < 4; index += 1) more.push(await upload(server.base, provider.cookie));
    const overLimit = await postJson(
      server.base,
      `/api/orders/${orderId}/proofs`,
      { images: more },
      provider.cookie
    );
    expect(overLimit.status).toBe(400);

    // 凭证是门口/室内照片，只给发单方、接单人与管理员看；
    // 匿名与无关用户只能看到张数，拿不到 URL。
    const detail = await (await getJson(server.base, `/api/orders/${orderId}`)).json();
    expect(detail.order.images).toEqual([image]);
    expect(detail.order.proofs).toHaveLength(0);
    expect(detail.order.proofCount).toBe(1);

    const asStranger = await (await getJson(server.base, `/api/orders/${orderId}`, stranger.cookie)).json();
    expect(asStranger.order.proofs).toHaveLength(0);
    expect(asStranger.order.proofCount).toBe(1);

    const asBuyer = await (await getJson(server.base, `/api/orders/${orderId}`, buyer.cookie)).json();
    expect(asBuyer.order.proofs).toHaveLength(1);
    expect(asBuyer.order.proofs[0].url).toBe(proofImage);

    const asProvider = await (await getJson(server.base, `/api/orders/${orderId}`, provider.cookie)).json();
    expect(asProvider.order.proofs[0].by).toBe(provider.payload.user.id);

    // 完成之后不能再补凭证。
    await postJson(server.base, `/api/orders/${orderId}/start`, {}, provider.cookie);
    const complete = await postJson(server.base, `/api/orders/${orderId}/complete`, {}, buyer.cookie);
    expect(complete.status).toBe(200);
    const afterComplete = await postJson(server.base, `/api/orders/${orderId}/proofs`, { images: more }, provider.cookie);
    expect(afterComplete.status).toBe(409);
  }, 60000);

  it('取消后的订单不再接受凭证', async () => {
    const another = await postJson(server.base, '/api/orders', orderBody({ title: '帮取一个快递包裹' }), buyer.cookie);
    const anotherBody = await another.json();
    expect(another.status).toBe(201);
    const id = anotherBody.order.id;

    await postJson(server.base, `/api/orders/${id}/claim`, {}, provider.cookie);
    await postJson(server.base, `/api/orders/${id}/cancel`, {}, buyer.cookie);

    const image = await upload(server.base, provider.cookie);
    const rejected = await postJson(server.base, `/api/orders/${id}/proofs`, { images: [image] }, provider.cookie);
    expect(rejected.status).toBe(409);
  }, 40000);
});
