import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmp } from './support/tmp.ts';
import { mkzip } from './support/mkzip.ts';
import { ZipFile } from '../src/daemon/readers/zip.ts';
import { readXlsx } from '../src/daemon/readers/xlsx.ts';

const rel = (id: string, target: string) => `<Relationship Id="${id}" Type="t" Target="${target}"/>`;
const sheet = (rows: string) => `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
const s = (ref: string, i: number) => `<c r="${ref}" t="s"><v>${i}</v></c>`;

test('xlsx：共享串与内联串、数字去浮点尾巴、布尔、公式与错误值单列、隐藏表有标记', () => {
  const dir = tmp('xlsx');
  const sst = '<sst><si><t>项目</t><rPh sb="0" eb="2"><t>ignored</t></rPh></si><si><t>金额</t></si><si><t>备注</t></si><si><t>差旅</t></si><si><t>餐饮</t></si><si><r><t>合</t></r><r><t>计</t></r></si></sst>';
  const rows = [
    `<row r="1">${s('A1', 0)}${s('B1', 1)}${s('C1', 2)}<c r="E1" s="2"/></row>`,
    `<row r="2">${s('A2', 3)}<c r="B2"><v>1200</v></c><c r="C2" t="inlineStr"><is><t>含 A &amp; B</t></is></c><c r="D2" t="b"><v>1</v></c></row>`,
    `<row r="3">${s('A3', 4)}<c r="B3"><v>0.30000000000000004</v></c></row>`,
    `<row r="4">${s('A4', 5)}<c r="B4"><f>SUM(B2:B3)</f><v>1200.3</v></c><c r="C4" t="e"><f>B4/0</f><v>#DIV/0!</v></c></row>`,
  ].join('');
  const path = mkzip(dir, 'a.xlsx', {
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="预算" sheetId="1" r:id="rId1"/><sheet name="草稿" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': `<Relationships>${rel('rId1', 'worksheets/sheet1.xml')}${rel('rId2', '/xl/worksheets/sheet2.xml')}</Relationships>`,
    'xl/sharedStrings.xml': sst,
    'xl/worksheets/sheet1.xml': sheet(rows),
    'xl/worksheets/sheet2.xml': sheet('<row r="1"><c r="A1" t="inlineStr"><is><t>草稿内容</t></is></c></row>'),
  });
  const r = readXlsx(ZipFile.open(path));
  assert.match(r.text, /^## 工作表「预算」：最大到 D4，非空单元格 12，公式 2，错误 1$/m);
  assert.match(r.text, /^行 \| A \| B \| C \| D$/m);
  assert.match(r.text, /^1 \| 项目 \| 金额 \| 备注 \|/m);
  assert.match(r.text, /^2 \| 差旅 \| 1200 \| 含 A & B \| TRUE$/m);
  assert.match(r.text, /^3 \| 餐饮 \| 0\.3 \|/m);
  assert.match(r.text, /^4 \| 合计 \| 1200\.3 \| #DIV\/0! \|/m);
  assert.match(r.text, /^- B4 =SUM\(B2:B3\) → 1200\.3$/m);
  assert.match(r.text, /^- C4 #DIV\/0!$/m);
  assert.match(r.text, /^## 工作表「草稿」（隐藏）：最大到 A1，非空单元格 1，公式 0，错误 0$/m);
  assert.deepEqual(r.stats, { sheets: 2, hidden: 1, cells: 13, formulas: 2, errors: 1 });
  const notXlsx = mkzip(dir, 'b.docx', { 'word/document.xml': '<w:document/>' });
  assert.throws(() => readXlsx(ZipFile.open(notXlsx)), /不是 xlsx/);
});
