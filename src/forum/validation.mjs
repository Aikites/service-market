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
