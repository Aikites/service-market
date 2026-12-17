#!/usr/bin/env node
// 发单平台服务：论坛 + 发单/抢单 + 账号。不调用大模型、不联网、不写 chain/**。
// 仍保留 /api/bids、/api/bid-result、/api/budget 三个旧的只读接口，页面已不再使用，仅管理员可读。

import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { ensureAdminUser } from './src/auth/admin.mjs';
import { getSession } from './src/auth/middleware.mjs';
import { handleAuthRoute } from './src/auth/routes.mjs';
import { handleAdminRoute } from './src/admin/routes.mjs';
import { handleForumRoute } from './src/forum/routes.mjs';
import { handleOrderRoute } from './src/orders/routes.mjs';
import { handleReviewRoute } from './src/reviews/routes.mjs';
import { handleMessageRoute } from './src/messages/routes.mjs';
import { handleRiskRoute } from './src/risk/routes.mjs';
import { handleSocialRoute } from './src/social/routes.mjs';
import { handleUploadRoute, serveUpload } from './src/uploads/routes.mjs';
import { collectUploadsGarbage, DEFAULT_INTERVAL_MS as UPLOADS_GC_INTERVAL_MS } from './src/uploads/gc.mjs';
import { handleNotifyRoute } from './src/notify/routes.mjs';
import { handleShareRoute } from './src/share/routes.mjs';
import { handleProfileRoute } from './src/profile/routes.mjs';
import { handleFavoriteRoute } from './src/favorites/routes.mjs';
import { handlePaymentRoute } from './src/payments/routes.mjs';
import { refundIntervalMs, refundWorkerEnabled, startRefundWorker } from './src/payments/refund-worker.mjs';
import { checkDataHealth } from './src/health.mjs';
import { trustedProxies } from './src/net/client-ip.mjs';
import { isDataError } from './src/storage/data-error.mjs';
import {
  buildBudgetContext,
  buildPricingIndex,
  parseTaskCard,
  rankBids,
} from './src/bid/index.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOST = process.env.HOST || '127.0.0.1';
const parsedPort = Number(process.env.PORT);
const PORT =
  Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 3000;
const TASK_ID = 'T-001';

function absolute(relativePath) {
  return join(ROOT, relativePath);
}

function readText(relativePath) {
  return readFileSync(absolute(relativePath), 'utf8');
}

function readJson(relativePath) {
  return JSON.parse(readText(relativePath));
}

function loadContext() {
  const policy = readJson('chain/policy.json');
  const pricing = buildPricingIndex(readJson('chain/pricing.json'));
  const card = parseTaskCard(readText(`tasks/${TASK_ID}.md`), `tasks/${TASK_ID}.md`);

  const stateFile = 'chain/state.json';
  const statePath = absolute(stateFile);
  const stateExists = existsSync(statePath);
  const rawState = stateExists ? readFileSync(statePath, 'utf8') : null;
  const budget = buildBudgetContext(policy, { rawState, stateFile, stateExists });

  return { policy, pricing, card, budget };
}

function listBids(context) {
  const relativeDir = context.card.bidding.bid_dir;
  const dir = absolute(relativeDir);
  if (!existsSync(dir)) {
    return { bids: [], parse_errors: [], bid_dir: relativeDir, exists: false };
  }

  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort();
  const bids = [];
  const parseErrors = [];

  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('顶层必须是对象');
      }
      bids.push(parsed);
    } catch (error) {
      parseErrors.push({ file: `${relativeDir}/${file}`, reason: error.message, gate: 'G0' });
    }
  }

  return { bids, parse_errors: parseErrors, bid_dir: relativeDir, exists: true };
}

function sanitizeBid(bid) {
  return {
    bid_id: bid.bid_id ?? null,
    agent_id: bid.agent_id ?? null,
    provider: bid.provider ?? null,
    model: bid.model ?? null,
    quote_cny: bid.quote_cny ?? null,
    delivery_days: bid.delivery_days ?? null,
    touched_paths: Array.isArray(bid.touched_paths) ? bid.touched_paths : [],
    plan: bid.plan ?? {},
    submitted_at: bid.submitted_at ?? null,
  };
}

function budgetPayload(context) {
  const { policy, pricing, card, budget } = context;
  return {
    task_max_cny: card.front.budget.max_cost_cny,
    daily_max_cny: budget.dailyMax,
    daily_spent_cny: budget.spent,
    daily_remaining_cny: budget.remaining,
    single_call_max_cny: policy.budget.circuit_breaker.single_call_max_cny,
    max_delivery_days: card.bidding.max_delivery_days,
    min_bids: card.bidding.min_bids,
    weights: card.bidding.weights,
    provider: policy.models.provider,
    models: [...pricing.byModel.keys()],
    pricing_version: pricing.current.pricing_version,
    pricing_verified: pricing.verified,
    budget_source: budget.source,
    state_file: budget.state_file,
  };
}

function computedResult(context, loaded) {
  const outcome = rankBids(
    context.policy,
    context.pricing,
    context.card,
    context.budget,
    loaded.bids
  );

  return {
    schema_version: 1,
    kind: 'bid-review',
    self_test: false,
    task_id: context.card.front.task_id,
    task_status: context.card.front.status,
    generated_at: null,
    source: 'computed',
    bidding_hash: null,
    sources: {
      policy: 'chain/policy.json',
      pricing: 'chain/pricing.json',
      pricing_version: context.pricing.current.pricing_version,
      pricing_verified: context.pricing.verified,
      bid_dir: loaded.bid_dir,
    },
    limits: budgetPayload(context),
    counts: {
      bids: outcome.bid_count,
      qualified: outcome.qualified_count,
      disqualified: outcome.disqualified.length,
      unparsable: loaded.parse_errors.length,
      min_bids: Number(context.card.bidding.min_bids),
    },
    insufficient_bids: outcome.insufficient_bids,
    disqualified: [
      ...loaded.parse_errors.map((parseError) => ({
        bid_id: null,
        agent_id: null,
        file: parseError.file,
        fails: [{ gate: parseError.gate, reason: parseError.reason }],
      })),
      ...outcome.disqualified,
    ],
    ranking: outcome.ranking.map((entry) => ({
      rank: entry.rank,
      bid_id: entry.bid_id,
      agent_id: entry.agent_id,
      provider: entry.provider,
      model: entry.model,
      quote_cny: entry.quote_cny,
      est_cost_cny: entry.est_cost_cny,
      delivery_days: entry.delivery_days,
      scores: entry.scores,
      total: entry.total,
      quality_detail: entry.quality_detail,
    })),
    winner: outcome.winner
      ? {
          bid_id: outcome.winner.bid_id,
          agent_id: outcome.winner.agent_id,
          quote_cny: outcome.winner.quote_cny,
          delivery_days: outcome.winner.delivery_days,
          total: outcome.winner.total,
          reason: `总分 ${outcome.winner.total} 排名第 1`,
        }
      : null,
    notes: ['评分由 src/bid 实时计算，未调用任何大模型'],
  };
}

function loadResult(context) {
  const resultFile = context.card.bidding.result_file;
  if (existsSync(absolute(resultFile))) {
    return { ...readJson(resultFile), source: 'report', result_file: resultFile };
  }
  return computedResult(context, listBids(context));
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// 是否 HTTPS 请求：直连 TLS（socket.encrypted），或启用 TRUST_PROXY 且反代声明了 X-Forwarded-Proto: https。
// 只有在 HTTPS 下浏览器才认 COOP / HSTS；纯 HTTP 下发 COOP 会被忽略并在控制台每页刷警告，
// 所以这两项放在 securityHeadersFor() 里按请求协议附加，基础头始终下发。
function isHttpsRequest(req) {
  if (!req) return false;
  if (req.socket && req.socket.encrypted) return true;
  if (!String(process.env.TRUST_PROXY || '').trim()) return false;
  const proto = String((req.headers && req.headers['x-forwarded-proto']) || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

// 全站安全响应头。页面都是内联样式/脚本，style-src 与 script-src 只能放 unsafe-inline，
// 但仍可拦住外链脚本、form 外提交和 iframe 嵌套。
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'same-origin',
  // Permissions-Policy 没有协议限制，本页也确实用不到这些能力，先关掉。
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'content-security-policy': [
    "default-src 'self'",
    // blob: 是前端压缩图片用的（URL.createObjectURL），漏掉它会让所有上传在
    // “读取本地图片”这一步就被 CSP 拦下，表现为点了上传没有任何反应。
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; '),
};

// HTTPS 专属头：COOP 隔离跨窗口引用，HSTS 让浏览器记住一年内只走 HTTPS（v38）。
// 域名 + HTTPS 上线后无需再改代码，这两项会自动出现。
function securityHeadersFor(req) {
  if (!isHttpsRequest(req)) return SECURITY_HEADERS;
  return {
    ...SECURITY_HEADERS,
    'cross-origin-opener-policy': 'same-origin',
    'strict-transport-security': 'max-age=31536000',
  };
}

// 静态文件按 mtime 缓存：HTML 只读一次盘、只压一次，避免每个请求都 gzip。
const fileCache = new Map();

function loadCachedFile(file) {
  const stats = statSync(file);
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === stats.mtimeMs) return hit;

  const raw = readFileSync(file);
  const entry = {
    mtimeMs: stats.mtimeMs,
    raw,
    gzip: raw.length > 1400 ? gzipSync(raw, { level: 6 }) : null,
  };
  fileCache.set(file, entry);
  return entry;
}

function wantsGzip(res) {
  return res.gzipOk === true;
}

function sendJson(res, status, payload, method = 'GET') {
  const body = JSON.stringify(payload, null, 2);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...securityHeadersFor(res.req),
  };

  if (method === 'HEAD') {
    res.writeHead(status, headers);
    return res.end();
  }

  if (wantsGzip(res) && body.length > 1400) {
    const compressed = gzipSync(Buffer.from(body, 'utf8'), { level: 6 });
    res.writeHead(status, {
      ...headers,
      'content-encoding': 'gzip',
      vary: 'accept-encoding',
      'content-length': compressed.length,
    });
    return res.end(compressed);
  }

  res.writeHead(status, headers);
  res.end(body);
}

// 旧竞标接口（T-001 legacy）依赖 tasks/T-001.md 与 chain/*.json，这些数据不随站点部署。
// 缺数据时给固定 503，避免把内部路径、文件名或解析细节回给客户端。
function sendLegacyJson(res, method, build) {
  let payload;
  try {
    payload = build();
  } catch (error) {
    console.error('[legacy] 旧竞标接口数据不可用:', error && error.message ? error.message : error);
    return sendJson(res, 503, { ok: false, error: '旧竞标数据未就绪，该功能未随本站点部署' }, method);
  }
  return sendJson(res, 200, payload, method);
}

function sendFile(res, relativePath, method) {
  const file = absolute(relativePath);
  if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0) {
    return sendJson(res, 404, { ok: false, error: '页面不存在' }, method);
  }

  const cached = loadCachedFile(file);
  // 秒级截断：HTTP 日期只到秒，用毫秒比对会让「同一秒内改过的文件」永远 304。
  const lastModified = new Date(Math.floor(cached.mtimeMs / 1000) * 1000);
  const headers = {
    'content-type': CONTENT_TYPES[extname(file)] || 'application/octet-stream',
    // 弱校验：改版后浏览器立刻拿到新文件，没改就走 304 复用。
    'cache-control': 'no-cache',
    'last-modified': lastModified.toUTCString(),
    ...securityHeadersFor(res.req),
  };

  // 协商缓存：带 If-Modified-Since 且文件没动过，回 304 空体，省掉整份传输。
  const ifModifiedSince = res.req && res.req.headers && res.req.headers['if-modified-since'];
  if (ifModifiedSince) {
    const since = Date.parse(ifModifiedSince);
    if (Number.isFinite(since) && lastModified.getTime() <= since) {
      res.writeHead(304, {
        'cache-control': 'no-cache',
        'last-modified': headers['last-modified'],
        ...securityHeadersFor(res.req),
      });
      return res.end();
    }
  }

  if (method === 'HEAD') {
    // HEAD 要跟 GET 报同一个长度：浏览器/代理靠它估进度、决定是否缓存。
    // 之前不写 content-length，Node 就用 chunked，进度条和部分代理缓存都会失真。
    const useGzip = Boolean(cached.gzip && wantsGzip(res));
    res.writeHead(200, {
      ...headers,
      ...(useGzip ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
      'content-length': useGzip ? cached.gzip.length : cached.raw.length,
    });
    return res.end();
  }

  if (cached.gzip && wantsGzip(res)) {
    res.writeHead(200, {
      ...headers,
      'content-encoding': 'gzip',
      vary: 'accept-encoding',
      'content-length': cached.gzip.length,
    });
    return res.end(cached.gzip);
  }

  res.writeHead(200, {
    ...headers,
    'content-length': cached.raw.length,
  });
  res.end(cached.raw);
}

// 站点对外基址：优先 SITE_ORIGIN（部署时固定），否则按请求头推断，口径与邮件链接一致。
// robots.txt / sitemap.xml 需要绝对 URL，而 Host 头是客户端可控的，拼进去之前必须过滤字符。
function siteOriginOf(req) {
  const configured = String(process.env.SITE_ORIGIN || '').trim();
  if (configured) return configured.replace(/\/+$/, '').replace(/[^A-Za-z0-9.:/\-[\]]/g, '');
  const forwarded = String((req.headers && req.headers['x-forwarded-proto']) || '')
    .split(',')[0]
    .trim();
  const proto = forwarded === 'https' ? 'https' : 'http';
  const host = String((req.headers && req.headers.host) || '127.0.0.1:3000').replace(/[^A-Za-z0-9.:\-[\]]/g, '');
  return `${proto}://${host}`;
}

// 认证相关的 HTML 响应（302 / 403），与 JSON 接口分开，避免把 HTML 当 JSON 返回。
function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...securityHeadersFor(res.req),
    ...extraHeaders,
  });
  res.end(html);
}

// 浏览器直接敲错地址时返回可读的 404 页，而不是一段 JSON。
const NOT_FOUND_PAGE = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <title>404 · 页面不存在</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: radial-gradient(900px 520px at 12% -10%, rgba(56, 189, 248, 0.16), transparent 60%), #080d1a; color: #e8eefb; font: 15px/1.7 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
      .card { max-width: 440px; padding: 30px 28px; border: 1px solid #22304d; border-radius: 16px; background: #111a2e; text-align: center; }
      h1 { margin: 0 0 10px; font-size: 22px; }
      p { margin: 0 0 18px; color: #93a4c3; }
      .links { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
      a { padding: 8px 14px; border: 1px solid #22304d; border-radius: 999px; color: #38bdf8; text-decoration: none; font-size: 13px; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>404 · 页面不存在</h1>
      <p>这个地址没有对应内容，可能是链接写错了，或者帖子已被删除。</p>
      <div class="links">
        <a href="/">返回论坛</a>
        <a href="/hall">发单广场</a>
      </div>
    </div>
  </body>
</html>`;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0b1324"/><path d="M18 44V22h6l8 12 8-12h6v22h-6V32l-8 11-8-11v12z" fill="#38bdf8"/></svg>`;

const FORBIDDEN_PAGE = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <title>403 · 需要管理员权限</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #080d1a; color: #e8eefb; font: 15px/1.7 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
      .card { max-width: 420px; padding: 28px 26px; border: 1px solid #22304d; border-radius: 16px; background: #111a2e; text-align: center; }
      h1 { margin: 0 0 10px; font-size: 22px; }
      p { margin: 0 0 18px; color: #93a4c3; }
      a { color: #38bdf8; text-decoration: none; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>403 · 需要管理员权限</h1>
      <p>当前账号不是管理员，无法打开运营页面。</p>
      <a href="/hall">返回发单广场</a>
    </div>
  </body>
</html>`;

async function handle(req, res) {
  const method = req.method || 'GET';

  let pathname;
  let searchParams;
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    pathname = decodeURIComponent(url.pathname);
    searchParams = url.searchParams;
  } catch {
    return sendJson(res, 400, { ok: false, error: '请求路径非法' }, method);
  }

  // 认证接口是唯一的写入口；其余路径仍按 T-001 的只读规则处理。
  if (pathname.startsWith('/api/auth/')) {
    const handled = await handleAuthRoute(req, res, pathname);
    if (handled) return;
  }

  // 转发：/api/orders/:id/share 与 /api/forum/threads/:id/share 与订单/论坛同前缀，
  // 必须先于它们匹配，否则会被订单/论坛路由当成未知子路径。
  if (pathname === '/api/share/counts' || /^\/api\/(orders|forum\/threads)\/[A-Za-z0-9_-]+\/share$/.test(pathname)) {
    const handled = await handleShareRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 收藏：全部需要登录，含 POST/DELETE，先于只读闸门。
  if (pathname === '/api/favorites' || pathname.startsWith('/api/favorites/')) {
    const handled = await handleFavoriteRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 保证金支付：全部需要登录，含 POST，先于只读闸门。
  if (pathname === '/api/payments' || pathname.startsWith('/api/payments/')) {
    const handled = await handlePaymentRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // T-003 论坛：公开读 + 登录写（写接口内部用 requireUser），先于只读方法闸门。
  if (pathname === '/api/forum' || pathname.startsWith('/api/forum/')) {
    const handled = await handleForumRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 风控：/api/risk/* 与 /api/users/:id/status，含 POST 申诉，先于只读闸门。
  if (pathname.startsWith('/api/risk/') || pathname.startsWith('/api/users/')) {
    const handled = await handleRiskRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 主页装扮：三个方法都要登录，必须在只读闸门之前。
  if (pathname.startsWith('/api/profile/')) {
    const handled = await handleProfileRoute(req, res, pathname);
    if (handled) return;
  }

  // 图片上传：POST 需要登录，必须在只读闸门之前。
  if (pathname === '/api/uploads/image') {
    const handled = await handleUploadRoute(req, res, pathname);
    if (handled) return;
  }

  // 个人主页 / 关注 / 动态流：资料公开读、关注需登录，必须在只读闸门之前。
  if (pathname === '/api/feed' || pathname.startsWith('/api/users/')) {
    const handled = await handleSocialRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 评价与信用：POST /api/orders/:id/review 必须先于订单路由，
  // 否则会被订单路由之后的「只读方法闸门」挡成 405。
  if (pathname.startsWith('/api/orders/') || pathname === '/api/users' || pathname.startsWith('/api/users/')) {
    const handled = await handleReviewRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // T-004 打车式抢单：公开读 + 登录写，先于只读方法闸门。
  if (pathname === '/api/orders' || pathname.startsWith('/api/orders/')) {
    const handled = await handleOrderRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 私信：全部需要登录，含 POST，先于只读方法闸门。
  if (pathname === '/api/messages' || pathname.startsWith('/api/messages/')) {
    const handled = await handleMessageRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 通知中心：全部需要登录，含 POST（标记已读），先于只读方法闸门。
  if (pathname === '/api/notifications' || pathname.startsWith('/api/notifications/')) {
    const handled = await handleNotifyRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  // 运营管理接口：含 PATCH/DELETE，必须在只读方法闸门之前。
  if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
    const handled = await handleAdminRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: '只读接口，仅支持 GET' }, method);
  }

  // 旧的预算/竞标/评标结果接口含内部策略、评分权重与中标信息，仅管理员可读。
  if (pathname === '/api/budget' || pathname === '/api/bids' || pathname === '/api/bid-result') {
    const session = await getSession(req);
    if (!session) return sendJson(res, 401, { ok: false, error: '未登录' }, method);
    if (session.user.role !== 'ADMIN') {
      return sendJson(res, 403, { ok: false, error: '需要管理员权限' }, method);
    }
  }

  try {
    if (pathname === '/api/health') {
      // 数据文件损坏时返回 503：watchdog 只记录不重启（重启修不好坏文件）。
      const health = checkDataHealth();
      if (!health.ok) {
        console.error(`[health] 数据文件异常：${health.broken.join(', ')}`);
        return sendJson(res, 503, { ok: false, error: '数据文件异常' }, method);
      }
      return sendJson(res, 200, { ok: true, data: 'ok' }, method);
    }

    if (pathname === '/api/budget') {
      return sendLegacyJson(res, method, () => ({ ok: true, ...budgetPayload(loadContext()) }));
    }

    if (pathname === '/api/bids') {
      return sendLegacyJson(res, method, () => {
        const context = loadContext();
        const loaded = listBids(context);
        return {
          ok: true,
          bid_dir: loaded.bid_dir,
          exists: loaded.exists,
          count: loaded.bids.length,
          parse_errors: loaded.parse_errors,
          bids: loaded.bids.map(sanitizeBid),
        };
      });
    }

    if (pathname === '/api/bid-result') {
      return sendLegacyJson(res, method, () => loadResult(loadContext()));
    }

    // 首页 = 论坛（T-005 起）；发单广场在 /hall。
    if (pathname === '/') {
      return sendFile(res, 'forum.html', method);
    }

    if (pathname === '/hall' || pathname === '/hall.html' || pathname === '/index.html') {
      return sendFile(res, 'index.html', method);
    }

    if (pathname === '/login' || pathname === '/login.html') {
      return sendFile(res, 'login.html', method);
    }

    if (pathname === '/register' || pathname === '/register.html') {
      return sendFile(res, 'register.html', method);
    }

    // 法律文本：静态页，无需登录，任何入口都能打开。
    if (pathname === '/terms' || pathname === '/terms.html') {
      return sendFile(res, 'terms.html', method);
    }

    if (pathname === '/privacy' || pathname === '/privacy.html') {
      return sendFile(res, 'privacy.html', method);
    }

    // T-003 论坛页面：静态壳，slug/id 由前端从 location.pathname 读取。
    if (pathname === '/forum' || pathname === '/forum.html') {
      return sendFile(res, 'forum.html', method);
    }

    if (pathname === '/forum/new' || pathname === '/forum/new.html') {
      return sendFile(res, 'forum-new.html', method);
    }

    if (/^\/forum\/board\/[^/]+$/.test(pathname)) {
      return sendFile(res, 'forum-board.html', method);
    }

    if (/^\/forum\/thread\/[^/]+$/.test(pathname)) {
      return sendFile(res, 'forum-thread.html', method);
    }

    // 第二批：个人主页与动态流。id 由前端从路径/查询串读取，页面是同一个静态壳。
    if (/^\/u\/[^/]+$/.test(pathname) || pathname === '/profile' || pathname === '/profile.html') {
      return sendFile(res, 'profile.html', method);
    }

    if (pathname === '/feed' || pathname === '/feed.html') {
      return sendFile(res, 'feed.html', method);
    }

    // 第二批：邮箱验证与找回密码页面。
    if (pathname === '/verify-email' || pathname === '/verify-email.html') {
      return sendFile(res, 'verify-email.html', method);
    }

    if (pathname === '/forgot-password' || pathname === '/forgot-password.html') {
      return sendFile(res, 'forgot-password.html', method);
    }

    if (pathname === '/reset-password' || pathname === '/reset-password.html') {
      return sendFile(res, 'reset-password.html', method);
    }

    // /orders 是旧入口，统一跳到 /hall 发单广场；/orders/new 和 /orders/:id 仍保留。
    if (pathname === '/orders' || pathname === '/orders.html') {
      return sendHtml(res, 302, '跳转到发单广场', { location: '/hall' });
    }

    if (pathname === '/orders/new' || pathname === '/orders/new.html') {
      return sendFile(res, 'orders-new.html', method);
    }

    // 我的发单：只有登录用户能进，未登录先跳登录页。
    if (pathname === '/my-orders' || pathname === '/my-orders.html') {
      const session = await getSession(req);
      if (!session) {
        return sendHtml(res, 302, '跳转到登录页', { location: '/login?next=/my-orders' });
      }
      return sendFile(res, 'my-orders.html', method);
    }

    // 我的收藏：只有登录用户能进，未登录先跳登录页。
    if (pathname === '/favorites' || pathname === '/favorites.html') {
      const session = await getSession(req);
      if (!session) {
        return sendHtml(res, 302, '跳转到登录页', { location: '/login?next=/favorites' });
      }
      return sendFile(res, 'favorites.html', method);
    }

    // 私信：只有登录用户能进，未登录先跳登录页。
    if (pathname === '/messages' || pathname === '/messages.html') {
      const session = await getSession(req);
      if (!session) {
        return sendHtml(res, 302, '跳转到登录页', { location: '/login?next=/messages' });
      }
      return sendFile(res, 'messages.html', method);
    }

    if (/^\/orders\/[^/]+$/.test(pathname) && pathname !== '/orders/new') {
      return sendFile(res, 'order.html', method);
    }

    // 保证金支付页：登录与否交给页面自己判断（401 时带完整的 next 回登录页，
    // 服务端跳转会丢掉 ?order=&role=）。
    if (pathname === '/pay' || pathname === '/pay.html') {
      return sendFile(res, 'pay.html', method);
    }

    if (pathname === '/admin.html') {
      const session = await getSession(req);
      if (!session) {
        // 未登录：跳到登录页；next 由前端校验为站内路径。
        return sendHtml(res, 302, '跳转到登录页', { location: '/login?next=/admin.html' });
      }
      if (session.user.role !== 'ADMIN') {
        return sendHtml(res, 403, FORBIDDEN_PAGE);
      }
      return sendFile(res, 'admin.html', method);
    }

    // 共享脚本：只放行白名单里的文件，不开放目录浏览，也不做路径拼接。
    if (pathname.startsWith('/assets/')) {
      const ASSETS = {
        'notify.js': 'assets/notify.js',
        'dialog.js': 'assets/dialog.js',
        'share.js': 'assets/share.js',
        'nav.js': 'assets/nav.js',
        'nav.css': 'assets/nav.css',
        'legal.css': 'assets/legal.css',
      };
      const name = pathname.slice('/assets/'.length);
      if (!Object.prototype.hasOwnProperty.call(ASSETS, name)) {
        return sendJson(res, 404, { ok: false, error: '资源不存在' }, method);
      }
      return sendFile(res, ASSETS[name], method);
    }

    // 上传图片的静态读取：严格命名正则，只允许 /uploads/<随机名>.<图片扩展名>。
    if (pathname.startsWith('/uploads/')) {
      return serveUpload(res, pathname, method);
    }

    if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
      res.writeHead(200, {
        'content-type': 'image/svg+xml',
        'cache-control': 'public, max-age=604800',
        ...securityHeadersFor(res.req),
      });
      return res.end(method === 'HEAD' ? undefined : FAVICON_SVG);
    }

    if (pathname === '/robots.txt') {
      // 站内页不做索引：私信/后台/发单管理都要登录才有意义，抓了只会浪费爬虫预算。
      const body = [
        'User-agent: *',
        'Allow: /',
        'Disallow: /admin.html',
        'Disallow: /messages',
        'Disallow: /my-orders',
        'Disallow: /api/',
        '',
        `Sitemap: ${siteOriginOf(req)}/sitemap.xml`,
        '',
      ].join('\n');
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=3600',
        ...securityHeadersFor(res.req),
      });
      return res.end(method === 'HEAD' ? undefined : body);
    }

    if (pathname === '/sitemap.xml') {
      // 只列静态可达页面：帖子/订单/用户页是前端按路径渲染的，没有 SSR 就没有可索引的独立内容。
      const origin = siteOriginOf(req);
      const pages = [
        ['/', '1.0'],
        ['/hall', '0.9'],
        ['/forum', '0.9'],
        ['/terms', '0.3'],
        ['/privacy', '0.3'],
      ];
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ...pages.map(([path, priority]) => `  <url><loc>${origin}${path}</loc><priority>${priority}</priority></url>`),
        '</urlset>',
        '',
      ].join('\n');
      res.writeHead(200, {
        'content-type': 'application/xml; charset=utf-8',
        'cache-control': 'public, max-age=3600',
        ...securityHeadersFor(res.req),
      });
      return res.end(method === 'HEAD' ? undefined : xml);
    }

    // 接口路径保持 JSON 错误；页面路径给可读的 404 HTML。
    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: '接口不存在' }, method);
    }
    return sendHtml(res, 404, NOT_FOUND_PAGE);
  } catch (error) {
    // 未预期的异常只写服务端日志：堆栈/路径可能含内部信息，不回给客户端。
    console.error(`[http] ${method} ${pathname} 未处理异常:`, error && error.stack ? error.stack : error);
    // 数据文件损坏统一 503，和 /api/health 与各业务路由保持同一口径。
    if (isDataError(error)) {
      return sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' }, method);
    }
    return sendJson(res, 500, { ok: false, error: '服务暂时不可用' }, method);
  }
}

let proxyHintShown = false;

const server = createServer((req, res) => {
  const acceptEncoding = String((req.headers && req.headers['accept-encoding']) || '');
  res.gzipOk = req.method === 'GET' && /\bgzip\b/i.test(acceptEncoding);

  // 反代/隧道在跑但没开 TRUST_PROXY 时，全站会被记成代理 IP，风控按 IP 的额度等于共用。
  // 这种情况只在日志里提示一次，不拦截请求（提示本身不能变成新的故障点）。
  if (!proxyHintShown) {
    const headers = req.headers || {};
    const forwarded = headers['cf-connecting-ip'] || headers['x-real-ip'] || headers['x-forwarded-for'];
    if (forwarded && !trustedProxies()) {
      proxyHintShown = true;
      console.warn('[net] 收到转发头但 TRUST_PROXY 未开启：客户端 IP 会记成代理地址，按 IP 的限流/风控会失效');
    }
  }

  handle(req, res).catch((error) => {
    console.error('[http] 请求处理失败:', error && error.stack ? error.stack : error);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  });
});

function startupDiagnostics(actualPort) {
  const proxies = trustedProxies();
  if (proxies) {
    console.log(`[net] TRUST_PROXY 已开启，可信代理：${[...proxies].join(', ')}`);
  } else if (HOST === '0.0.0.0' || HOST === '::') {
    console.warn(
      '[net] 监听 0.0.0.0 且 TRUST_PROXY 未开启：前面若有 cloudflared/Nginx，客户端 IP 会全部记成代理地址；直接对外暴露可忽略此行'
    );
  }

  const smtpHost = String(process.env.SMTP_HOST || '').trim();
  const exposed = HOST === '0.0.0.0' || HOST === '::';
  if (smtpHost) {
    const port = process.env.SMTP_PORT || (process.env.SMTP_SECURE === '1' ? '465' : '587');
    const tls = process.env.SMTP_SECURE === '1' || String(port) === '465' ? 'implicit TLS' : '明文+STARTTLS';
    const user = String(process.env.SMTP_USER || '').trim();
    const pass = String(process.env.SMTP_PASS || '');
    console.log(`[mail] SMTP 通道：${smtpHost}:${port}（${tls}），账号 ${user || '(无)'}，发件人 ${process.env.SMTP_FROM || 'no-reply@localhost'}`);
    if (!user) {
      console.warn('[mail] 未配置 SMTP_USER：QQ/163/企业邮箱基本都要求认证，未认证投递会被拒（550/530）');
    } else if (!pass) {
      console.warn('[mail] 有 SMTP_USER 但没有 SMTP_PASS：QQ 邮箱这里要填 16 位「授权码」，不是登录密码；否则认证返回 535');
    }
    if (/qq\.com$/i.test(smtpHost) || /qq\.com$/i.test(user)) {
      console.log('[mail] QQ 邮箱口径：SMTP_HOST=smtp.qq.com、SMTP_PORT=465、SMTP_SECURE=1，SMTP_USER 与 SMTP_FROM 都用同一个 QQ 邮箱，SMTP_PASS 用授权码');
      if (user && process.env.SMTP_FROM && !String(process.env.SMTP_FROM).includes(user)) {
        console.warn('[mail] QQ 要求发件地址与登录账号一致，当前 SMTP_FROM 与 SMTP_USER 不同，可能被拒收');
      }
    }
  } else if (exposed) {
    console.warn('[mail] 未配置 SMTP_HOST：验证邮件/找回密码只写 outbox，用户收不到；上线前配好并跑 node scripts/mail-check.mjs --to <邮箱>');
  } else {
    console.log('[mail] 未配置 SMTP_HOST，走 outbox 落盘（本地开发正常）');
  }
  if (!String(process.env.SITE_ORIGIN || '').trim()) {
    console.warn(
      '[mail] 未设置 SITE_ORIGIN：验证/重置链接按请求 Host 头拼接，伪造 Host 可把令牌指向攻击者域名；'
        + '线上即使没有域名，也应设成实际访问地址（如 http://<公网IP>:9022）'
    );
  }

  console.log(`[uploads] 图片目录：${process.env.UPLOAD_DIR || 'data/uploads'}（备份脚本会一并打包，恢复时别忘了它）`);
  console.log(
    `[uploads] 垃圾回收：每 ${(UPLOADS_GC_INTERVAL_MS / 3600000).toFixed(1)} 小时扫一次，孤图宽限 ${process.env.UPLOADS_GC_GRACE_HOURS || 24} 小时；UPLOADS_GC_DISABLED=1 可关闭`
  );
  console.log(`[http] 监听 http://${HOST}:${actualPort}`);

  if (process.env.UPLOADS_GC_DISABLED !== '1') {
    const runGc = () => {
      try {
        const dryRun = process.env.UPLOADS_GC_DRY_RUN === '1';
        const summary = collectUploadsGarbage({ dryRun });
        if (summary.removed || dryRun) {
          console.log(
            `[uploads] 回收扫描：${summary.scanned} 个文件，引用 ${summary.referenced}，`
              + `${dryRun ? '可删' : '删除'} ${summary.removed}，释放 ${(summary.freedBytes / 1024).toFixed(0)}KB`
              + `，宽限期内 ${summary.young}`
          );
        }
      } catch (error) {
        console.error('[uploads] 回收扫描失败（本次不删任何文件）:', error && error.message ? error.message : error);
      }
    };
    // 启动 1 分钟后先跑一次（让数据文件就绪），之后按间隔重复；unref 不阻止进程退出。
    setTimeout(runGc, 60_000).unref();
    setInterval(runGc, Math.max(UPLOADS_GC_INTERVAL_MS, 60_000)).unref();
  }

  // 渠道退款 worker（v42）：扫 refund=PENDING/可重试 FAILED 的流水调渠道退款；demo 渠道没有退款任务，空转无副作用。
  if (refundWorkerEnabled()) {
    startRefundWorker();
    console.log(
      `[payments] 退款 worker：每 ${(refundIntervalMs() / 1000).toFixed(0)}s 扫描待退流水；demo 渠道无退款任务时不动作（PAYMENT_REFUND_WORKER=0 可关）`
    );
  } else {
    console.log(
      '[payments] 退款 worker 已关闭（PAYMENT_REFUND_WORKER=0）；gateway 渠道退款需人工执行 scripts/pay-refunds.mjs --once'
    );
  }
}

async function main() {
  try {
    const admin = await ensureAdminUser();
    if (admin) console.log(`已引导管理员账号: ${admin.email}`);
  } catch (error) {
    console.warn('[auth] 管理员引导失败:', error && error.message ? error.message : 'unknown');
  }

  server.listen(PORT, HOST, () => {
    const address = server.address();
    const actualPort = address && typeof address === 'object' ? address.port : PORT;
    console.log(`发单平台已启动: http://${HOST}:${actualPort}`);
    startupDiagnostics(actualPort);
  });
}

main();
