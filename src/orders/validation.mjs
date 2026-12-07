// src/orders/validation.mjs —— 打车式订单入参校验。
// 金额用整数分；标题 4–80、描述 10–1000、地点 2–120、预算 0.01–100 万元。

import { HttpError } from '../auth/http.mjs';
import { assertClean } from '../moderation/sensitive.mjs';
import { imageExists } from '../uploads/service.mjs';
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
// 附图 3 张（看得清现场就够）+ 服务凭证 4 张（过程图 + 完成图）。
export const MAX_ORDER_IMAGES = 3;
export const MAX_ORDER_PROOFS = 4;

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

// 订单附图 / 服务凭证统一在这里校验：
//   - 必须是本站 /uploads/ 且文件真实存在（否则可以塞死链或外站图）；
//   - 自动去重，保留用户选择的顺序；
//   - 超过上限直接 400，不静默截断（截断会让用户以为传上去了）。
// 返回 undefined 表示"调用方没传这个字段"，由上层决定保留原值还是置空。
export function normalizeOrderImages(value, { max = MAX_ORDER_IMAGES, label = '附图', userId = null } = {}) {
  if (value === undefined) return undefined;
  if (value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `${label}格式不合法`);

  const unique = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new HttpError(400, `${label}格式不合法`);
    const url = item.trim();
    if (!url) continue;
    // 归属一并校验：只管存在性的话，知道 URL 就能把别人的图挂到自己名下，
    // 那条记录一删还会把别人的文件回收掉。
    if (!imageExists(url, { forUser: userId })) {
      throw new HttpError(400, `${label}不存在或不属于当前账号，请重新上传`);
    }
    if (!unique.includes(url)) unique.push(url);
  }
  if (unique.length > max) throw new HttpError(400, `${label}最多 ${max} 张`);
  return unique;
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
