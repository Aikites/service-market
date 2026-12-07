// src/profile/themes.mjs —— 主页预设主题（装扮用）。
//
// 口径：
//   - 主题都是深色系，和站点整体一致；每个主题给一组渐变三色 + 一个强调色；
//   - id 与 name 是稳定契约：存进 data/profiles.json 的是 id，改 id 等于让老装扮失效；
//   - 没有自定义装扮的账号按 userId 稳定散列到某个主题，这样每个主页天生有区别，
//     又不需要用户先做任何操作（QQ 的默认皮肤也是给每个人都不同的）。

export const THEMES = [
  { id: 'midnight', name: '深夜蓝', accent: '#38bdf8', colors: ['#0a1020', '#132743', '#1e3f6b'] },
  { id: 'ocean', name: '深海', accent: '#2dd4bf', colors: ['#04222b', '#0d3f4c', '#1a6b6b'] },
  { id: 'forest', name: '森野', accent: '#34d399', colors: ['#071a14', '#0f3529', '#1d5c46'] },
  { id: 'violet', name: '星河', accent: '#a78bfa', colors: ['#140b26', '#2b1266', '#4c2a9e'] },
  { id: 'sunset', name: '晚霞', accent: '#fb923c', colors: ['#26101c', '#6b2416', '#b45309'] },
  { id: 'rose', name: '樱粉', accent: '#f472b6', colors: ['#2a0f1c', '#6d1b3d', '#a72d63'] },
  { id: 'graphite', name: '石墨', accent: '#94a3b8', colors: ['#0e1116', '#1b222c', '#333d4b'] },
  { id: 'sand', name: '暮沙', accent: '#facc15', colors: ['#1c1710', '#3d301c', '#6b5327'] },
];

export const CUSTOM_THEME = 'CUSTOM';

const BY_ID = new Map(THEMES.map((theme) => [theme.id, theme]));

export function themeById(id) {
  return BY_ID.get(id) || null;
}

export function themeIds() {
  return THEMES.map((theme) => theme.id);
}

// 稳定散列：同样的 userId 每次都落到同一个默认主题，重启/换机器都不变。
export function defaultThemeFor(userId) {
  const text = typeof userId === 'string' ? userId : '';
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return THEMES[hash % THEMES.length];
}
