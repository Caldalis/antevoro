import type { ZipFile } from './zip.ts';
import type { DocText } from './office.ts';
import { attr, decodeXml, elements, stripElement } from './xml.ts';

// xlsx：每个工作表给出最大范围和前几十行的值，公式（带算出的值）与错误值单列，让人看得出表的结构和毛病。样式、图表、条件格式不管
const MAX_ROWS = 50;
const MAX_COLS = 26;
const MAX_CELL_CHARS = 60;
const MAX_LISTED = 30;
const MAX_VALID_COL = 16_384;
const MAX_SHEETS = 100;

const colNo = (ref: string): number => {
  const letters = /^[A-Za-z]+/.exec(ref)?.[0];
  if (!letters || letters.length > 4) return 0;
  let n = 0;
  for (const ch of letters.toUpperCase()) {
    n = n * 26 + ch.charCodeAt(0) - 64;
    if (n > MAX_VALID_COL) return 0;
  }
  return n;
};
const colName = (n: number): string => {
  if (!Number.isSafeInteger(n) || n <= 0) return '';
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
const clip = (s: string): string => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > MAX_CELL_CHARS ? `${t.slice(0, MAX_CELL_CHARS)}…` : t; };
const textOf = (inner: string): string => elements(stripElement(inner, 'rPh'), 't').map((t) => decodeXml(t.inner)).join('');

function cellValue(attrs: string, inner: string, strings: string[]): { text: string; error: string | null } {
  const type = attr(attrs, 't');
  const v = elements(inner, 'v')[0]?.inner ?? '';
  if (type === 'inlineStr') return { text: textOf(elements(inner, 'is')[0]?.inner ?? ''), error: null };
  if (type === 's') return { text: strings[Number(v)] ?? '', error: null };
  if (type === 'b') return { text: v === '1' ? 'TRUE' : 'FALSE', error: null };
  if (type === 'e') return { text: v, error: v };
  if (type === 'str') return { text: decodeXml(v), error: null };
  const n = Number(v);
  return { text: v !== '' && Number.isFinite(n) ? String(Number(n.toPrecision(12))) : decodeXml(v), error: null };
}

interface SheetRead { lines: string[]; cells: number; formulas: number; errors: number }

function readSheet(name: string, hidden: boolean, xml: string, strings: string[]): SheetRead {
  const rows = new Map<number, Map<number, string>>();
  const formulas: string[] = [], errors: string[] = [];
  let maxRow = 0, maxCol = 0, cells = 0, formulaCount = 0, errorCount = 0, lastRow = 0, nonEmptyRows = 0, maxKeptRow = 0;
  for (const row of elements(xml, 'row')) {
    const rowNo = Number(attr(row.attrs, 'r')) || lastRow + 1;
    if (!Number.isSafeInteger(rowNo) || rowNo <= 0) continue;
    lastRow = rowNo;
    let lastCol = 0;
    let rowHasCell = false;
    for (const c of elements(row.inner, 'c')) {
      const ref = attr(c.attrs, 'r');
      const col = ref ? colNo(ref) : lastCol + 1;
      if (col <= 0 || col > MAX_VALID_COL) continue;
      lastCol = col;
      const f = elements(c.inner, 'f')[0];
      const v = cellValue(c.attrs, c.inner, strings);
      if (v.text === '' && !f) continue;
      rowHasCell = true;
      cells++;
      maxRow = Math.max(maxRow, rowNo); maxCol = Math.max(maxCol, col);
      // 仅保留前 MAX_ROWS 行和前 MAX_COLS 列用于展示，避免超大表 OOM
      if (col <= MAX_COLS && (rows.has(rowNo) || rows.size < MAX_ROWS || rowNo < maxKeptRow)) {
        let r = rows.get(rowNo);
        if (!r) {
          if (rows.size >= MAX_ROWS) {
            rows.delete(maxKeptRow);
            maxKeptRow = 0;
            for (const k of rows.keys()) if (k > maxKeptRow) maxKeptRow = k;
          }
          rows.set(rowNo, (r = new Map()));
          if (rowNo > maxKeptRow) maxKeptRow = rowNo;
        }
        r.set(col, clip(v.text));
      }
      const at = `${colName(col)}${rowNo}`;
      if (f) { formulaCount++; if (f.inner && formulas.length < MAX_LISTED) formulas.push(`${at} =${decodeXml(f.inner).slice(0, 100)} → ${clip(v.text)}`); }
      if (v.error) { errorCount++; if (errors.length < MAX_LISTED) errors.push(`${at} ${v.error}`); }
    }
    if (rowHasCell) nonEmptyRows++;
  }
  const head = `## 工作表「${name}」${hidden ? '（隐藏）' : ''}`;
  if (!cells) return { lines: [`${head}：空`], cells: 0, formulas: 0, errors: 0 };
  const cols = Math.min(maxCol, MAX_COLS);
  const rowNos = [...rows.keys()].sort((a, b) => a - b);
  const lines = [`${head}：最大到 ${colName(maxCol)}${maxRow}，非空单元格 ${cells}，公式 ${formulaCount}，错误 ${errorCount}`, `行 | ${Array.from({ length: cols }, (_, i) => colName(i + 1)).join(' | ')}`];
  for (const n of rowNos.slice(0, MAX_ROWS)) lines.push(`${n} | ${Array.from({ length: cols }, (_, i) => rows.get(n)!.get(i + 1) ?? '').join(' | ')}`);
  if (nonEmptyRows > MAX_ROWS) lines.push(`（有内容的行共 ${nonEmptyRows} 个，只列前 ${MAX_ROWS} 个）`);
  if (maxCol > MAX_COLS) lines.push(`（共 ${maxCol} 列，只列前 ${MAX_COLS} 列）`);
  if (formulaCount) lines.push(`公式（共 ${formulaCount} 个${formulaCount > formulas.length ? `，列出 ${formulas.length} 个` : ''}）：`, ...formulas.map((x) => `- ${x}`));
  if (errorCount) lines.push(`错误值（共 ${errorCount} 个）：`, ...errors.map((x) => `- ${x}`));
  return { lines, cells, formulas: formulaCount, errors: errorCount };
}

export function readXlsx(zip: ZipFile): DocText {
  const wb = zip.text('xl/workbook.xml');
  if (wb === null) throw new Error('不是 xlsx：没有 xl/workbook.xml');
  const rels = new Map(elements(zip.text('xl/_rels/workbook.xml.rels') ?? '', 'Relationship').map((r) => [attr(r.attrs, 'Id'), attr(r.attrs, 'Target')] as const));
  const strings = elements(zip.text('xl/sharedStrings.xml') ?? '', 'si').map((s) => textOf(s.inner));
  const out: string[] = [];
  const stats = { sheets: 0, hidden: 0, cells: 0, formulas: 0, errors: 0 };
  const seenPaths = new Set<string>();
  for (const s of elements(wb, 'sheet')) {
    if (stats.sheets >= MAX_SHEETS) break;
    const target = rels.get(attr(s.attrs, 'r:id'));
    const path = target ? (target.startsWith('/') ? target.slice(1) : `xl/${target}`) : null;
    if (!path || !path.includes('worksheets/') || seenPaths.has(path)) continue;
    seenPaths.add(path);
    const xml = zip.text(path);
    if (xml === null) continue;
    const hidden = /^(hidden|veryHidden)$/.test(attr(s.attrs, 'state') ?? '');
    const r = readSheet(attr(s.attrs, 'name') ?? '?', hidden, xml, strings);
    out.push(...r.lines, '');
    stats.sheets++; if (hidden) stats.hidden++;
    stats.cells += r.cells; stats.formulas += r.formulas; stats.errors += r.errors;
  }
  if (!stats.sheets) throw new Error('不是 xlsx：没有工作表');
  return { text: out.join('\n').trim(), stats };
}
