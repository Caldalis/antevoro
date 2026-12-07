export type Lang = 'en' | 'zh';
export const DEFAULT_LANG: Lang = 'en';

export function normalizeLang(raw: unknown): Lang {
  if (typeof raw !== 'string') return DEFAULT_LANG;
  const s = raw.trim().toLowerCase();
  if (s === 'zh' || s === 'zh-cn' || s.startsWith('zh-')) return 'zh';
  return 'en';
}

export const pick = <T>(lang: Lang, en: T, zh: T): T => (lang === 'zh' ? zh : en);
