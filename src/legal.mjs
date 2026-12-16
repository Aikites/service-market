// src/legal.mjs —— 法律文本版本号。
//
// 改 terms.html / privacy.html 的正文时，这里必须同步改：
// 注册时把用户同意的版本号一起落库，日后要追溯「他当时同意的是哪一版」，
// 靠的就是这两个常量。日期部分与页面上的「生效日期」保持一致。

export const TERMS_VERSION = '2026-12-16';
export const PRIVACY_VERSION = '2026-12-16';

// 当前有效的协议版本组，注册接口直接展开到用户记录里。
export function currentLegalVersions() {
  return { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION };
}
