// src/profile/store.mjs —— 主页装扮（data/profiles.json）。
//
// 一条记录 = 一个账号的「主页皮肤 + 个性签名 + 头像 + 背景图」。
// 只存用户主动设置过的值；没设置的账号在这里没有记录，读的时候按默认皮肤兜底。
//
// 与其它 store 同一套：tmp + rename 原子写、进程内写队列串行、0o600。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from '../storage/data-error.mjs';
import { forget, readCached } from '../storage/read-cache.mjs';
import { CUSTOM_THEME, themeById } from './themes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FILE = 'data/profiles.json';
export const PROFILE_VERSION = 1;

export const ALIGNS = ['top', 'center', 'bottom'];
export const BIO_MAX = 60;
export const BLUR_MAX = 20;
export const OVERLAY_MAX = 0.8;

export function profilesFilePath() {
  const custom = process.env.PROFILES_DATA_FILE;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_FILE);
}

export function emptyStore() {
  return { version: PROFILE_VERSION, profiles: [] };
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function urlOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

// 读盘归一化：字段类型不对就退回默认，不让一条脏记录把整页渲染打崩。
function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.userId !== 'string' || !raw.userId) return null;

  const theme = raw.theme === CUSTOM_THEME || themeById(raw.theme) ? raw.theme : 'midnight';
  const accent = /^#[0-9a-f]{6}$/i.test(text(raw.accent)) ? text(raw.accent).toLowerCase() : null;
  const blur = Number.isFinite(raw.blur) ? Math.min(Math.max(Math.round(raw.blur), 0), BLUR_MAX) : 0;
  const overlay = Number.isFinite(raw.overlay)
    ? Math.min(Math.max(Math.round(raw.overlay * 100) / 100, 0), OVERLAY_MAX)
    : 0.35;

  return {
    userId: raw.userId,
    bio: text(raw.bio).slice(0, BIO_MAX),
    avatarUrl: urlOrNull(raw.avatarUrl),
    coverUrl: urlOrNull(raw.coverUrl),
    theme,
    accent,
    blur,
    overlay,
    align: ALIGNS.includes(raw.align) ? raw.align : 'center',
    updatedAt: text(raw.updatedAt, new Date(0).toISOString()),
  };
}

function normalizeStore(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const rows = Array.isArray(data.profiles) ? data.profiles.map(normalizeProfile).filter(Boolean) : [];
  // 一个账号只能有一条：并发保存理论上可能写出两条，读时保留最后更新的那条。
  const byUser = new Map();
  for (const row of rows) {
    const previous = byUser.get(row.userId);
    if (!previous || String(row.updatedAt) >= String(previous.updatedAt)) byUser.set(row.userId, row);
  }
  return { version: PROFILE_VERSION, profiles: Array.from(byUser.values()) };
}

export function readStore() {
  return readCached(profilesFilePath(), parseStoreFile);
}

function parseStoreFile(file) {
  if (!existsSync(file)) return emptyStore();
  const content = readFileSync(file, 'utf8');
  if (!content.trim()) return emptyStore();

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DataError('主页装扮');
  }
  return normalizeStore(parsed);
}

export function writeStore(data) {
  const file = profilesFilePath();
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
    const data = parseStoreFile(profilesFilePath());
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
