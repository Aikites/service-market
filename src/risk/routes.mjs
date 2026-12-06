// src/risk/routes.mjs —— 风控的用户侧接口。
//
// 路由：
//   GET  /api/risk/me                    我的信用档位、额度、限制与处罚通知（含申诉入口）
//   GET  /api/risk/quota                 我的发单额度（发单页显示剩余）
//   POST /api/risk/penalties/:id/appeal  申诉一条处罚 { reason }
//   GET  /api/users/:id/status           公开：信用档位 + 违约标签
//
// 处罚通知不单独建表：全部来自 data/risk.json 的 penalties，前端按 notices 渲染。
// 公开的 /api/users/:id/status 只回档位与标签，不回处罚明细与理由。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { appealPenalty, createQuota, myRisk, userRiskBadges } from './service.mjs';

const ID = '([A-Za-z0-9_-]{1,64})';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/risk\/me$/, handle: handleMe },
  { method: 'GET', pattern: /^\/api\/risk\/quota$/, handle: handleQuota },
  { method: 'POST', pattern: new RegExp(`^/api/risk/penalties/${ID}/appeal$`), handle: handleAppeal },
  { method: 'GET', pattern: new RegExp(`^/api/users/${ID}/status$`), handle: handleUserStatus },
];

async function handleMe(req, res) {
  const { user } = await requireUser(req);
  return sendJson(res, 200, { ok: true, risk: myRisk(user.id) });
}

async function handleQuota(req, res) {
  const { user } = await requireUser(req);
  return sendJson(res, 200, { ok: true, quota: createQuota(user.id) });
}

async function handleAppeal(req, res, ctx) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const penalty = await appealPenalty({ penaltyId: ctx.match[1], userId: user.id, reason: body.reason });
  return sendJson(res, 201, { ok: true, penalty });
}

async function handleUserStatus(req, res, ctx) {
  const badges = userRiskBadges(ctx.match[1]);
  return sendJson(res, 200, { ok: true, ...badges });
}

export async function handleRiskRoute(req, res, pathname, searchParams = new URLSearchParams()) {
  const candidates = ROUTES.filter((route) => route.pattern.test(pathname));
  if (candidates.length === 0) return false;

  const method = String(req.method || 'GET').toUpperCase();
  const route = candidates.find((item) => item.method === method);
  if (!route) {
    sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow: candidates.map((item) => item.method).join(', ') });
    return true;
  }

  try {
    await route.handle(req, res, { match: route.pattern.exec(pathname), searchParams });
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.retryAfter) {
        sendJson(
          res,
          error.status,
          { ok: false, error: error.message, retryAfter: error.retryAfter, detail: error.detail || null },
          { 'retry-after': String(error.retryAfter) }
        );
      } else {
        sendJson(res, error.status, { ok: false, error: error.message });
      }
    } else if (isDataError(error)) {
      console.error('[risk] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[risk] 风控接口内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
