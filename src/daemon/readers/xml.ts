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

const isTagBoundary = (ch: string | undefined): boolean =>
  ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

// 某个标签的全部元素：线性扫描避免未闭合标签退化为 O(N^2)
export function elements(xml: string, tag: string): Array<{ attrs: string; inner: string }> {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const out: Array<{ attrs: string; inner: string }> = [];
  let pos = 0;
  let noMoreClose = false;
  while (pos < xml.length) {
    const idx = xml.indexOf(open, pos);
    if (idx < 0) break;
    const after = idx + open.length;
    if (!isTagBoundary(xml[after])) { pos = after; continue; }
    const gt = xml.indexOf('>', after);
    if (gt < 0) break;
    if (xml[gt - 1] === '/') {
      const attrs = xml.slice(after, gt - 1);
      if (!attrs || /^\s/.test(attrs)) out.push({ attrs, inner: '' });
      pos = gt + 1;
      continue;
    }
    if (noMoreClose) { pos = gt + 1; continue; }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) { noMoreClose = true; pos = gt + 1; continue; }
    out.push({ attrs: xml.slice(after, gt), inner: xml.slice(gt + 1, end) });
    pos = end + close.length;
  }
  return out;
}

export function stripElement(xml: string, tag: string): string {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let pos = 0;
  let out = '';
  while (pos < xml.length) {
    const idx = xml.indexOf(open, pos);
    if (idx < 0) { out += xml.slice(pos); break; }
    const after = idx + open.length;
    if (!isTagBoundary(xml[after])) { out += xml.slice(pos, after); pos = after; continue; }
    const gt = xml.indexOf('>', after);
    if (gt < 0) { out += xml.slice(pos); break; }
    if (xml[gt - 1] === '/') { out += xml.slice(pos, idx); pos = gt + 1; continue; }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) { out += xml.slice(pos); break; }
    out += xml.slice(pos, idx);
    pos = end + close.length;
  }
  return out;
}

export function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${esc(name)}="([^"]*)"`).exec(attrs);
  return m ? decodeXml(m[1]!) : null;
}

export const count = (xml: string, re: RegExp): number => (xml.match(re) ?? []).length;
