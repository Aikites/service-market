// tests/net/client-ip.test.mjs —— V18-6 代理 IP 解析（第二批 B2-1）。
//
// 纯函数测试：不启服务，直接构造 req 形状。
// 关键口径：默认不信任转发头；只有 socket 落在可信代理列表内才读。

import { describe, expect, it } from 'vitest';
import { clientIp, normalizeIp, trustedProxies } from '../../src/net/client-ip.mjs';

function reqOf(socketAddress, headers = {}) {
  return { socket: { remoteAddress: socketAddress }, headers };
}

describe('normalizeIp', () => {
  it('处理端口、IPv4-mapped 与非法值', () => {
    expect(normalizeIp('127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeIp('203.0.113.7:54321')).toBe('203.0.113.7');
    expect(normalizeIp('[2001:db8::1]:443')).toBe('2001:db8::1');
    expect(normalizeIp('not-an-ip')).toBe('');
    expect(normalizeIp('')).toBe('');
  });
});

describe('trustedProxies', () => {
  it('默认关闭，支持 1/loopback 与精确 IP 列表', () => {
    expect(trustedProxies({})).toBeNull();
    expect(trustedProxies({ TRUST_PROXY: '0' })).toBeNull();
    expect(Array.from(trustedProxies({ TRUST_PROXY: '1' }))).toEqual(['127.0.0.1', '::1']);
    expect(Array.from(trustedProxies({ TRUST_PROXY: '10.0.0.2, 10.0.0.3' }))).toEqual([
      '10.0.0.2',
      '10.0.0.3',
    ]);
  });
});

describe('clientIp', () => {
  it('未开启 TRUST_PROXY 时忽略伪造的转发头', () => {
    const req = reqOf('198.51.100.9', {
      'x-forwarded-for': '1.2.3.4',
      'cf-connecting-ip': '1.2.3.4',
    });
    expect(clientIp(req, {})).toBe('198.51.100.9');
  });

  it('可信代理下优先 cf-connecting-ip，其次 XFF 最右非代理项', () => {
    const env = { TRUST_PROXY: '1' };
    expect(clientIp(reqOf('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }), env)).toBe(
      '203.0.113.7'
    );
    expect(
      clientIp(reqOf('127.0.0.1', { 'x-forwarded-for': '203.0.113.7, 127.0.0.1' }), env)
    ).toBe('203.0.113.7');
    expect(clientIp(reqOf('::1', { 'x-real-ip': '203.0.113.8' }), env)).toBe('203.0.113.8');
  });

  it('socket 不在可信列表时仍忽略转发头', () => {
    const req = reqOf('8.8.8.8', { 'x-forwarded-for': '1.2.3.4' });
    expect(clientIp(req, { TRUST_PROXY: '127.0.0.1' })).toBe('8.8.8.8');
  });

  it('非法转发值回退 socket 地址', () => {
    const req = reqOf('127.0.0.1', { 'x-forwarded-for': 'unknown, 127.0.0.1' });
    expect(clientIp(req, { TRUST_PROXY: '1' })).toBe('127.0.0.1');
  });
});
