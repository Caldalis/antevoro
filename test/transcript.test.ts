import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { WakeTranscript, readTranscript, transcriptExcerpt, pruneTranscripts, transcriptPath } from '../src/daemon/transcript.ts';

const T = new Date('2026-12-04T01:00:00Z');

test('转录：唤醒、消息、工具、命令、结局按顺序落 JSONL；密钥写前洗掉', () => {
  const dir = tmp('transcript');
  const t = new WakeTranscript(dir, 'wake-1', () => T);
  t.start({ reasons: ['用户说：把 API key sk-abcdef1234567890 换掉'], flags: { userInitiated: true } });
  t.assistant('我看了一眼');
  t.tool('screenshot', { app: 'Chrome' }, 'accepted', '{"ok":true,"path":"/tmp/x.jpg"}');
  t.command({ command: 'git status', cwd: '/repo', exitCode: 0, output: 'clean' });
  t.end('sleep', 'sleep：看完了');
  const recs = readTranscript(dir, 'wake-1');
  assert.deepEqual(recs.map((r) => r.kind), ['wake', 'assistant', 'tool', 'command', 'end']);
  assert.match(JSON.stringify(recs), /sk-\[已隐去\]/);
  assert.equal(recs[2]!.tool, 'screenshot');
  assert.equal(recs[3]!.command, 'git status');
  assert.equal(recs[4]!.endedWith, 'sleep');
  assert.ok(existsSync(transcriptPath(dir, 'wake-1')));
});

test('转录：单条截断，整份到上限后写一条 truncated 并停', () => {
  const dir = tmp('transcript');
  const t = new WakeTranscript(dir, 'wake-2', () => T);
  t.assistant('长'.repeat(5000));
  const first = readTranscript(dir, 'wake-2')[0]!;
  assert.ok([...first.text!].length <= 4010, '单条不超过 4000 字加省略号');
  assert.match(first.text!, /截断/);
  for (let i = 0; i < 30; i++) t.assistant(`${i} ` + '字'.repeat(4000));
  const recs = readTranscript(dir, 'wake-2');
  assert.ok(recs.some((r) => r.kind === 'truncated'), '到整份上限后停');
  assert.ok(recs.length < 31, '上限之后不再逐条写');
});

test('转录里找证据：和笔记最像的一段优先；找不到就返回 null', () => {
  const dir = tmp('transcript');
  const t = new WakeTranscript(dir, 'wake-3', () => T);
  t.start({ reasons: ['周报提醒：周五前填完'], flags: {} });
  t.assistant('周报每周五截止，填第 2/3/4 节');
  t.tool('read_doc', { path: 'a.md' }, 'accepted', '{"ok":true,"text":"别的内容"}');
  assert.match(transcriptExcerpt(dir, 'wake-3', '周报每周五截止')!, /周报每周五截止/);
  assert.equal(transcriptExcerpt(dir, 'wake-3', '完全无关的火星天气'), null);
  assert.equal(transcriptExcerpt(dir, 'wake-4', '周报'), null, '没有转录就是没有');
});

test('转录保留期：只删过期的 transcript.jsonl，不动别的文件', () => {
  const dir = tmp('transcript');
  const old = new WakeTranscript(dir, 'wake-old', () => T);
  old.assistant('旧');
  const fresh = new WakeTranscript(dir, 'wake-new', () => T);
  fresh.assistant('新');
  const past = new Date(Date.now() - 100 * 86_400_000);
  utimesSync(transcriptPath(dir, 'wake-old'), past, past);
  assert.equal(pruneTranscripts(dir, new Date()), 1);
  assert.equal(existsSync(transcriptPath(dir, 'wake-old')), false);
  assert.equal(existsSync(transcriptPath(dir, 'wake-new')), true);
});
