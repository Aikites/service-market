// src/auth/realname.mjs —— 实名认证（v26）。
//
// 口径：
//   - 只做「自填 + 人工审核」：姓名与 18 位身份证号，校验位、出生日期、年龄、省份码都在本地算，
//     不接第三方核验（没接口就不假装核验过）；
//   - **身份证号不落盘**：只存前 3 后 4 的掩码 + HMAC 指纹（用于查重，不可逆）；
//   - 一个身份证号只能绑定一个账号：指纹与其它账号的 PENDING/APPROVED 记录撞上就 409；
//   - 状态机：NONE → PENDING →（管理员）APPROVED / REJECTED；被驳回后可重新提交；
//   - 发单与接单要求 APPROVED。ADMIN 不受限，`REALNAME_REQUIRED=0` 可整体关掉门禁（默认开）。
//
// 为什么门禁在服务层而不是路由层：发单/接单的写入路径只有服务层这套，绕开路由也没别的入口；
// 放在服务层，测试与脚本调用同样受限，不会出现「HTTP 拦了、内部调用放行」的缝。

import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.mjs';
import { mutateStore, readStore } from './store.mjs';
import { readStore as readOrdersStore } from '../orders/store.mjs';
import { notify, NOTIFY_TYPE } from '../notify/service.mjs';
import { verifyRealnameWithProvider } from './realname-provider.mjs';

export const REALNAME_STATUS = Object.freeze({
  NONE: 'NONE',
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
});

export const REALNAME_NAME_MAX = 30;
export const REALNAME_MIN_AGE = 18;

// 省级行政区前两位。身份证号前两位不在这个集合里，基本可以断定是编的。
const PROVINCE_CODES = new Set([
  '11', '12', '13', '14', '15',
  '21', '22', '23',
  '31', '32', '33', '34', '35', '36', '37',
  '41', '42', '43', '44', '45', '46',
  '50', '51', '52', '53', '54',
  '61', '62', '63', '64', '65',
  '71', '81', '82', '91',
]);

const WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CHECK_CODES = '10X98765432';
const ID_RE = /^\d{17}[\dXx]$/;

// 指纹盐：进程内固定，环境变量可换。换盐等于让已存的指纹全部失效（查重会重开），别随便改。
const SALT = (() => {
  const custom = process.env.REALNAME_SALT;
  return typeof custom === 'string' && custom.trim() ? custom.trim() : 'trading-site-realname-v1';
})();

export function realnameRequired() {
  const raw = process.env.REALNAME_REQUIRED;
  if (typeof raw !== 'string' || !raw.trim()) return true; // 默认开：安全默认值
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

function nowIso() {
  return new Date().toISOString();
}

// 姓名：中文（含 ·）、拉丁字母、空格；不允许数字与符号堆叠。
export function normalizeRealName(value) {
  const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new HttpError(400, '请填写真实姓名');
  if (name.length > REALNAME_NAME_MAX) throw new HttpError(400, '姓名过长');
  if (!/^[\u4e00-\u9fa5A-Za-z·\u00b7 ]{2,}$/.test(name)) {
    throw new HttpError(400, '姓名只能包含中文、字母和空格');
  }
  return name;
}

export function idFingerprint(idNumber) {
  return createHmac('sha256', SALT).update(idNumber).digest('hex');
}

export function maskIdNumber(idNumber) {
  const text = String(idNumber || '');
  if (text.length !== 18) return '';
  return `${text.slice(0, 3)}${'*'.repeat(11)}${text.slice(-4)}`;
}

function parseBirth(idNumber) {
  const year = Number(idNumber.slice(6, 10));
  const month = Number(idNumber.slice(10, 12));
  const day = Number(idNumber.slice(12, 14));
  const date = new Date(Date.UTC(year, month - 1, day));
  const valid =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return valid ? { year, month, day } : null;
}

function ageAt({ year, month, day }, today = new Date()) {
  let age = today.getUTCFullYear() - year;
  const beforeBirthday =
    today.getUTCMonth() + 1 < month || (today.getUTCMonth() + 1 === month && today.getUTCDate() < day);
  if (beforeBirthday) age -= 1;
  return age;
}

// 校验身份证号：格式、省份码、出生日期、校验位、年龄。返回解析结果，失败抛 400。
export function parseIdNumber(value) {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!text) throw new HttpError(400, '请填写身份证号');
  if (!ID_RE.test(text)) throw new HttpError(400, '身份证号格式不对（18 位，最后一位可为 X）');
  if (!PROVINCE_CODES.has(text.slice(0, 2))) throw new HttpError(400, '身份证号的省份码不合法');

  const birth = parseBirth(text);
  if (!birth) throw new HttpError(400, '身份证号里的出生日期不合法');

  // 校验位：前 17 位加权求和，模 11 查表。
  let sum = 0;
  for (let index = 0; index < 17; index += 1) {
    sum += Number(text[index]) * WEIGHTS[index];
  }
  if (CHECK_CODES[sum % 11] !== text[17]) throw new HttpError(400, '身份证号校验位不对，请核对');

  const age = ageAt(birth);
  if (age < REALNAME_MIN_AGE) throw new HttpError(400, `需年满 ${REALNAME_MIN_AGE} 周岁才能实名认证`);
  if (age > 120) throw new HttpError(400, '身份证号里的出生日期不合法');

  return { idNumber: text, birth, age };
}

// 对外（本人）：状态与掩码；姓名回显给本人，便于确认填错没有。
export function realnameView(user) {
  const record = user && user.realname;
  if (!record || typeof record !== 'object' || !record.status) {
    return { status: REALNAME_STATUS.NONE, required: realnameRequired() };
  }
  return {
    status: record.status,
    required: realnameRequired(),
    name: typeof record.name === 'string' ? record.name : '',
    idMasked: typeof record.idMasked === 'string' ? record.idMasked : '',
    submittedAt: record.submittedAt || null,
    reviewedAt: record.reviewedAt || null,
    note: typeof record.note === 'string' && record.note ? record.note : null,
    provider: typeof record.provider === 'string' ? record.provider : 'manual',
    providerRequestId: typeof record.providerRequestId === 'string' ? record.providerRequestId : null,
    providerCheckedAt: record.providerCheckedAt || null,
  };
}

export function realnameStatusOf(userId) {
  const user = readStore().users.find((item) => item.id === userId);
  if (!user) return REALNAME_STATUS.NONE;
  const record = user.realname;
  return record && typeof record.status === 'string' ? record.status : REALNAME_STATUS.NONE;
}

// 发单 / 接单门禁。管理员不受限：后台账号是运营入口，不是交易参与方。
export function assertRealnameAllowed(userId) {
  if (!realnameRequired()) return;
  const user = readStore().users.find((item) => item.id === userId);
  if (!user) throw new HttpError(401, '未登录');
  if (user.role === 'ADMIN') return;
  const status = user.realname && user.realname.status;
  if (status === REALNAME_STATUS.APPROVED) return;
  if (status === REALNAME_STATUS.PENDING) {
    throw new HttpError(403, '实名认证正在审核中，通过后才能发单或接单');
  }
  throw new HttpError(403, '发单和接单需要先完成实名认证');
}

// 提交/重新提交。被驳回后允许改资料重交；审核中重复提交视为更新（回到 PENDING 等审）。
export async function submitRealname({ userId, name, idNumber }) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  const cleanName = normalizeRealName(name);
  const parsed = parseIdNumber(idNumber);
  // 第三方核验渠道：默认 manual 不发起外部请求；http 渠道在写库前核验，失败关闭不落库。
  const verification = await verifyRealnameWithProvider({ name: cleanName, idNumber: parsed.idNumber, userId });
  const idHash = idFingerprint(parsed.idNumber);
  const idMasked = maskIdNumber(parsed.idNumber);
  const at = nowIso();

  const updated = await mutateStore((data) => {
    const user = data.users.find((item) => item.id === userId);
    if (!user) throw new HttpError(404, '账号不存在');
    if (user.realname && user.realname.status === REALNAME_STATUS.APPROVED) {
      throw new HttpError(409, '已经完成实名认证，无需重复提交');
    }
    // 一个身份证号只能绑一个账号：已有别的账号用它（待审或已通过）就拒绝，
    // 否则同一人可以开号刷单/互评，实名就白做了。
    const clash = data.users.find(
      (item) =>
        item.id !== userId &&
        item.realname &&
        item.realname.idHash === idHash &&
        (item.realname.status === REALNAME_STATUS.PENDING || item.realname.status === REALNAME_STATUS.APPROVED)
    );
    if (clash) throw new HttpError(409, '该身份证号已被其他账号使用');

    user.realname = {
      status: REALNAME_STATUS.PENDING,
      name: cleanName,
      idMasked,
      idHash,
      submittedAt: at,
      reviewedAt: null,
      reviewedBy: null,
      note: null,
      provider: verification.provider,
      providerRequestId: verification.requestId,
      providerCheckedAt: verification.checkedAt,
    };
    user.updatedAt = at;
    return user;
  });

  return realnameView(updated);
}

// 管理员审核。只处理 PENDING，避免把已通过的单子改来改去。
export async function reviewRealname({ userId, adminId, action, note }) {
  const normalized = typeof action === 'string' ? action.trim().toUpperCase() : '';
  if (normalized !== 'APPROVE' && normalized !== 'REJECT') {
    throw new HttpError(400, 'action 只能是 APPROVE 或 REJECT');
  }
  const reason = typeof note === 'string' ? note.trim().slice(0, 200) : '';
  if (normalized === 'REJECT' && !reason) throw new HttpError(400, '驳回需要填写原因');
  const at = nowIso();

  const updated = await mutateStore((data) => {
    const user = data.users.find((item) => item.id === userId);
    if (!user) throw new HttpError(404, '账号不存在');
    const record = user.realname;
    if (!record || record.status !== REALNAME_STATUS.PENDING) {
      throw new HttpError(409, '该账号没有待审核的实名申请');
    }
    record.status = normalized === 'APPROVE' ? REALNAME_STATUS.APPROVED : REALNAME_STATUS.REJECTED;
    record.reviewedAt = at;
    record.reviewedBy = adminId || null;
    record.note = reason || null;
    user.updatedAt = at;
    return user;
  });

  notify({
    userId: updated.id,
    type: normalized === 'APPROVE' ? NOTIFY_TYPE.REALNAME_APPROVED : NOTIFY_TYPE.REALNAME_REJECTED,
    title: normalized === 'APPROVE' ? '实名认证已通过' : '实名认证未通过',
    body:
      normalized === 'APPROVE'
        ? '现在可以发单和接单了。'
        : reason
          ? `原因：${reason}。请核对后重新提交。`
          : '请核对资料后重新提交。',
    link: '/profile.html#realname',
    mergeKey: 'realname',
  });

  return { user: updated.id, realname: realnameView(updated) };
}

// 后台待审列表：按提交时间正序（先来先审），不带身份证号，只有掩码。
export function listRealnames({ status = REALNAME_STATUS.PENDING, limit = 100, offset = 0 } = {}) {
  const users = readStore().users || [];
  const wanted = String(status || 'ALL').toUpperCase();
  const rows = users
    .filter((user) => {
      const record = user.realname;
      if (!record || !record.status) return false;
      return wanted === 'ALL' ? true : record.status === wanted;
    })
    .map((user) => ({
      userId: user.id,
      email: user.email,
      name: user.name,
      accountStatus: user.status,
      realname: realnameView(user),
    }))
    .sort((a, b) => String(a.realname.submittedAt || '').localeCompare(String(b.realname.submittedAt || '')));
  const total = rows.length;
  const items = rows.slice(offset, offset + limit);
  return { total, items, hasMore: offset + items.length < total };
}

// 未结束的订单状态：有这些单时不允许撤回实名，避免交易进行到一半「查无此人」。
const ACTIVE_ORDER_STATUSES = new Set(['PENDING_DEPOSIT', 'OPEN', 'CLAIMED', 'IN_PROGRESS']);
// 已冻结的违约争议单：订单和聊天要留作举证，当事人的实名信息也应保留到争议处理完毕。
const FROZEN_DISPUTE_STATUSES = new Set(['BUYER_BREACH', 'PROVIDER_BREACH']);

// 用户自助撤回实名同意：清除姓名、证件掩码与指纹，撤回后发单/接单门禁立即重新生效。
// 证件指纹一并清掉，意味着该证件之后可以重新绑定其他账号（同一时间仍只能绑定一个账号）。
export async function withdrawRealname({ userId } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');

  const orders = readOrdersStore().orders || [];
  const hasDisputeOrder = orders.some(
    (order) =>
      FROZEN_DISPUTE_STATUSES.has(order.status) &&
      (order.buyerId === userId || order.providerId === userId)
  );
  if (hasDisputeOrder) {
    throw new HttpError(409, '你有尚未处理完毕的违约争议订单，暂不能撤回实名信息，请联系管理员');
  }
  const hasActiveOrder = orders.some(
    (order) =>
      ACTIVE_ORDER_STATUSES.has(order.status) &&
      (order.buyerId === userId || order.providerId === userId)
  );
  if (hasActiveOrder) {
    throw new HttpError(409, '你有未结束的订单，请先完成或取消后再撤回实名信息');
  }

  const at = nowIso();
  const updated = await mutateStore((data) => {
    const user = data.users.find((item) => item.id === userId);
    if (!user) throw new HttpError(404, '账号不存在');
    const record = user.realname;
    if (!record || !record.status || record.status === REALNAME_STATUS.NONE) {
      throw new HttpError(409, '当前没有可撤回的实名信息');
    }
    user.realname = null;
    user.updatedAt = at;
    return user;
  });

  try {
    await notify({
      userId: updated.id,
      type: NOTIFY_TYPE.REALNAME_WITHDRAWN,
      title: '实名信息已撤回',
      body: '你已撤回实名同意，姓名与证件信息已清除；发单与接单功能同步关闭，如需再次使用请重新提交认证。',
      link: '/profile.html#realname',
      mergeKey: 'realname',
    });
  } catch (error) {
    console.error('[auth] 撤回实名通知发送失败:', error && error.message ? error.message : error);
  }

  return realnameView(updated);
}

// 仅供测试与种子脚本：直接置为已通过（不经过审核队列）。
export async function approveRealnameDirect({ userId, name, idNumber, adminId = null }) {
  const cleanName = normalizeRealName(name);
  const parsed = parseIdNumber(idNumber);
  const at = nowIso();
  await mutateStore((data) => {
    const user = data.users.find((item) => item.id === userId);
    if (!user) throw new HttpError(404, '账号不存在');
    user.realname = {
      status: REALNAME_STATUS.APPROVED,
      name: cleanName,
      idMasked: maskIdNumber(parsed.idNumber),
      idHash: idFingerprint(parsed.idNumber),
      submittedAt: at,
      reviewedAt: at,
      reviewedBy: adminId,
      note: '直接通过',
      provider: 'manual',
      providerRequestId: null,
      providerCheckedAt: null,
    };
    user.updatedAt = at;
    return user;
  });
  return realnameStatusOf(userId);
}

// 定时清理用不到：实名记录跟账号走，账号删了记录自然没了。
export function realnameHashEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
