// src/moderation/sensitive.mjs —— 敏感词拦截（第二批 B2-2）。
//
// 口径：
//   - 只拦不替换：命中直接 400，避免用户以为发布成功；
//   - 错误文案不回显命中的词，否则接口就成了词表探测工具；
//   - 内置词表保守，只放明确违规项，不收「测试」「刷单」这类高频中性词，防误伤；
//   - SENSITIVE_WORDS 可追加（逗号分隔），MODERATION_DISABLED=1 可整体关闭（应急用）；
//   - 归一顺序：NFKC → 去掉零宽/格式字符 → 小写 → 去空白；
//   - 再对去标点的紧凑文本做一次匹配：`赌·博`、`赌-博`、`赌\u200b博` 都能命中，
//     零宽字符不属于 \s，只去空白会被绕过（V21-3）。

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

// 零宽 / 格式字符（Cf）：U+200B/200C/200D、U+FEFF、U+00AD、U+202E 等，都不属于 \s。
const INVISIBLE_RE = /\p{Cf}/gu;
// 只用于二次匹配：去掉标点与符号，防「赌·博」「赌-博」这种插入分隔符的写法。
const SEPARATOR_RE = /[^\p{L}\p{N}]+/gu;

function normalize(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(INVISIBLE_RE, '')
    .replace(/\s+/g, '');
}

function compact(value) {
  return value.replace(SEPARATOR_RE, '');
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
  const words = wordList(env);
  for (const word of words) {
    if (flat.includes(word)) return { word };
  }
  // 二次匹配：只在去掉标点后文本有变化时才做，避免每串都多扫一遍词表。
  const packed = compact(flat);
  if (packed && packed !== flat) {
    for (const word of words) {
      if (packed.includes(word)) return { word };
    }
  }
  return null;
}

// 供写入路径调用：命中抛 400，文案不含命中词。
export function assertClean(text, field = '内容', env = process.env) {
  if (!findHit(text, env)) return;
  throw new HttpError(400, `${field}包含违规内容，请修改后再提交`);
}
