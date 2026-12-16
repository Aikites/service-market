// tests/site/security-headers.test.mjs —— 安全响应头与 HTTPS 专属头（v38）。
//
// 覆盖：
//   1. 基础头始终存在：nosniff / X-Frame-Options / Referrer-Policy / Permissions-Policy / CSP；
//   2. 纯 HTTP 响应不带 COOP 与 HSTS（浏览器会忽略并在控制台刷警告）；
//   3. 未启用 TRUST_PROXY 时伪造 X-Forwarded-Proto: https 不生效；
//   4. 启用 TRUST_PROXY 且反代声明 https 时，COOP 与 HSTS 出现。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from './helpers.mjs';

function headersOf(base, pathname, extraHeaders = {}) {
  return fetch(`${base}${pathname}`, { headers: { accept: 'application/json', ...extraHeaders } });
}

describe('安全响应头', () => {
  let plain;
  let proxied;

  beforeAll(async () => {
    plain = await startServer();
    proxied = await startServer({ TRUST_PROXY: '1' });
  });

  afterAll(async () => {
    if (plain) await plain.stop();
    if (proxied) await proxied.stop();
  });

  it('HTTP 响应有基础安全头、没有 COOP/HSTS；伪造转发头在未开 TRUST_PROXY 时无效', async () => {
    for (const pathname of ['/', '/api/health']) {
      const response = await headersOf(plain.base, pathname);
      const headers = response.headers;
      expect(headers.get('x-content-type-options')).toBe('nosniff');
      expect(headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(headers.get('referrer-policy')).toBe('same-origin');
      expect(headers.get('permissions-policy')).toContain('camera=()');
      expect(headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(headers.get('cross-origin-opener-policy')).toBeNull();
      expect(headers.get('strict-transport-security')).toBeNull();
    }

    const forged = await headersOf(plain.base, '/', { 'x-forwarded-proto': 'https' });
    expect(forged.headers.get('cross-origin-opener-policy')).toBeNull();
    expect(forged.headers.get('strict-transport-security')).toBeNull();
  });

  it('TRUST_PROXY=1 且反代声明 https 时附加 COOP 与 HSTS（页面与接口都生效）', async () => {
    for (const pathname of ['/', '/api/health']) {
      const response = await headersOf(proxied.base, pathname, { 'x-forwarded-proto': 'https' });
      expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000');
      // 基础头仍然在
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
    // 同一个服务走纯 HTTP 时仍不带这两项
    const http = await headersOf(proxied.base, '/');
    expect(http.headers.get('cross-origin-opener-policy')).toBeNull();
    expect(http.headers.get('strict-transport-security')).toBeNull();
  });
});
