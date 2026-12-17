// src/auth/realname-provider.mjs —— 实名核验渠道适配（v41）。
//
// 默认 manual：只做本地格式/校验位/年龄校验 + 人工审核，不把证件号发给任何外部服务。
// 配置 REALNAME_PROVIDER=http 后：提交实名时把姓名与证件号 POST 给第三方核验网关，只有返回
// verified=true 才落 PENDING 进入人工审核；网关超时/5xx/报文异常一律失败关闭（503），不静默退回人工。
//
// 协议（详见 docs/runbook.md §2.7）：
//   POST $REALNAME_PROVIDER_URL
//   Authorization: Bearer $REALNAME_PROVIDER_TOKEN（可选）
//   X-Provider-Signature: hex(HMAC-SHA256($REALNAME_PROVIDER_TOKEN, rawBody))（配了 token 才带）
//   请求 { name, idNumber, userId }
//   响应 2xx { verified: true|false, requestId?: string, reason?: string }
//
// 证件号只在内存中转发，不写日志、不落库；落库的只有渠道名、受理号与核验时间。

import { createHmac } from 'node:crypto';
import { HttpError } from './http.mjs';

export const REALNAME_PROVIDERS = ['manual', 'http'];

export function realnameProviderConfig(env = process.env) {
  const mode = typeof env.REALNAME_PROVIDER === 'string' && env.REALNAME_PROVIDER.trim()
    ? env.REALNAME_PROVIDER.trim().toLowerCase()
    : 'manual';
  if (!REALNAME_PROVIDERS.includes(mode)) {
    throw new HttpError(503, `实名核验渠道配置不支持：${mode}（可选 manual / http）`);
  }
  if (mode === 'manual') return { mode };
  const url = typeof env.REALNAME_PROVIDER_URL === 'string' ? env.REALNAME_PROVIDER_URL.trim() : '';
  if (!url) throw new HttpError(503, '实名核验渠道未配置 REALNAME_PROVIDER_URL');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(503, 'REALNAME_PROVIDER_URL 不是合法 URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HttpError(503, 'REALNAME_PROVIDER_URL 只支持 http(s)');
  }
  if (env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
    throw new HttpError(503, '生产环境的实名核验渠道必须使用 HTTPS');
  }
  const timeout = Number(env.REALNAME_PROVIDER_TIMEOUT_MS);
  return {
    mode,
    url: parsed.toString(),
    token: typeof env.REALNAME_PROVIDER_TOKEN === 'string' ? env.REALNAME_PROVIDER_TOKEN.trim() : '',
    timeoutMs: Number.isFinite(timeout) && timeout >= 500 && timeout <= 30000 ? timeout : 8000,
  };
}

export function realnameProviderMode(env = process.env) {
  return realnameProviderConfig(env).mode;
}

export async function verifyRealnameWithProvider({ name, idNumber, userId } = {}, env = process.env) {
  const config = realnameProviderConfig(env);
  if (config.mode === 'manual') {
    return { provider: 'manual', requestId: null, checkedAt: null };
  }

  const rawBody = JSON.stringify({ name, idNumber, userId });
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  if (config.token) {
    headers.authorization = `Bearer ${config.token}`;
    headers['x-provider-signature'] = createHmac('sha256', config.token).update(rawBody).digest('hex');
  }

  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    console.error('[realname-provider] 第三方核验请求失败:', error && error.name ? error.name : 'Error');
    throw new HttpError(503, '第三方实名核验服务暂时不可用，请稍后再试');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || !payload || typeof payload !== 'object' || typeof payload.verified !== 'boolean') {
    console.error('[realname-provider] 第三方核验返回异常:', `HTTP ${response.status}`);
    throw new HttpError(503, '第三方实名核验服务返回异常，请稍后再试');
  }
  if (payload.verified !== true) {
    const reason = typeof payload.reason === 'string' ? payload.reason.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) : '';
    throw new HttpError(422, reason ? `第三方实名核验未通过：${reason}` : '第三方实名核验未通过，请核对姓名与证件号');
  }
  return {
    provider: 'http',
    requestId: typeof payload.requestId === 'string' && payload.requestId.trim() ? payload.requestId.trim().slice(0, 80) : null,
    checkedAt: new Date().toISOString(),
  };
}
