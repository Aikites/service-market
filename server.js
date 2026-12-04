#!/usr/bin/env node
// 发单平台服务：论坛 + 发单/抢单 + 账号。不调用大模型、不联网、不写 chain/**。
// 仍保留 /api/bids、/api/bid-result、/api/budget 三个旧的只读接口，页面已不再使用。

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

// 全站安全响应头。页面都是内联样式/脚本，style-src 与 script-src 只能放 unsafe-inline，
// 但仍可拦住外链脚本、form 外提交和 iframe 嵌套。
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'same-origin',
  'content-security-policy': [
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; '),
};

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
    ...SECURITY_HEADERS,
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

function sendFile(res, relativePath, method) {
  const file = absolute(relativePath);
  if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0) {
    return sendJson(res, 404, { ok: false, error: '页面不存在' }, method);
  }

  const cached = loadCachedFile(file);
  const headers = {
    'content-type': CONTENT_TYPES[extname(file)] || 'application/octet-stream',
    // 用 mtime 做弱校验：改版后浏览器立刻拿到新文件，没改就复用缓存。
    'cache-control': 'no-cache',
    'last-modified': new Date(cached.mtimeMs).toUTCString(),
    ...SECURITY_HEADERS,
  };

  if (method === 'HEAD') {
    res.writeHead(200, headers);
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

  res.writeHead(200, headers);
  res.end(cached.raw);
}

// 认证相关的 HTML 响应（302 / 403），与 JSON 接口分开，避免把 HTML 当 JSON 返回。
function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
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

  // T-003 论坛：公开读 + 登录写（写接口内部用 requireUser），先于只读方法闸门。
  if (pathname === '/api/forum' || pathname.startsWith('/api/forum/')) {
    const handled = await handleForumRoute(req, res, pathname, searchParams);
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

  // 运营管理接口：含 PATCH/DELETE，必须在只读方法闸门之前。
  if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
    const handled = await handleAdminRoute(req, res, pathname, searchParams);
    if (handled) return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: '只读接口，仅支持 GET' }, method);
  }

  try {
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true }, method);
    }

    if (pathname === '/api/budget') {
      const context = loadContext();
      return sendJson(res, 200, { ok: true, ...budgetPayload(context) }, method);
    }

    if (pathname === '/api/bids') {
      const context = loadContext();
      const loaded = listBids(context);
      return sendJson(
        res,
        200,
        {
          ok: true,
          bid_dir: loaded.bid_dir,
          exists: loaded.exists,
          count: loaded.bids.length,
          parse_errors: loaded.parse_errors,
          bids: loaded.bids.map(sanitizeBid),
        },
        method
      );
    }

    if (pathname === '/api/bid-result') {
      const context = loadContext();
      return sendJson(res, 200, loadResult(context), method);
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

    if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
      res.writeHead(200, {
        'content-type': 'image/svg+xml',
        'cache-control': 'public, max-age=604800',
        ...SECURITY_HEADERS,
      });
      return res.end(method === 'HEAD' ? undefined : FAVICON_SVG);
    }

    if (pathname === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      return res.end(method === 'HEAD' ? undefined : 'User-agent: *\nDisallow:\n');
    }

    // 接口路径保持 JSON 错误；页面路径给可读的 404 HTML。
    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: '接口不存在' }, method);
    }
    return sendHtml(res, 404, NOT_FOUND_PAGE);
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: error.message }, method);
  }
}

const server = createServer((req, res) => {
  const acceptEncoding = String((req.headers && req.headers['accept-encoding']) || '');
  res.gzipOk = req.method === 'GET' && /\bgzip\b/i.test(acceptEncoding);

  handle(req, res).catch((error) => {
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: error.message });
    } else {
      res.end();
    }
  });
});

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
  });
}

main();
