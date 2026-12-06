// src/moderation/sensitive.mjs —— 敏感词拦截（第二批 B2-2）。
//
// 口径：
//   - 只拦不替换：命中直接 400，避免用户以为发布成功；
//   - 错误文案不回显命中的词，否则接口就成了词表探测工具；
//   - 内置词表保守，只放明确违规项，不收「测试」「刷单」这类高频中性词，防误伤；
//   - SENSITIVE_WORDS 可追加（逗号分隔），MODERATION_DISABLED=1 可整体关闭（应急用）；
//   - 先做 NFKC 归一 + 去空白 + 小写，全角与拆字写法也能命中。

import { HttpError } from '../auth/http.mjs';

// 只保留明确违规、误伤率低的词；扩充请优先走 SENSITIVE_WORDS，不要塞进默认表。
const DEFAULT_WORDS = [
  '代考',
  '替考',
  '博彩',
  '赌博',
  '色情',
  '裸聊',
  '约炮',
  '援交',
  '外围',
  '办证',
  '洗钱',
  '枪支',
  '毒品',
  '冰毒',
  '迷药',
  '催情',
  '刷单返利',
];

const CACHE = new Map();

function wordList(env) {
  const extraRaw = String((env && env.SENSITIVE_WORDS) || '');
  const cached = CACHE.get(extraRaw);
  if (cached) return cached;

  const list = new Set(DEFAULT_WORDS);
  for (const part of extraRaw.split(/[,，;；]/)) {
    const word = normalize(part);
    // 单字词误伤率太高（例如「赌」会命中「赌气」），追加词至少 2 个字。
    if (Array.from(word).length >= 2) list.add(word);
  }
  const result = Array.from(list);
  CACHE.set(extraRaw, result);
  return result;
}

function normalize(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '');
}

export function enabled(env = process.env) {
  const flag = String((env && env.MODERATION_DISABLED) || '').toLowerCase();
  return !(flag === '1' || flag === 'true' || flag === 'on');
}

// 命中返回 { word }（只给服务端日志/测试用），未命中返回 null。
export function findHit(text, env = process.env) {
  if (!enabled(env)) return null;
  const flat = normalize(text);
  if (!flat) return null;
  for (const word of wordList(env)) {
    if (flat.includes(word)) return { word };
  }
  return null;
}

// 供写入路径调用：命中抛 400，文案不含命中词。
export function assertClean(text, field = '内容', env = process.env) {
  if (!findHit(text, env)) return;
  throw new HttpError(400, `${field}包含违规内容，请修改后再提交`);
}
