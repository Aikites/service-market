// src/moderation/display-name.mjs —— 称呼（昵称）校验。
//
// 与帖子、私信不同，昵称是**长期展示位**：会出现在通知正文（"某某 回复了…"）、
// 帖子作者、订单卡片上，且注册后没有改名入口，所以必须在入口卡死：
//   1. 可见长度 2–30：零宽字符不算，否则 "\u200b\u200b" 能骗过最小长度；
//   2. 含零宽 / 控制字符直接拒绝，不做静默剥离——显示名必须与用户输入完全一致，
//      悄悄改掉会让用户以为写成功了，实际显示成另一个字；
//   3. 敏感词复用 sensitive.mjs（那边已做 NFKC + 零宽剥离 + 标点压缩）；
//   4. 保留词：管理员 / 官方 / 客服 / admin 等不得出现在昵称里。
//      昵称会原样进别人的通知正文，能写"管理员"就等于开了一个官方口吻的展示位。
//
// 说明：内置管理员（src/auth/admin.mjs）走系统创建、不经过这里，名字可以叫"管理员"。

import { findHit } from './sensitive.mjs';

export const NAME_MIN_LENGTH = 2;
export const NAME_MAX_LENGTH = 30;

// 零宽 / 格式字符（Cf）与控制字符（Cc）：\u200b、\u200c、\u200d、\ufeff、\u00ad、\u202e…都算。
const INVISIBLE_RE = /[\p{Cf}\p{Cc}]/u;

// 只用于「是否含保留词」的比较：去掉空白、标点、符号后再小写比对，
// 这样「管 理 员」「Admin」「ＡＤＭＩＮ」都归一到同一个形态。
const COMPARE_STRIP_RE = /[^\p{L}\p{N}]+/gu;

// 保守集合：只放明确指向平台身份的词，避免误伤「程序员」「客服行业交流」这类正常昵称。
// 注意用"包含"判定，昵称里只要出现就算——"清理管理员"同样会被展示成官方口吻。
const RESERVED_WORDS = [
  '管理员',
  '管理員',
  'admin',
  'administrator',
  'moderator',
  'sysop',
  'root',
  'system',
  '官方',
  '客服',
  '版主',
  '站长',
  '站長',
  '审核员',
  '审核',
];

export function nameForCompare(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .toLowerCase()
    .replace(COMPARE_STRIP_RE, '');
}

// 返回第一条错误文案，没问题返回 null。纯函数，方便单测与复用（例如将来的改名接口）。
export function nameProblem(value) {
  const text = String(value == null ? '' : value).normalize('NFKC');

  if (INVISIBLE_RE.test(text)) return '称呼不能包含零宽或控制字符，请重新输入';

  const trimmed = text.trim().replace(/\s+/g, ' ');
  const length = Array.from(trimmed).length;
  if (length < NAME_MIN_LENGTH || length > NAME_MAX_LENGTH) {
    return `称呼需 ${NAME_MIN_LENGTH}–${NAME_MAX_LENGTH} 个字符`;
  }

  if (findHit(trimmed)) return '称呼包含违规内容，请修改后再提交';

  const flat = nameForCompare(trimmed);
  if (RESERVED_WORDS.some((word) => flat.includes(word))) {
    return '称呼不能使用官方或管理相关字样，请换一个';
  }

  return null;
}

// 注册等写入路径调用：有问题抛 400。返回规整后的称呼（去首尾空白、压缩连续空格）。
export function normalizeName(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ');
}
