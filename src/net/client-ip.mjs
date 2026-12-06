// src/net/client-ip.mjs —— 统一解析客户端 IP（V18-6 修正）。
//
// 背景：原来的 clientIp 写成 `socket.remoteAddress || x-forwarded-for`，
// remoteAddress 恒有值，转发头永远读不到；一旦套上 cloudflared / Nginx，
// 全站都会被记成 127.0.0.1，注册/登录的 IP 闸变成全站共用，§2.3 团伙识别也会全员同 IP。
//
// 规则（默认安全，需显式开启）：
//   1. TRUST_PROXY 为空 → 完全忽略转发头，只用 socket 地址；
//   2. TRUST_PROXY=1/true/on/loopback → 可信代理为 127.0.0.1 与 ::1；
//      也可以写逗号分隔的精确 IP；
//   3. socket 不在可信列表 → 忽略转发头（防止客户端伪造 XFF 绕过限流）；
//   4. 可信时依次取 cf-connecting-ip → x-real-ip → x-forwarded-for 从右往左第一个非代理地址；
//   5. 取到的值必须通过 net.isIP 校验，否则回退 socket 地址。

import { isIP } from 'node:net';

const TRUTHY = new Set(['1', 'true', 'on', 'yes', 'loopback']);
const LOOPBACK = ['127.0.0.1', '::1'];

// 去掉端口、IPv4-mapped 前缀与首尾空白；非法地址返回空串。
export function normalizeIp(value) {
  if (typeof value !== 'string') return '';
  let ip = value.trim();
  if (!ip) return '';

  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) {
    ip = bracketed[1];
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }

  // ::ffff:127.0.0.1 与 ::FFFF:127.0.0.1 都要归一成 IPv4。
  if (/^::ffff:/i.test(ip) && isIP(ip.slice(7)) === 4) ip = ip.slice(7);

  return isIP(ip) ? ip : '';
}

// 返回可信代理集合；未开启返回 null。
export function trustedProxies(env = process.env) {
  const raw = String(env.TRUST_PROXY == null ? '' : env.TRUST_PROXY)
    .trim()
    .toLowerCase();
  if (!raw || raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return null;
  if (TRUTHY.has(raw)) return new Set(LOOPBACK);

  const set = new Set();
  for (const part of raw.split(',')) {
    const ip = normalizeIp(part);
    if (ip) set.add(ip);
  }
  return set.size > 0 ? set : null;
}

function headerValue(headers, name) {
  const value = headers ? headers[name] : undefined;
  if (Array.isArray(value)) return value[0];
  return typeof value === 'string' ? value : '';
}

export function clientIp(req, env = process.env) {
  const headers = (req && req.headers) || {};
  const socketIp = normalizeIp(String((req && req.socket && req.socket.remoteAddress) || ''));
  const socket = socketIp || 'unknown';

  const trusted = trustedProxies(env);
  if (!trusted || !socketIp || !trusted.has(socketIp)) return socket;

  // cloudflared 会带 CF-Connecting-IP，优先于 XFF，且无法被客户端伪造（隧道层覆盖）。
  const cf = normalizeIp(headerValue(headers, 'cf-connecting-ip'));
  if (cf) return cf;

  const real = normalizeIp(headerValue(headers, 'x-real-ip'));
  if (real) return real;

  const chain = headerValue(headers, 'x-forwarded-for');
  if (chain) {
    const parts = chain.split(',');
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const ip = normalizeIp(parts[index]);
      if (ip && !trusted.has(ip)) return ip;
    }
  }

  return socket;
}
