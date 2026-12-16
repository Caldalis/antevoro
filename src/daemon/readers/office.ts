import type { ZipFile } from './zip.ts';
import { attr, count, decodeXml, elements } from './xml.ts';

// docx 与 pptx 的文字：标题层级、列表、表格、批注、修订，幻灯片的标题、正文与备注。样式、图片、公式不管，只给人读得懂的结构
export interface DocText { text: string; stats: Record<string, number> }

const MAX_TABLE_ROWS = 60;
const MAX_COMMENTS = 30;
const MAX_SLIDES = 200;

const isBoundary = (ch: string | undefined): boolean =>
  ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

// 一段里的文字，按出现的顺序；线性扫描避免未闭合标签 ReDoS
function runs(inner: string, tag: 'w:t' | 'a:t'): string {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const brks = tag === 'w:t' ? ['<w:tab', '<w:br'] : ['<a:br'];
  let s = '';
  let pos = 0;
  let noMoreClose = false;
  while (pos < inner.length) {
    const idx = inner.indexOf('<', pos);
    if (idx < 0) break;
    if (inner.startsWith(open, idx) && isBoundary(inner[idx + open.length])) {
      const gt = inner.indexOf('>', idx + open.length);
      if (gt < 0) break;
      if (inner[gt - 1] === '/' || noMoreClose) { pos = gt + 1; continue; }
      const end = inner.indexOf(close, gt + 1);
      if (end < 0) { noMoreClose = true; pos = gt + 1; continue; }
      s += decodeXml(inner.slice(gt + 1, end));
      pos = end + close.length;
      continue;
    }
    let matchedBrk = false;
    for (const b of brks) {
      if (inner.startsWith(b, idx) && isBoundary(inner[idx + b.length])) {
        const gt = inner.indexOf('>', idx + b.length);
        if (gt < 0) { pos = inner.length; matchedBrk = true; break; }
        if (inner[gt - 1] === '/') s += b === '<w:tab' ? '\t' : '\n';
        pos = gt + 1;
        matchedBrk = true;
        break;
      }
    }
    if (!matchedBrk) pos = idx + 1;
  }
  return s;
}

const paras = (xml: string, p: 'w:p' | 'a:p', t: 'w:t' | 'a:t'): string[] => elements(xml, p).map((e) => runs(e.inner, t).trim()).filter(Boolean);

function tableLines(rows: string[][]): string[] {
  const lines = rows.slice(0, MAX_TABLE_ROWS).map((cells) => `| ${cells.join(' | ')} |`);
  if (rows.length > MAX_TABLE_ROWS) lines.push(`（表共 ${rows.length} 行，只列前 ${MAX_TABLE_ROWS} 行）`);
  return lines;
}

function docxPara(inner: string): string {
  const text = runs(inner, 'w:t').trim();
  if (!text) return '';
  const style = attr(/<w:pStyle\s[^>]*>/.exec(inner)?.[0] ?? '', 'w:val') ?? '';
  const h = /^Heading(\d)$/i.exec(style);
  if (h) return `${'#'.repeat(Math.min(6, Number(h[1])))} ${text}`;
  if (/^Title$/i.test(style)) return `# ${text}`;
  return inner.includes('<w:numPr>') ? `- ${text}` : text;
}

export function readDocx(zip: ZipFile): DocText {
  const xml = zip.text('word/document.xml');
  if (xml === null) throw new Error('不是 docx：没有 word/document.xml');
  const out: string[] = [];
  let paragraphs = 0, tables = 0;
  // 表格与正文按先后切分（线性扫描避免未闭合 <w:tbl> 回溯）
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf('<w:tbl', pos);
    const validTbl = start >= 0 && isBoundary(xml[start + 6]);
    const end = validTbl ? xml.indexOf('</w:tbl>', start + 6) : -1;
    if (!validTbl || end < 0) {
      const rest = xml.slice(pos);
      for (const p of elements(rest, 'w:p')) { const line = docxPara(p.inner); if (line) { out.push(line); paragraphs++; } }
      break;
    }
    const before = xml.slice(pos, start);
    for (const p of elements(before, 'w:p')) { const line = docxPara(p.inner); if (line) { out.push(line); paragraphs++; } }
    const tbl = xml.slice(start, end + 8);
    tables++;
    out.push(...tableLines(elements(tbl, 'w:tr').map((r) => elements(r.inner, 'w:tc').map((c) => paras(c.inner, 'w:p', 'w:t').join(' ')))));
    pos = end + 8;
  }
  const comments = elements(zip.text('word/comments.xml') ?? '', 'w:comment');
  if (comments.length) {
    out.push('', '## 批注');
    for (const c of comments.slice(0, MAX_COMMENTS)) out.push(`- [${attr(c.attrs, 'w:author') ?? '?'}] ${paras(c.inner, 'w:p', 'w:t').join(' ')}`);
  }
  return { text: out.join('\n'), stats: { paragraphs, tables, comments: comments.length, insertions: count(xml, /<w:ins\s/g), deletions: count(xml, /<w:del\s/g) } };
}

const slideNo = (n: string): number => Number(/slide(\d+)\.xml$/.exec(n)?.[1] ?? 0);

// 幻灯片的先后以 presentation.xml 为准（用户调过顺序，文件名不跟着变）；读不到就按文件名的数字
function slideOrder(zip: ZipFile): string[] {
  const byNumber = zip.names().filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => slideNo(a) - slideNo(b));
  const pres = zip.text('ppt/presentation.xml'), rels = zip.text('ppt/_rels/presentation.xml.rels');
  if (!pres || !rels) return byNumber;
  const target = new Map(elements(rels, 'Relationship').map((r) => [attr(r.attrs, 'Id'), attr(r.attrs, 'Target')] as const));
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const s of elements(pres, 'p:sldId')) {
    const t = target.get(attr(s.attrs, 'r:id'));
    if (!t) continue;
    const n = t.startsWith('/') ? t.slice(1) : `ppt/${t}`;
    if (!zip.has(n) || seen.has(n)) continue;
    seen.add(n);
    ordered.push(n);
    if (ordered.length >= MAX_SLIDES) break;
  }
  return ordered.length ? ordered : byNumber.slice(0, MAX_SLIDES);
}

function pptxSlide(zip: ZipFile, name: string, no: number): { lines: string[]; notes: boolean } {
  const xml = zip.text(name) ?? '';
  let title = '';
  const body: string[] = [];
  for (const sp of elements(xml, 'p:sp')) {
    const texts = paras(sp.inner, 'a:p', 'a:t');
    if (!texts.length) continue;
    if (!title && /<p:ph\s[^>]*type="(?:title|ctrTitle)"/.test(sp.inner)) title = texts.join(' ');
    else body.push(...texts.map((t) => `- ${t}`));
  }
  body.push(...tableLines(elements(xml, 'a:tr').map((r) => elements(r.inner, 'a:tc').map((c) => paras(c.inner, 'a:p', 'a:t').join(' ')))));
  const lines = [`## 幻灯片 ${no}${title ? `：${title}` : ''}`, ...body];
  // 备注挂在这页的关系文件里，只取备注正文（不要页码、缩略图的占位）
  const rels = zip.text(name.replace('slides/', 'slides/_rels/') + '.rels') ?? '';
  const notesTarget = elements(rels, 'Relationship').map((r) => attr(r.attrs, 'Target')).find((t) => t?.includes('notesSlide'));
  let notes = false;
  if (notesTarget) {
    const nx = zip.text(`ppt/notesSlides/${notesTarget.split('/').pop()}`) ?? '';
    const text = elements(nx, 'p:sp').filter((sp) => /<p:ph\s[^>]*type="body"/.test(sp.inner)).flatMap((sp) => paras(sp.inner, 'a:p', 'a:t')).join(' ');
    if (text) { lines.push(`（备注）${text}`); notes = true; }
  }
  return { lines, notes };
}

export function readPptx(zip: ZipFile): DocText {
  const slides = slideOrder(zip);
  if (!slides.length) throw new Error('不是 pptx：没有幻灯片');
  const out: string[] = [];
  let withNotes = 0;
  slides.forEach((name, i) => {
    const s = pptxSlide(zip, name, i + 1);
    out.push(...s.lines, '');
    if (s.notes) withNotes++;
  });
  return { text: out.join('\n').trim(), stats: { slides: slides.length, withNotes } };
}
