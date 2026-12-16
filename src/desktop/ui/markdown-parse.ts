export type MarkdownBlock =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'hr' }
  | { kind: 'p'; lines: string[] };

const HR_RE = /^(-{3,}|\*{3,}|_{3,})\s*$/;
const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const UL_RE = /^\s*[-*•·]\s+/;
const OL_RE = /^\s*\d+\.\s+/;
const BLOCK_START_RE = /^(```|#{1,3}\s+\S|>|\s*[-*•·]\s+|\s*\d+\.\s+|\s*(-{3,}|\*{3,}|_{3,})\s*$)/;

export function parseMarkdown(src: string): MarkdownBlock[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    const fence = line.match(/^```(.*)$/);
    if (fence) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) { buf.push(lines[i]!); i++; }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang: (fence[1] ?? '').trim(), code: buf.join('\n') });
      continue;
    }
    if (HR_RE.test(line.trim())) { blocks.push({ kind: 'hr' }); i++; continue; }
    const heading = line.match(HEADING_RE);
    if (heading && heading[2]!.trim()) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() });
      i++;
      continue;
    }
    if (line.startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) { buf.push(lines[i]!.replace(/^>\s?/, '')); i++; }
      blocks.push({ kind: 'quote', lines: buf });
      continue;
    }
    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && UL_RE.test(lines[i]!)) { items.push(lines[i]!.replace(UL_RE, '')); i++; }
      blocks.push({ kind: 'ul', items });
      continue;
    }
    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && OL_RE.test(lines[i]!)) { items.push(lines[i]!.replace(OL_RE, '')); i++; }
      blocks.push({ kind: 'ol', items });
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !BLOCK_START_RE.test(lines[i]!)) {
      buf.push(lines[i]!);
      i++;
    }
    // 兜底消费当前行，保证外层循环严格推进
    if (!buf.length) { buf.push(lines[i]!); i++; }
    blocks.push({ kind: 'p', lines: buf });
  }
  return blocks;
}
