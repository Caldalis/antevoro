import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmp } from './support/tmp.ts';
import { mkzip } from './support/mkzip.ts';
import { ZipFile } from '../src/daemon/readers/zip.ts';
import { readDocx, readPptx } from '../src/daemon/readers/office.ts';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

const wp = (text: string, style = '', list = false) => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${list ? '<w:numPr><w:ilvl w:val="0"/></w:numPr>' : ''}</w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const wrow = (...cells: string[]) => `<w:tr>${cells.map((c) => `<w:tc><w:tcPr/>${wp(c)}</w:tc>`).join('')}</w:tr>`;

const sp = (text: string, ph = '') => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="x"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${text.split('|').map((t) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;
const sld = (inner: string) => `<p:sld ${P}><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:sld>`;
const rel = (id: string, target: string) => `<Relationship Id="${id}" Type="t" Target="${target}"/>`;

test('docx：标题层级、列表、表格、批注、修订都读得出，删掉的字不进正文', () => {
  const dir = tmp('docx');
  const body = [
    wp('季度复盘', 'Heading1'),
    wp('收入 A &amp; B 两条线'),
    wp('要点一', '', true),
    `<w:tbl><w:tblPr/>${wrow('项目', '金额')}${wrow('差旅', '1200')}</w:tbl>`,
    '<w:p><w:ins w:id="1" w:author="李四"><w:r><w:t>新增的句子</w:t></w:r></w:ins><w:del w:id="2" w:author="李四"><w:r><w:delText>旧文案</w:delText></w:r></w:del></w:p>',
  ].join('');
  const comments = `<w:comments ${W}><w:comment w:id="0" w:author="张三">${wp('数字对不上')}</w:comment></w:comments>`;
  const path = mkzip(dir, 'a.docx', { 'word/document.xml': `<w:document ${W}><w:body>${body}</w:body></w:document>`, 'word/comments.xml': comments });
  const r = readDocx(ZipFile.open(path));
  assert.match(r.text, /^# 季度复盘$/m);
  assert.match(r.text, /收入 A & B 两条线/);
  assert.match(r.text, /^- 要点一$/m);
  assert.match(r.text, /^\| 项目 \| 金额 \|$/m);
  assert.match(r.text, /^\| 差旅 \| 1200 \|$/m);
  assert.match(r.text, /新增的句子/);
  assert.ok(!r.text.includes('旧文案'), '删掉的字不进正文');
  assert.match(r.text, /\[张三\] 数字对不上/);
  assert.deepEqual(r.stats, { paragraphs: 4, tables: 1, comments: 1, insertions: 1, deletions: 1 });
});

test('pptx：按 presentation 里的顺序，标题、正文、备注；备注只取正文不取页码', () => {
  const dir = tmp('pptx');
  const path = mkzip(dir, 'a.pptx', {
    // 用户把第二张挪到了最前面：文件名是 slide2，顺序里排第一
    'ppt/presentation.xml': `<p:presentation ${P}><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships>${rel('rId2', 'slides/slide1.xml')}${rel('rId3', 'slides/slide2.xml')}</Relationships>`,
    'ppt/slides/slide1.xml': sld(sp('开场', '<p:ph type="title"/>') + sp('先讲背景|再讲方案')),
    'ppt/slides/slide2.xml': sld(sp('总结', '<p:ph type="ctrTitle"/>')),
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships>${rel('rId1', '../notesSlides/notesSlide1.xml')}</Relationships>`,
    'ppt/notesSlides/notesSlide1.xml': sld(sp('讲这页先提问', '<p:ph type="body" idx="1"/>') + sp('1', '<p:ph type="sldNum"/>')),
  });
  const r = readPptx(ZipFile.open(path));
  assert.match(r.text, /^## 幻灯片 1：总结$/m);
  assert.match(r.text, /^## 幻灯片 2：开场$/m);
  assert.match(r.text, /^- 先讲背景$/m);
  assert.match(r.text, /^- 再讲方案$/m);
  assert.match(r.text, /^（备注）讲这页先提问$/m);
  assert.ok(!r.text.includes('（备注）1'), '页码占位不算备注');
  assert.deepEqual(r.stats, { slides: 2, withNotes: 1 });
  assert.throws(() => readDocx(ZipFile.open(path)), /不是 docx/);
});
