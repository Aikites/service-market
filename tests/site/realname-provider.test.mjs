// tests/site/realname-provider.test.mjs —— 第三方实名核验适配器（v41）。
//
// 用本地假核验网关验证：通过才落 PENDING 且记录渠道/受理号；未通过 422 不落库；
// 网关 5xx 失败关闭 503 不落库；请求带 HMAC 签名且证件号不落盘。
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, registerUser, startServer } from './helpers.mjs';
import { makeIdNumber } from '../../scripts/lib/uniq-id.mjs';

const TOKEN = 'realname-provider-token-1';
let providerServer;
let providerUrl;
let providerMode = 'ok';
let lastRequest = null;

beforeAll(async () => {
  providerServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
    lastRequest = {
      method: req.method,
      authorization: req.headers.authorization,
      signature: req.headers['x-provider-signature'],
      raw,
      body,
    };
    if (providerMode === 'down') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (providerMode === 'reject') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ verified: false, reason: '姓名与证件号不一致' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ verified: true, requestId: 'rn_req_001' }));
  });
  await new Promise((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
  providerUrl = `http://127.0.0.1:${providerServer.address().port}/verify`;
});

afterAll(async () => {
  if (providerServer) await new Promise((resolve) => providerServer.close(resolve));
});

async function withApp(fn) {
  const app = await startServer({
    REALNAME_REQUIRED: '1',
    REALNAME_PROVIDER: 'http',
    REALNAME_PROVIDER_URL: providerUrl,
    REALNAME_PROVIDER_TOKEN: TOKEN,
  });
  try {
    await fn(app);
  } finally {
    await app.stop();
  }
}

function readStoredUser(app, email) {
  const data = JSON.parse(readFileSync(join(app.dir, 'auth.json'), 'utf8'));
  return data.users.find((user) => user.email === email);
}

describe('第三方实名核验适配器', () => {
  it('核验通过才落 PENDING：记录渠道/受理号，不把证件号写盘，请求带 Bearer 与 HMAC 签名', async () => {
    providerMode = 'ok';
    await withApp(async (app) => {
      const user = await registerUser(app.base, { name: '核验通过用户' });
      const idNumber = makeIdNumber({ birth: '19900303', seq: '401' });
      const res = await postJson(app.base, '/api/auth/realname', { name: '核验通过', idNumber }, user.cookie);
      expect(res.status).toBe(200);
      const payload = await res.json();
      expect(payload.realname.status).toBe('PENDING');
      expect(payload.realname.provider).toBe('http');
      expect(payload.realname.providerRequestId).toBe('rn_req_001');
      expect(payload.realname.providerCheckedAt).toBeTruthy();
      expect(payload.realname.idMasked).not.toContain(idNumber);

      expect(lastRequest.method).toBe('POST');
      expect(lastRequest.authorization).toBe(`Bearer ${TOKEN}`);
      const expected = createHmac('sha256', TOKEN).update(lastRequest.raw).digest('hex');
      expect(lastRequest.signature).toBe(expected);
      expect(lastRequest.body).toMatchObject({ name: '核验通过', idNumber });
      expect(lastRequest.body.userId).toBe(readStoredUser(app, user.email).id);

      const authRaw = readFileSync(join(app.dir, 'auth.json'), 'utf8');
      expect(authRaw).not.toContain(idNumber);
      const stored = readStoredUser(app, user.email);
      expect(stored.realname.provider).toBe('http');
      expect(stored.realname.providerRequestId).toBe('rn_req_001');
    });
  });

  it('第三方判定不通过返回 422，且不落实名记录', async () => {
    providerMode = 'reject';
    await withApp(async (app) => {
      const user = await registerUser(app.base, { name: '核验拒绝用户' });
      const res = await postJson(
        app.base,
        '/api/auth/realname',
        { name: '核验拒绝', idNumber: makeIdNumber({ birth: '19910404', seq: '402' }) },
        user.cookie
      );
      expect(res.status).toBe(422);
      expect((await res.json()).error).toContain('第三方实名核验未通过');
      const stored = readStoredUser(app, user.email);
      expect(stored.realname || null).toBeNull();
    });
  });

  it('第三方网关 5xx 失败关闭返回 503，不静默退回人工审核', async () => {
    providerMode = 'down';
    await withApp(async (app) => {
      const user = await registerUser(app.base, { name: '核验故障用户' });
      const res = await postJson(
        app.base,
        '/api/auth/realname',
        { name: '核验故障', idNumber: makeIdNumber({ birth: '19920505', seq: '403' }) },
        user.cookie
      );
      expect(res.status).toBe(503);
      expect((await res.json()).error).toContain('稍后再试');
      const stored = readStoredUser(app, user.email);
      expect(stored.realname || null).toBeNull();
    });
  });
});
