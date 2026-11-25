import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmp } from './support/tmp.ts';
import { mkzip } from './support/mkzip.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { readDoc, type ReadDocArgs, type ReadDocDeps } from '../src/daemon/readers/index.ts';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const DOCX = `<w:document ${W}><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>周报</w:t></w:r></w:p><w:p><w:r><w:t>本周完成三件事</w:t></w:r></w:p></w:body></w:document>`;
const NOTES = `# 笔记\n${'字'.repeat(1500)}`;

function setup() {
  const root = tmp('read-ws'), outside = tmp('read-out');
  copyFileSync(mkzip(tmp('read-zip'), 'a.docx', { 'word/document.xml': DOCX }), join(root, 'a.docx'));
  writeFileSync(join(root, 'notes.md'), NOTES);
  writeFileSync(join(outside, 'secret.txt'), '外面的文件');
  return { root, outside, d: { workspace: new Workspace([root]) } as ReadDocDeps };
}
const read = async (d: ReadDocDeps, a: ReadDocArgs) => (await readDoc(d, a)) as Record<string, unknown>;

test('read_doc：相对路径按工作区找，docx 走专门读取器；分页带 next_offset 与 prev_offset', async () => {
  const { d } = setup();
  const r = await read(d, { path: 'a.docx' });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'docx');
  assert.match(String(r.text), /^# 周报$/m);
  assert.deepEqual(r.stats, { paragraphs: 2, tables: 0, comments: 0, insertions: 0, deletions: 0 });
  const p1 = await read(d, { path: 'notes.md', max_chars: 500 });
  assert.equal(p1.kind, 'text');
  assert.equal(p1.total_chars, NOTES.length);
  assert.equal(p1.next_offset, 500);
  assert.equal(p1.prev_offset, undefined);
  const p2 = await read(d, { path: 'notes.md', max_chars: 500, offset: 500 });
  assert.equal(p2.prev_offset, 0);
  assert.equal(p2.next_offset, 1000);
  const last = await read(d, { path: 'notes.md', max_chars: 500, offset: 1500 });
  assert.equal(last.next_offset, null);
  assert.equal(String(last.text).length, NOTES.length - 1500);
});

test('read_doc：工作区外、软链指到外面、凭据文件、不存在的都拒绝', async () => {
  const { root, outside, d } = setup();
  symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
  writeFileSync(join(root, '.env'), 'API_KEY=abc');
  writeFileSync(join(root, 'prod.pem'), 'x');
  const abs = await read(d, { path: join(outside, 'secret.txt') });
  assert.equal(abs.ok, false); assert.match(String(abs.rejected), /不在工作区/);
  const up = await read(d, { path: relative(root, join(outside, 'secret.txt')) });
  assert.equal(up.ok, false, '../ 绕出去也不行');
  const link = await read(d, { path: 'link.txt' });
  assert.equal(link.ok, false); assert.match(String(link.rejected), /不在工作区/);
  for (const f of ['.env', 'prod.pem']) { const r = await read(d, { path: f }); assert.equal(r.ok, false); assert.match(String(r.rejected), /凭据/); }
  const none = await read(d, { path: 'nope.docx' });
  assert.equal(none.ok, false); assert.match(String(none.rejected), /找不到/);
  const dir = await read(d, { path: root });
  assert.equal(dir.ok, false); assert.match(String(dir.rejected), /是目录/);
});

test('read_doc：pdf 走注入的取字，rtf 走 textutil，不认得的扩展名探一下是不是文本，旧格式说明原因', async () => {
  const { root, d } = setup();
  writeFileSync(join(root, 'a.pdf'), '%PDF');
  writeFileSync(join(root, 'scan.pdf'), '%PDF');
  writeFileSync(join(root, 'a.rtf'), 'rtf-placeholder');
  writeFileSync(join(root, 'todo.weird'), '买牛奶\n写周报');
  writeFileSync(join(root, 'blob.bin'), Buffer.from([1, 0, 2, 0]));
  writeFileSync(join(root, 'old.xls'), 'x');
  const calls: string[] = [];
  const deps: ReadDocDeps = { ...d, pdfText: async (f) => (f.endsWith('a.pdf') ? 'PDF 里的字' : null), run: async (cmd) => { calls.push(cmd); return cmd.includes('textutil') ? 'RTF 里的字' : null; } };
  const pdf = await read(deps, { path: 'a.pdf' });
  assert.equal(pdf.kind, 'pdf'); assert.equal(pdf.text, 'PDF 里的字');
  const rtf = await read(deps, { path: 'a.rtf' });
  assert.equal(rtf.kind, 'textutil'); assert.equal(rtf.text, 'RTF 里的字'); assert.ok(calls.some((c) => c.includes('textutil')));
  const scan = await read(deps, { path: 'scan.pdf' });
  assert.equal(scan.ok, false); assert.match(String(scan.rejected), /读不出文字/);
  const weird = await read(deps, { path: 'todo.weird' });
  assert.equal(weird.kind, 'text'); assert.match(String(weird.text), /写周报/);
  const bin = await read(deps, { path: 'blob.bin' });
  assert.equal(bin.ok, false); assert.match(String(bin.rejected), /不认得/);
  const xls = await read(deps, { path: 'old.xls' });
  assert.equal(xls.ok, false); assert.match(String(xls.rejected), /读不了正文/);
});

test('read_doc：读到的文字先洗掉像密钥的东西', async () => {
  const { root, d } = setup();
  writeFileSync(join(root, 'conf.txt'), '服务地址 http://x\npassword = hunter2hunter2hunter2\n');
  const r = await read(d, { path: 'conf.txt' });
  assert.equal(r.ok, true);
  assert.ok(!String(r.text).includes('hunter2hunter2hunter2'));
  assert.match(String(r.text), /已隐去/);
});
