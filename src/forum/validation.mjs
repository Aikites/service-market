// src/forum/validation.mjs —— 论坛输入校验。
//
// 统一抛 HttpError(400)，由 src/forum/routes.mjs 转成 { ok:false, error }；
// 长度按 Unicode 码点计数（中文按 1 个字算），不按 UTF-16 单元。

import { HttpError } from '../auth/http.mjs';

export const TITLE_MIN = 4;
export const TITLE_MAX = 80;
export const CONTENT_MIN = 10;
export const CONTENT_MAX = 5000;
export const REPLY_MIN = 1;
export const REPLY_MAX = 2000;

export const PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 20;

export const BOARD_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
export const REF_TYPES = ['ORDER', 'REQUIREMENT'];
export const REF_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// 附图（B2-6）：只收本站 /uploads/ 的图片地址，最多 3 张，去重后保序。
export const MAX_IMAGES = 3;
const IMAGE_URL_RE = /^\/uploads\/[A-Za-z0-9_-]{16,64}\.(?:jpg|png|webp|gif)$/;

function lengthOf(value) {
  return Array.from(value).length;
}

// 统一换行、去掉首尾空白；不裁剪内部空白。
export function normalizeText(value) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function assertTitle(value) {
  const title = normalizeText(value);
  const size = lengthOf(title);
  if (size < TITLE_MIN || size > TITLE_MAX) {
    throw new HttpError(400, `标题长度需为 ${TITLE_MIN}–${TITLE_MAX} 个字符`);
  }
  if (title.includes('\n')) throw new HttpError(400, '标题不能换行');
  return title;
}

export function assertContent(value, kind = '正文', min = CONTENT_MIN, max = CONTENT_MAX) {
  const content = normalizeText(value);
  const size = lengthOf(content);
  if (size < min || size > max) {
    throw new HttpError(400, `${kind}长度需为 ${min}–${max} 个字符`);
  }
  return content;
}

export function assertBoardSlug(value) {
  const slug = normalizeText(value).toLowerCase();
  if (!BOARD_SLUG_RE.test(slug)) throw new HttpError(400, '板块标识不合法');
  return slug;
}

// refType / refId 必须同时给或同时不给；供 T-004 订单讨论帖复用。
export function assertRef(refType, refId) {
  const type = refType == null || refType === '' ? null : normalizeText(refType).toUpperCase();
  const id = refId == null || refId === '' ? null : normalizeText(refId);

  if (!type && !id) return { refType: null, refId: null };
  if (!type || !id) throw new HttpError(400, 'refType 与 refId 必须同时提供');
  if (!REF_TYPES.includes(type)) throw new HttpError(400, `refType 只支持 ${REF_TYPES.join(' / ')}`);
  if (!REF_ID_RE.test(id)) throw new HttpError(400, 'refId 不合法');
  return { refType: type, refId: id };
}

// page 从 query 来，非法值一律回落到 1，不抛错（列表页更宽容）。
export function parsePage(value, fallback = 1) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

export function parsePageSize(value, fallback = PAGE_SIZE) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, MAX_PAGE_SIZE);
}

export function clampPage(page, totalPages) {
  if (totalPages < 1) return 1;
  return Math.min(Math.max(1, page), totalPages);
}

// 限时编辑窗口（B2-3）：默认 15 分钟，0 表示关闭编辑；非法值回落到默认。
function editWindowMinutes() {
  const raw = Number(process.env.FORUM_EDIT_WINDOW_MINUTES);
  return Number.isFinite(raw) && raw >= 0 ? raw : 15;
}

export const EDIT_WINDOW_MS = editWindowMinutes() * 60 * 1000;

export function canEditAt(createdAt, now = Date.now()) {
  if (EDIT_WINDOW_MS <= 0) return false;
  const created = Date.parse(createdAt);
  if (!Number.isFinite(created)) return false;
  return now - created >= 0 && now - created <= EDIT_WINDOW_MS;
}

export function normalizeImages(value) {
  if (value == null || value === '') return [];
  if (!Array.isArray(value)) throw new HttpError(400, '附图格式不正确');
  if (value.length > MAX_IMAGES) throw new HttpError(400, `最多上传 ${MAX_IMAGES} 张附图`);

  const images = [];
  for (const item of value) {
    const url = normalizeText(item);
    if (!IMAGE_URL_RE.test(url)) throw new HttpError(400, '附图地址不合法');
    if (!images.includes(url)) images.push(url);
  }
  return images;
}
