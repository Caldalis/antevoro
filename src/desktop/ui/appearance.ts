import { useSyncExternalStore } from 'react';
import type { Lang } from '../../shared/lang.ts';
import type { QuitBehavior } from '../api.ts';

// 偏好：语言、退出行为与外观由壳启动时同步读好交过来，这里落到页面根属性上，改动即时生效并交回壳落盘。

export type { Lang, QuitBehavior };
export type ThemeMode = 'system' | 'light' | 'dark';
export type Palette = 'classic' | 'paper' | 'slate' | 'sage' | 'ink';
export type Accent = 'graphite' | 'amber' | 'blue' | 'green' | 'violet' | 'rose';
export type FontSize = 13 | 14 | 15 | 16 | 18;
export type FontFamily = 'system' | 'serif';
export interface Prefs { language: Lang; theme: ThemeMode; palette: Palette; accent: Accent; fontSize: FontSize; font: FontFamily; motion: boolean; quitBehavior: QuitBehavior }
export interface Appearance { prefs: Prefs; dark: boolean }

export const VISUAL_DEFAULTS: Omit<Prefs, 'language' | 'quitBehavior'> = { theme: 'system', palette: 'classic', accent: 'graphite', fontSize: 14, font: 'system', motion: true };
export const DEFAULT_PREFS: Prefs = { language: 'en', quitBehavior: 'ask', ...VISUAL_DEFAULTS };
export const QUIT_BEHAVIOR_VALUES: QuitBehavior[] = ['ask', 'ui', 'all'];

export const THEME_VALUES: ThemeMode[] = ['system', 'light', 'dark'];
export const PALETTE_VALUES: Palette[] = ['classic', 'paper', 'slate', 'sage', 'ink'];
export const ACCENT_VALUES: Accent[] = ['graphite', 'amber', 'blue', 'green', 'violet', 'rose'];
export const FONT_SIZE_VALUES: FontSize[] = [13, 14, 15, 16, 18];
export const FONT_VALUES: FontFamily[] = ['system', 'serif'];

const media = window.matchMedia('(prefers-color-scheme: dark)');
const forced = new URLSearchParams(window.location.search).get('theme');   // 截图时用：?theme=dark
const boot = window.antevoro.appearance;
let prefs: Prefs = { ...DEFAULT_PREFS, ...boot?.prefs };
let dark = boot?.dark ?? media.matches;
const listeners = new Set<() => void>();
const langSyncListeners = new Set<() => void>();

// 正文 14px 对应根字号 16px；其余尺寸都按 rem 写，所以调字号是整体按比例变
function paint(): void {
  const root = document.documentElement;
  root.lang = prefs.language === 'zh' ? 'zh-CN' : 'en';
  root.dataset.theme = forced === 'light' || forced === 'dark' ? forced : dark ? 'dark' : 'light';
  root.dataset.palette = prefs.palette;
  root.dataset.accent = prefs.accent;
  root.dataset.font = prefs.font;
  root.dataset.motion = prefs.motion ? 'on' : 'off';
  root.style.fontSize = `${(prefs.fontSize / 14) * 16}px`;
}
paint();

media.addEventListener('change', () => { dark = media.matches; paint(); });
window.antevoro.onPrefsChange?.((next) => {
  if (!next || typeof next !== 'object') return;
  dark = next.dark ?? dark;
  prefs = { ...DEFAULT_PREFS, ...prefs, ...next.prefs };
  paint();
  for (const l of listeners) l();
});

export const getLang = (): Lang => prefs.language;
export const motionOn = (): boolean => prefs.motion && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
export const onLanguageSynced = (fn: () => void): (() => void) => {
  langSyncListeners.add(fn);
  return () => { langSyncListeners.delete(fn); };
};

export async function setPrefs(patch: Partial<Prefs>): Promise<void> {
  const prevDark = dark;
  const prevLang = prefs.language;
  prefs = { ...prefs, ...patch };
  if (patch.theme === 'light') dark = false;
  else if (patch.theme === 'dark') dark = true;
  else if (patch.theme === 'system') dark = media.matches;
  for (const l of listeners) l();
  const smooth = ('theme' in patch && dark !== prevDark) || 'palette' in patch || 'font' in patch;
  if (smooth && motionOn() && 'startViewTransition' in document) document.startViewTransition(paint); else paint();
  const langChanged = prefs.language !== prevLang;
  try {
    const saved = await window.antevoro.setPrefs(patch);
    const changed = saved.dark !== dark || JSON.stringify(saved.prefs) !== JSON.stringify(prefs);
    dark = saved.dark;
    prefs = { ...prefs, ...saved.prefs };
    if (changed) { for (const l of listeners) l(); paint(); }
  } catch { /* 存不上也照样换，下次启动回到旧值 */ }
  if (langChanged) {
    for (const fn of langSyncListeners) fn();
  }
}

export function usePrefs(): Prefs {
  return useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => prefs);
}
