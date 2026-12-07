// src/profile/routes.mjs —— 主页装扮接口（v27）。
//
// 路由（全部需要登录，只能操作自己的主页）：
//   GET    /api/profile/appearance   读取自己的外观 + 可选主题清单
//   PUT    /api/profile/appearance   整份保存外观（主题/背景/头像/强调色/模糊/遮罩/对齐/签名）
//   DELETE /api/profile/appearance   恢复默认外观（顺带回收自定义图）
//
// 公开主页的装扮由 /api/users/:id/profile 下发，不需要在这里额外鉴权。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { appearanceCatalog, appearanceOf, defaultAppearance, resetAppearance, updateAppearance } from './service.mjs';

const PATH = '/api/profile/appearance';

async function handleGet(req, res) {
  const { user } = await requireUser(req);
  return sendJson(res, 200, {
    ok: true,
    appearance: appearanceOf(user.id),
    defaults: defaultAppearance(user.id),
    ...appearanceCatalog(),
  });
}

async function handlePut(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req);
  const appearance = await updateAppearance({ userId: user.id, body });
  return sendJson(res, 200, { ok: true, appearance, defaults: defaultAppearance(user.id), ...appearanceCatalog() });
}

async function handleDelete(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const appearance = await resetAppearance({ userId: user.id });
  return sendJson(res, 200, { ok: true, appearance, defaults: defaultAppearance(user.id), ...appearanceCatalog() });
}

export async function handleProfileRoute(req, res, pathname) {
  if (pathname !== PATH) return false;

  const method = String(req.method || 'GET').toUpperCase();
  const allow = { GET: handleGet, PUT: handlePut, DELETE: handleDelete };
  const handler = allow[method];
  if (!handler) {
    sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow: 'GET, PUT, DELETE' });
    return true;
  }

  try {
    await handler(req, res);
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status, { ok: false, error: error.message });
    } else if (isDataError(error)) {
      console.error('[profile] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[profile] 内部错误:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}
