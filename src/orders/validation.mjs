// src/orders/validation.mjs —— 打车式订单入参校验。
// 金额用整数分；标题 4–80、描述 10–1000、地点 2–120、预算 0.01–100 万元。

import { HttpError } from '../auth/http.mjs';
import { assertClean } from '../moderation/sensitive.mjs';
import { isCategoryId } from './categories.mjs';

export const TITLE_MIN = 4;
export const TITLE_MAX = 80;
export const DESCRIPTION_MIN = 10;
export const DESCRIPTION_MAX = 1000;
export const LOCATION_MIN = 2;
export const LOCATION_MAX = 120;
export const PRICE_MIN_CENTS = 1;
// 单笔上限 100 万元：校园站没有这种单，放开只会被用来刷出"9 亿元"的假单。
export const PRICE_MAX_CENTS = 100_000_000;
export const ORDER_ID_PATTERN = /^ord_[A-Za-z0-9_-]{4,60}$/;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function charLength(value) {
  return Array.from(value).length;
}

export function assertOrderId(value) {
  const id = text(value);
  if (!ORDER_ID_PATTERN.test(id)) throw new HttpError(400, '订单 id 不合法');
  return id;
}

// 分类是可选项：传空表示「没指定」，由 service 层按标题关键词推断（兼容 v11 之前的接口调用）。
// 但只要传了非空值，就必须是合法分类，避免脏数据悄悄混进筛选里。
export function normalizeCategory(value) {
  const raw = text(value).toUpperCase();
  if (!raw) return null;
  if (!isCategoryId(raw)) throw new HttpError(400, '分类不合法');
  return raw;
}

export function validateCreateOrder(body) {
  const title = text(body && body.title);
  const description = text(body && body.description);
  const location = text(body && body.location);
  const priceCents = body && body.priceCents;
  const scheduledAt = body && body.scheduledAt;
  const category = normalizeCategory(body && body.category);

  if (charLength(title) < TITLE_MIN || charLength(title) > TITLE_MAX) {
    throw new HttpError(400, `标题需 ${TITLE_MIN}–${TITLE_MAX} 个字符`);
  }
  if (charLength(description) < DESCRIPTION_MIN || charLength(description) > DESCRIPTION_MAX) {
    throw new HttpError(400, `描述需 ${DESCRIPTION_MIN}–${DESCRIPTION_MAX} 个字符`);
  }
  if (charLength(location) < LOCATION_MIN || charLength(location) > LOCATION_MAX) {
    throw new HttpError(400, `地点需 ${LOCATION_MIN}–${LOCATION_MAX} 个字符`);
  }
  // 敏感词在建单与编辑共用这一个入口，编辑时改出来的违规文案同样会被拦下。
  assertClean(`${title}\n${description}`, '标题或描述');
  // 金额必须是 1 分～100 万元的整数分；Number.isSafeInteger 只是兜底防失真。
  if (
    !Number.isInteger(priceCents) ||
    priceCents < PRICE_MIN_CENTS ||
    priceCents > PRICE_MAX_CENTS ||
    !Number.isSafeInteger(priceCents)
  ) {
    throw new HttpError(400, '预算需在 0.01–1000000 元之间');
  }

  let scheduled = null;
  if (scheduledAt !== undefined && scheduledAt !== null && scheduledAt !== '') {
    const parsed = new Date(scheduledAt);
    if (!Number.isFinite(parsed.getTime())) throw new HttpError(400, '期望时间不合法');
    if (parsed.getTime() <= Date.now()) throw new HttpError(400, '期望时间必须是未来时间');
    scheduled = parsed.toISOString();
  }

  return {
    title,
    description,
    location,
    category,
    priceCents,
    scheduledAt: scheduled,
  };
}
