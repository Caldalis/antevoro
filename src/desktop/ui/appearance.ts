import { useSyncExternalStore } from 'react';

// 外观偏好：壳在启动时读好交过来，这里把它落到页面上（根元素的几个属性），改了之后交回壳去存。
// 可选的值壳那边（shell/prefs.cjs）也有一份，用来核对；两边要一致。

export type ThemeMode = 'system' | 'light' | 'dark';
export type Palette = 'classic' | 'paper' | 'slate' | 'sage' | 'ink';
export type Accent = 'graphite' | 'amber' | 'blue' | 'green' | 'violet' | 'rose';
export type FontSize = 13 | 14 | 15 | 16 | 18;
export type FontFamily = 'system' | 'serif';
export interface Prefs { theme: ThemeMode; palette: Palette; accent: Accent; fontSize: FontSize; font: FontFamily; motion: boolean }
export interface Appearance { prefs: Prefs; dark: boolean }

export const DEFAULT_PREFS: Prefs = { theme: 'system', palette: 'classic', accent: 'graphite', fontSize: 14, font: 'system', motion: true };

export const THEMES: Array<{ value: ThemeMode; label: string }> = [{ value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }];
export const PALETTES: Array<{ value: Palette; label: string; desc: string }> = [
  { value: 'classic', label: '清透', desc: '默认中性灰白' },
  { value: 'paper', label: '暖纸', desc: '柔和微暖纸色' },
  { value: 'slate', label: '雾蓝', desc: '清冷蓝灰质感' },
  { value: 'sage', label: '浅苔', desc: '淡雅护眼青灰' },
  { value: 'ink', label: '纯墨', desc: '高对比极简黑白' },
];
export const ACCENTS: Array<{ value: Accent; label: string }> = [{ value: 'graphite', label: '石墨' }, { value: 'amber', label: '琥珀' }, { value: 'blue', label: '蓝' }, { value: 'green', label: '绿' }, { value: 'violet', label: '紫' }, { value: 'rose', label: '玫红' }];
export const FONT_SIZES: Array<{ value: FontSize; label: string }> = [{ value: 13, label: '小' }, { value: 14, label: '标准' }, { value: 15, label: '大' }, { value: 16, label: '较大' }, { value: 18, label: '特大' }];
export const FONTS: Array<{ value: FontFamily; label: string }> = [{ value: 'system', label: '系统默认' }, { value: 'serif', label: '衬线' }];

const media = window.matchMedia('(prefers-color-scheme: dark)');
const forced = new URLSearchParams(window.location.search).get('theme');   // 截图时用：?theme=dark
const boot = window.antevoro.appearance;
let prefs: Prefs = { ...DEFAULT_PREFS, ...boot?.prefs };
let dark = boot?.dark ?? media.matches;
const listeners = new Set<() => void>();

// 正文 14px 对应根字号 16px；其余尺寸都按 rem 写，所以调字号是整体按比例变
function paint(): void {
  const root = document.documentElement;
  root.dataset.theme = forced === 'light' || forced === 'dark' ? forced : dark ? 'dark' : 'light';
  root.dataset.palette = prefs.palette;
  root.dataset.accent = prefs.accent;
  root.dataset.font = prefs.font;
  root.dataset.motion = prefs.motion ? 'on' : 'off';
  root.style.fontSize = `${(prefs.fontSize / 14) * 16}px`;
}
paint();

// 跟随系统时，系统换了主题这里跟着换
media.addEventListener('change', () => { dark = media.matches; paint(); });

export const motionOn = (): boolean => prefs.motion && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export async function setPrefs(patch: Partial<Prefs>): Promise<void> {
  const prevDark = dark;
  prefs = { ...prefs, ...patch };
  if (patch.theme === 'light') dark = false;
  else if (patch.theme === 'dark') dark = true;
  else if (patch.theme === 'system') dark = media.matches;
  for (const l of listeners) l();
  const smooth = ('theme' in patch && dark !== prevDark) || 'palette' in patch || 'font' in patch;
  if (smooth && motionOn() && 'startViewTransition' in document) document.startViewTransition(paint); else paint();
  // 异步同步给壳落盘；若壳修正了不合法值再回滚对齐，保证点下去零延迟
  try {
    const saved = await window.antevoro.setPrefs(patch);
    const changed = saved.dark !== dark || JSON.stringify(saved.prefs) !== JSON.stringify(prefs);
    dark = saved.dark;
    prefs = { ...prefs, ...saved.prefs };
    if (changed) { for (const l of listeners) l(); paint(); }
  } catch { /* 存不上也照样换，下次启动回到旧值 */ }
}

export function usePrefs(): Prefs {
  return useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => prefs);
}
