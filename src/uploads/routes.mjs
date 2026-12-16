// src/uploads/routes.mjs —— 图片上传接口与 /uploads 静态读取（第二批 B2-6）。
//
// 路由：
//   POST /api/uploads/image   { data(base64) } → { url, bytes, mime }
//   GET  /uploads/<name>      按扩展名返回内容（严格命名校验，禁止穿越）
//
// 上传体比普通 JSON 大，单独把上限提到「解码上限的 base64 膨胀量 + 8KB」。
// 请求体超限时统一翻译成「图片太大」，否则用户只会看到「请求体过大」，
// 完全不知道自己该去压缩图片。

import { assertSameOrigin, HttpError, readJsonBody, sendJson } from '../auth/http.mjs';
import { requireUser } from '../auth/middleware.mjs';
import { isDataError } from '../storage/data-error.mjs';
import { MAX_IMAGE_MB, MAX_PAYLOAD_CHARS, readImage, saveImage } from './service.mjs';

const BODY_LIMIT = MAX_PAYLOAD_CHARS + 8 * 1024;

async function handleUpload(req, res) {
  assertSameOrigin(req);
  const { user } = await requireUser(req);
  const body = await readJsonBody(req, BODY_LIMIT);
  const saved = saveImage({ userId: user.id, data: body.data });
  return sendJson(res, 201, { ok: true, ...saved });
}

export async function handleUploadRoute(req, res, pathname) {
  if (pathname !== '/api/uploads/image') return false;

  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '方法不允许' }, { allow: 'POST' });
    return true;
  }

  try {
    await handleUpload(req, res);
  } catch (error) {
    if (error instanceof HttpError) {
      const headers = {};
      if (error.retryAfter) headers['retry-after'] = String(error.retryAfter);
      // 只翻译“请求体过大”，配额/单图超限自己的文案更准确，不能盖掉。
      const message =
        error.status === 413 && error.message === '请求体过大'
          ? `图片不能超过 ${MAX_IMAGE_MB}MB，请压缩后再传`
          : error.message;
      sendJson(
        res,
        error.status,
        { ok: false, error: message, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) },
        headers
      );
    } else if (isDataError(error)) {
      console.error('[uploads] 数据文件异常:', error.kind || 'unknown');
      sendJson(res, 503, { ok: false, error: '数据文件异常，请联系管理员' });
    } else if (!res.headersSent) {
      console.error('[uploads] 上传失败:', error && error.message ? error.message : 'unknown');
      sendJson(res, 500, { ok: false, error: '服务暂时不可用' });
    } else {
      res.end();
    }
  }
  return true;
}

// 返回 true 表示已处理（含 404）；供 server.js 在 GET 分支调用。
export function serveUpload(res, pathname, method) {
  const name = pathname.startsWith('/uploads/') ? pathname.slice('/uploads/'.length) : '';
  const found = readImage(name);
  if (!found) {
    sendJson(res, 404, { ok: false, error: '图片不存在' });
    return true;
  }
  res.writeHead(200, {
    'content-type': found.mime,
    'content-length': found.buffer.length,
    'cache-control': 'private, max-age=86400',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'",
  });
  res.end(method === 'HEAD' ? undefined : found.buffer);
  return true;
}
