import { useSyncExternalStore } from 'react';

// 外观偏好：壳在启动时读好交过来，这里把它落到页面上（根元素的几个属性），改了之后交回壳去存。
// 可选的值壳那边（shell/prefs.cjs）也有一份，用来核对；两边要一致。

export type ThemeMode = 'system' | 'light' | 'dark';
export type Accent = 'graphite' | 'amber' | 'blue' | 'green' | 'violet' | 'rose';
export type FontSize = 13 | 14 | 15 | 16 | 18;
export type FontFamily = 'system' | 'serif';
export interface Prefs { theme: ThemeMode; accent: Accent; fontSize: FontSize; font: FontFamily; motion: boolean }
export interface Appearance { prefs: Prefs; dark: boolean }

export const DEFAULT_PREFS: Prefs = { theme: 'system', accent: 'graphite', fontSize: 14, font: 'system', motion: true };

export const THEMES: Array<{ value: ThemeMode; label: string }> = [{ value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }];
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
  prefs = { ...prefs, ...patch };
  for (const l of listeners) l();
  // 壳先存下并换好系统主题，再回头改页面：这样"跟随系统"切过去的那一下就是最终的颜色。
  // 以壳核对后存下的为准：它不认的值会退回去，界面跟着退，不会出现"看着改了、重开又变回去"
  try {
    const saved = await window.antevoro.setPrefs(patch);
    dark = saved.dark;
    prefs = { ...prefs, ...saved.prefs };
    for (const l of listeners) l();
  } catch { /* 存不上也照样换，下次启动回到旧值 */ }
  // 整页淡过去，而不是一下子跳过去
  if (motionOn() && 'startViewTransition' in document) document.startViewTransition(paint); else paint();
}

export function usePrefs(): Prefs {
  return useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => prefs);
}
