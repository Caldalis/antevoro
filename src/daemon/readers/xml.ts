// 办公文件里的 XML 只取文字：不引 XML 库，按标签切。同名标签嵌套（表格套表格、文本框套段落）不处理，读到的是外层
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try { return String.fromCodePoint(code); } catch { return m; }
  });
}

// 某个标签的全部元素：属性串与内部文本；自闭合的内部是空串
export function elements(xml: string, tag: string): Array<{ attrs: string; inner: string }> {
  const t = esc(tag);
  const out: Array<{ attrs: string; inner: string }> = [];
  for (const m of xml.matchAll(new RegExp(`<${t}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${t}>)`, 'g'))) out.push({ attrs: m[1] ?? '', inner: m[2] ?? '' });
  return out;
}

export function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${esc(name)}="([^"]*)"`).exec(attrs);
  return m ? decodeXml(m[1]!) : null;
}

export const count = (xml: string, re: RegExp): number => (xml.match(re) ?? []).length;
