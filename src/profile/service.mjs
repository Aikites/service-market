// src/profile/service.mjs —— 主页装扮业务逻辑（不碰 HTTP，只抛 HttpError）。
//
// 设计口径：
//   - 没设置过装扮的账号也有一份「默认外观」：主题按 userId 稳定散列，签名与背景为空；
//   - 保存是整份覆盖（PUT），客户端每次提交完整外观，服务端逐字段校验；
//   - 背景图与头像只能引用自己上传的 /uploads/ 文件（防止拿别人的图当自己的主页门面）；
//   - 换图/清图后回收旧文件：先落盘再扫引用，扫描失败就放弃回收，不影响保存结果；
//   - 自定义背景 = theme:CUSTOM + coverUrl；预设主题时 coverUrl 一律清空，避免出现
//     「选了预设但背景还是旧图」的歧义状态。

import { HttpError } from '../auth/http.mjs';
import { reclaimUploads } from '../uploads/reclaim.mjs';
import { imageExists } from '../uploads/service.mjs';
import { ALIGNS, BIO_MAX, BLUR_MAX, OVERLAY_MAX, mutateStore, readStore } from './store.mjs';
import { CUSTOM_THEME, THEMES, defaultThemeFor, themeById } from './themes.mjs';

const ACCENT_RE = /^#[0-9a-f]{6}$/i;

function nowIso() {
  return new Date().toISOString();
}

function assertUserId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, '用户 id 不合法');
  return id;
}

export function defaultAppearance(userId) {
  const theme = defaultThemeFor(userId);
  return {
    theme: theme.id,
    accent: theme.accent,
    coverUrl: null,
    avatarUrl: null,
    blur: 0,
    overlay: 0.35,
    align: 'center',
    bio: '',
    customized: false,
  };
}

function recordOf(userId) {
  return readStore().profiles.find((row) => row.userId === userId) || null;
}

function withDefaults(row, userId) {
  const base = defaultAppearance(userId);
  const preset = themeById(row.theme);
  return {
    theme: row.theme,
    // 自定义主题没有预设色，沿用默认主题的强调色，保证旧记录也不会渲染成无色。
    accent: ACCENT_RE.test(row.accent || '') ? row.accent : preset ? preset.accent : base.accent,
    coverUrl: row.coverUrl,
    avatarUrl: row.avatarUrl,
    blur: row.blur,
    overlay: row.overlay,
    align: row.align,
    bio: row.bio,
    customized: true,
    updatedAt: row.updatedAt,
  };
}

export function appearanceOf(userId) {
  const id = assertUserId(userId);
  const row = recordOf(id);
  return row ? withDefaults(row, id) : defaultAppearance(id);
}

// 公开投影：别人的主页也要能渲染同一套装扮，但不需要暴露 customized/updatedAt 这类内部状态。
export function publicAppearanceOf(userId) {
  const appearance = appearanceOf(userId);
  const preset = themeById(appearance.theme);
  return {
    theme: appearance.theme,
    // 渐变色随外观一起下发：主页在未登录时也要画封面，不能指望前端另拉一份主题表。
    colors: preset ? preset.colors : null,
    accent: appearance.accent,
    coverUrl: appearance.coverUrl,
    avatarUrl: appearance.avatarUrl,
    blur: appearance.blur,
    overlay: appearance.overlay,
    align: appearance.align,
    bio: appearance.bio,
    customized: appearance.customized,
  };
}

export function appearanceCatalog() {
  return {
    themes: THEMES,
    customTheme: CUSTOM_THEME,
    limits: { bioMax: BIO_MAX, blurMax: BLUR_MAX, overlayMax: OVERLAY_MAX, aligns: ALIGNS },
  };
}

function parseBio(raw, current) {
  if (raw === undefined) return current;
  if (raw === null) return '';
  if (typeof raw !== 'string') throw new HttpError(400, '签名必须是文字');
  // 控制字符、换行、连续空白先压平：主页上是一行签名，不接受多行排版。
  const flat = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (Array.from(flat).length > BIO_MAX) throw new HttpError(400, `签名最多 ${BIO_MAX} 个字`);
  return flat;
}

function parseNumber(raw, { label, min, max, integer, current }) {
  if (raw === undefined) return current;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new HttpError(400, `${label}必须是数字`);
  const value = integer ? Math.round(raw) : Math.round(raw * 100) / 100;
  if (value < min || value > max) throw new HttpError(400, `${label}需要在 ${min}–${max} 之间`);
  return value;
}

function parseAlign(raw, current) {
  if (raw === undefined) return current;
  if (!ALIGNS.includes(raw)) throw new HttpError(400, `对齐方式只能是 ${ALIGNS.join(' / ')}`);
  return raw;
}

// 图片字段：undefined 表示「不改」，null 表示「清空」，字符串必须是本账号上传的文件。
function parseAsset(raw, { label, current, userId }) {
  if (raw === undefined) return current;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new HttpError(400, `${label}格式不对`);
  const url = raw.trim();
  if (!imageExists(url, { forUser: userId })) throw new HttpError(400, `${label}不存在，或者不是你上传的图片`);
  return url;
}

export async function updateAppearance({ userId, body } = {}) {
  const id = assertUserId(userId);
  const payload = body && typeof body === 'object' ? body : {};
  const current = appearanceOf(id);

  const theme = payload.theme === undefined ? current.theme : String(payload.theme);
  if (theme !== CUSTOM_THEME && !themeById(theme)) throw new HttpError(400, '主题不存在');

  let coverUrl = parseAsset(payload.coverUrl, { label: '背景图', current: current.coverUrl, userId: id });
  if (theme !== CUSTOM_THEME) {
    coverUrl = null;
  } else if (!coverUrl) {
    throw new HttpError(400, '自定义背景需要先上传一张背景图');
  }

  const avatarUrl = parseAsset(payload.avatarUrl, { label: '头像', current: current.avatarUrl, userId: id });
  const preset = themeById(theme);

  let accent;
  if (payload.accent !== undefined) {
    if (typeof payload.accent !== 'string' || !ACCENT_RE.test(payload.accent)) {
      throw new HttpError(400, '强调色需要是 #RRGGBB 格式');
    }
    accent = payload.accent.toLowerCase();
  } else if (preset) {
    // 换预设主题时强调色跟着主题走，否则「选了深海还是原来那片蓝」很别扭。
    accent = preset.accent;
  } else {
    accent = current.accent;
  }

  const next = {
    userId: id,
    bio: parseBio(payload.bio, current.bio),
    avatarUrl,
    coverUrl,
    theme,
    accent,
    blur: parseNumber(payload.blur, { label: '背景模糊', min: 0, max: BLUR_MAX, integer: true, current: current.blur }),
    overlay: parseNumber(payload.overlay, { label: '背景遮罩', min: 0, max: OVERLAY_MAX, integer: false, current: current.overlay }),
    align: parseAlign(payload.align, current.align),
    updatedAt: nowIso(),
  };

  await mutateStore((store) => {
    const index = store.profiles.findIndex((row) => row.userId === id);
    if (index >= 0) store.profiles[index] = next;
    else store.profiles.push(next);
    return next;
  });

  // 旧图只有在确实被替换/清空时才回收；回收失败不影响本次保存（GC 会在 24 小时后兜底）。
  const stale = [];
  if (current.coverUrl && current.coverUrl !== coverUrl) stale.push(current.coverUrl);
  if (current.avatarUrl && current.avatarUrl !== avatarUrl) stale.push(current.avatarUrl);
  if (stale.length) reclaimUploads(stale);

  return appearanceOf(id);
}

export async function resetAppearance({ userId } = {}) {
  const id = assertUserId(userId);
  const current = appearanceOf(id);
  if (!current.customized) return appearanceOf(id);

  await mutateStore((store) => {
    const index = store.profiles.findIndex((row) => row.userId === id);
    if (index >= 0) store.profiles.splice(index, 1);
    return true;
  });

  const stale = [current.coverUrl, current.avatarUrl].filter(Boolean);
  if (stale.length) reclaimUploads(stale);

  return appearanceOf(id);
}
