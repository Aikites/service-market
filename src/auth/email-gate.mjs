// src/auth/email-gate.mjs —— 邮箱验证门禁（v38）。
//
// 默认关闭：EMAIL_VERIFY_REQUIRED 未设置或为 0/false/off/no 时不拦截。
// 为什么默认关：线上已有账号不一定都验证过邮箱，直接强制会把真实用户挡在发单/接单之外；
// 先在个人中心完成验证、用 scripts/email-verify-report.mjs 核对未验证名单，再打开开关（docs/runbook.md §2.6）。
//
// 开启后：发单 / 接单要求 emailVerified === true；管理员不受限（后台是运营入口，不是交易参与方）。
// 语义与 REALNAME_REQUIRED / DEPOSIT_REQUIRED 保持同一套写法。

import { HttpError } from './http.mjs';
import { readStore } from './store.mjs';

export function emailVerifyRequired() {
  const raw = process.env.EMAIL_VERIFY_REQUIRED;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

export function assertEmailVerified(userId) {
  if (!emailVerifyRequired()) return;
  const user = readStore().users.find((item) => item.id === userId);
  if (!user) throw new HttpError(401, '未登录');
  if (user.role === 'ADMIN') return;
  if (user.emailVerified === true) return;
  throw new HttpError(403, '请先完成邮箱验证后再发单或接单（登录后在个人中心可重新发送验证邮件）');
}
