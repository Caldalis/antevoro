// 问题类条目的选项：一个方案一个字符串，第一行是名字，其余是说明；方案按 A、B、C、D 排，末尾固定追加「暂时不用」
export const SKIP_OPTION = '暂时不用';
export const FIXED_OPTIONS: readonly string[] = [SKIP_OPTION];
// 旧的问题末尾是「都不对」「我自己说」，库里已有的照旧认作固定项
const LEGACY_FIXED: readonly string[] = ['都不对', '我自己说'];
export const MAX_PLANS = 4;
export const RECOMMEND_MARK = '（推荐）';

export const isFixedOption = (label: string): boolean => FIXED_OPTIONS.includes(label) || LEGACY_FIXED.includes(label);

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

// 字母 A 到 D 指方案，N 指「暂时不用」，都换成 =编号；对不上的原样返回，由上游拒绝
export function toPick(options: readonly string[], reaction: string): string {
  const r = reaction.toUpperCase();
  if (/^[A-D]$/.test(r)) {
    const k = r.charCodeAt(0) - 64;
    const o = options[k - 1];
    return o !== undefined && !isFixedOption(splitOption(o).label) ? `=${k}` : reaction;
  }
  if (r === 'N') {
    const at = options.findIndex((o) => [SKIP_OPTION, '都不对'].includes(splitOption(o).label));
    return at >= 0 ? `=${at + 1}` : reaction;
  }
  return reaction;
}
