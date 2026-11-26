// 问题类条目的选项：一个方案一个字符串，第一行是名字，其余是说明；方案按 A、B、C、D 排，末尾固定追加「都不对」「我自己说」
export const FIXED_OPTIONS: readonly string[] = ['都不对', '我自己说'];
export const MAX_PLANS = 4;
export const RECOMMEND_MARK = '（推荐）';

export const encodeOption = (label: string, detail?: string | null): string => {
  const d = (detail ?? '').trim();
  return d ? `${label.trim()}\n${d}` : label.trim();
};

export function splitOption(o: string): { label: string; detail: string } {
  const i = o.indexOf('\n');
  return i < 0 ? { label: o.trim(), detail: '' } : { label: o.slice(0, i).trim(), detail: o.slice(i + 1).trim() };
}

// 第 k 个选项（从 1 数）叫 A、B、C、D；超出就用数字
export const optionLetter = (k: number): string => (k >= 1 && k <= MAX_PLANS ? String.fromCharCode(64 + k) : String(k));

// 「B」「b」「2」都指第 2 项
export function pickIndex(s: string): number | null {
  const t = s.trim().toUpperCase();
  if (/^[A-D]$/.test(t)) return t.charCodeAt(0) - 64;
  return /^\d+$/.test(t) ? Number(t) : null;
}
