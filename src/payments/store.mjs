// src/payments/store.mjs —— 保证金支付流水（data/payments.json）。
//
// 与其它模块同一套存储约定：
//   - 默认 data/payments.json，可用 PAYMENTS_DATA_FILE 覆盖（测试必须用临时文件）；
//   - 目录不存在时创建；tmp + rename 原子替换；文件权限尽量 0o600（Windows 忽略）；
//   - 同进程写操作用 Promise 队列串行，避免并发写坏 JSON；
//   - 只读读取走解析缓存，写路径不走缓存。
//
// 一条记录 = 一次保证金缴纳：谁（userId）、为哪一单（orderId）、什么角色（BUYER/PROVIDER）、
// 多少钱（amountCents）、当前状态（PENDING/PAID/REFUNDED/FORFEITED/EXPIRED）。
// 状态机只允许：PENDING -> PAID -> REFUNDED / FORFEITED，PENDING -> EXPIRED。
// 默认 demo 渠道 PAID 由「支付完成」按钮写入；v41 起支持 sandbox 渠道，PAID 由验签回调写入。
//
// v42 起退款分两层：
//   - status=REFUNDED 是业务口径（订单判定应退，订单侧快照镜像它，口径不变）；
//   - refund 子对象是渠道资金口径（仅 gateway 渠道有）：status=PENDING/SUCCESS/FAILED，
//     no 即我方退款单号（= 渠道 out_refund_no，幂等键），由 refund-worker 推进；
//     FAILED 且 manual=true 表示自动重试已放弃，等人工处理。
// provider/gatewayTradeNo/checkoutUrl/notifyHash/refundNo 为网关字段，老流水缺省按 demo 处理。

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';
import { PAYMENT_PROVIDERS } from './gateway.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/payments.json';
export const PAYMENTS_VERSION = 1;
export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'REFUNDED', 'FORFEITED', 'EXPIRED'];
export const REFUND_STATUSES = ['PENDING', 'SUCCESS', 'FAILED'];
const ROLES = ['BUYER', 'PROVIDER'];

function normalizeRefund(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const status = REFUND_STATUSES.includes(raw.status) ? raw.status : null;
  const no = typeof raw.no === 'string' && /^rf_[A-Za-z0-9_]{1,60}$/.test(raw.no) ? raw.no : null;
  if (!status || !no) return null;
  const attempts = Number(raw.attempts);
  const queries = Number(raw.queries);
  return {
    status,
    no,
    requestedAt: timeText(raw.requestedAt),
    succeededAt: timeText(raw.succeededAt),
    channelRefundNo:
      typeof raw.channelRefundNo === 'string' && raw.channelRefundNo ? raw.channelRefundNo.slice(0, 80) : null,
    attempts: Number.isSafeInteger(attempts) && attempts >= 0 ? attempts : 0,
    queries: Number.isSafeInteger(queries) && queries >= 0 ? queries : 0,
    lastAttemptAt: timeText(raw.lastAttemptAt),
    nextTryAt: timeText(raw.nextTryAt),
    error: typeof raw.error === 'string' && raw.error ? raw.error.slice(0, 200) : null,
    manual: raw.manual === true,
    notifyHash: typeof raw.notifyHash === 'string' && raw.notifyHash ? raw.notifyHash.slice(0, 64) : null,
  };
}

export function paymentsFilePath() {
  const custom = process.env.PAYMENTS_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function newPaymentId() {
  return `pay_${randomBytes(9).toString('base64url')}`;
}

export function emptyStore() {
  return { version: PAYMENTS_VERSION, payments: [] };
}

function timeText(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function normalizePayment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || typeof raw.orderId !== 'string' || typeof raw.userId !== 'string') {
    return null;
  }
  const role = ROLES.includes(raw.role) ? raw.role : null;
  const status = PAYMENT_STATUSES.includes(raw.status) ? raw.status : null;
  if (!role || !status) return null;
  const amountCents = Number(raw.amountCents);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return null;
  const provider = PAYMENT_PROVIDERS.includes(raw.provider) ? raw.provider : 'demo';
  const refund = normalizeRefund(raw.refund);
  return {
    id: raw.id,
    orderId: raw.orderId,
    userId: raw.userId,
    role,
    amountCents,
    status,
    provider,
    gatewayTradeNo: typeof raw.gatewayTradeNo === 'string' && raw.gatewayTradeNo ? raw.gatewayTradeNo : null,
    checkoutUrl: typeof raw.checkoutUrl === 'string' && raw.checkoutUrl ? raw.checkoutUrl : null,
    notifyHash: typeof raw.notifyHash === 'string' && raw.notifyHash ? raw.notifyHash : null,
    refund,
    refundNo: refund ? refund.no : typeof raw.refundNo === 'string' && raw.refundNo ? raw.refundNo : null,
    method: typeof raw.method === 'string' ? raw.method : null,
    createdAt: timeText(raw.createdAt) || new Date(0).toISOString(),
    updatedAt: timeText(raw.updatedAt) || null,
    expiresAt: timeText(raw.expiresAt) || null,
    paidAt: timeText(raw.paidAt) || null,
    refundedAt: timeText(raw.refundedAt) || null,
    forfeitedAt: timeText(raw.forfeitedAt) || null,
    settleReason: typeof raw.settleReason === 'string' ? raw.settleReason : null,
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    version: PAYMENTS_VERSION,
    payments: Array.isArray(data.payments) ? data.payments.map(normalizePayment).filter(Boolean) : [],
  };
}

function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();
  const content = readFileSync(file, 'utf8');
  if (!content.trim()) return emptyStore();
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DataError('保证金');
  }
  return normalizeStore(parsed);
}

export function readStore() {
  return readCached(paymentsFilePath(), parseStoreFile);
}

export function writeStore(data) {
  const file = paymentsFilePath();
  mkdirSync(dirname(file), { recursive: true });
  const payload = normalizeStore(data);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上 chmod 可能无效，忽略 */
  }
  renameSync(tmp, file);
  forget(file);
  return payload;
}

let writeQueue = Promise.resolve();

export function mutateStore(mutator) {
  const task = writeQueue.then(async () => {
    const data = parseStoreFile(paymentsFilePath());
    const result = await mutator(data);
    writeStore(data);
    return result;
  });
  writeQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}
