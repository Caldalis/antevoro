import type { Lang } from './lang.ts';

export const SKIP_OPTION = '暂时不用';
export const SKIP_OPTION_EN = 'Skip for now';
export const FIXED_OPTIONS: readonly string[] = [SKIP_OPTION];
const LEGACY_FIXED: readonly string[] = ['都不对', '我自己说'];
export const MAX_PLANS = 4;
export const RECOMMEND_MARK = '（推荐）';
export const RECOMMEND_MARK_EN = ' (Recommended)';

export const skipOption = (lang: Lang = 'en'): string => (lang === 'zh' ? SKIP_OPTION : SKIP_OPTION_EN);
export const recommendMark = (lang: Lang = 'en'): string => (lang === 'zh' ? RECOMMEND_MARK : RECOMMEND_MARK_EN);
export const isSkipOption = (label: string): boolean => label === SKIP_OPTION || label === SKIP_OPTION_EN;
export const isFixedOption = (label: string): boolean => isSkipOption(label) || LEGACY_FIXED.includes(label);
export const hasRecommendMark = (label: string): boolean => label.includes(RECOMMEND_MARK) || label.includes(RECOMMEND_MARK_EN);
export const stripRecommendMark = (label: string): string => label.replace(RECOMMEND_MARK, '').replace(RECOMMEND_MARK_EN, '').trim();

export const encodeOption = (label: string, detail?: string | null): string => {
  const d = (detail ?? '').trim();
  return d ? `${label.trim()}\n${d}` : label.trim();
};

export function splitOption(o: string): { label: string; detail: string } {
  const i = o.indexOf('\n');
  return i < 0 ? { label: o.trim(), detail: '' } : { label: o.slice(0, i).trim(), detail: o.slice(i + 1).trim() };
}

export const optionLetter = (k: number): string => (k >= 1 && k <= MAX_PLANS ? String.fromCharCode(64 + k) : String(k));

export function pickIndex(s: string): number | null {
  const t = s.trim().toUpperCase();
  if (/^[A-D]$/.test(t)) return t.charCodeAt(0) - 64;
  return /^\d+$/.test(t) ? Number(t) : null;
}

export function toPick(options: readonly string[], reaction: string): string {
  const r = reaction.toUpperCase();
  if (/^[A-D]$/.test(r)) {
    const k = r.charCodeAt(0) - 64;
    const o = options[k - 1];
    return o !== undefined && !isFixedOption(splitOption(o).label) ? `=${k}` : reaction;
  }
  if (r === 'N') {
    const at = options.findIndex((o) => {
      const l = splitOption(o).label;
      return isSkipOption(l) || l === '都不对';
    });
    return at >= 0 ? `=${at + 1}` : reaction;
  }
  return reaction;
}
