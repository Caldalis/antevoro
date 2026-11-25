import type { ZipFile } from './zip.ts';
import { attr, count, decodeXml, elements } from './xml.ts';

// docx 与 pptx 的文字：标题层级、列表、表格、批注、修订，幻灯片的标题、正文与备注。样式、图片、公式不管，只给人读得懂的结构
export interface DocText { text: string; stats: Record<string, number> }

const MAX_TABLE_ROWS = 60;
const MAX_COMMENTS = 30;

// 一段里的文字，按出现的顺序；Word 的制表与换行也还原
function runs(inner: string, tag: 'w:t' | 'a:t'): string {
  const brk = tag === 'w:t' ? 'w:tab|w:br' : 'a:br';
  let s = '';
  for (const m of inner.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>|<(${brk})(?:\\s[^>]*)?/>`, 'g'))) {
    s += m[1] !== undefined ? decodeXml(m[1]) : m[2] === 'w:tab' ? '\t' : '\n';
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
  // 表格单独拆出来（奇数位），正文段落和表格按原来的先后排
  xml.split(/(<w:tbl>[\s\S]*?<\/w:tbl>)/).forEach((chunk, i) => {
    if (i % 2) {
      tables++;
      out.push(...tableLines(elements(chunk, 'w:tr').map((r) => elements(r.inner, 'w:tc').map((c) => paras(c.inner, 'w:p', 'w:t').join(' ')))));
      return;
    }
    for (const p of elements(chunk, 'w:p')) { const line = docxPara(p.inner); if (line) { out.push(line); paragraphs++; } }
  });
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
  const ordered = elements(pres, 'p:sldId')
    .map((s) => target.get(attr(s.attrs, 'r:id')))
    .filter((t): t is string => !!t)
    .map((t) => (t.startsWith('/') ? t.slice(1) : `ppt/${t}`))
    .filter((n) => zip.has(n));
  return ordered.length ? ordered : byNumber;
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
