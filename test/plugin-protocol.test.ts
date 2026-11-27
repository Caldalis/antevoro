import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLine, parseManifest, SALIENCE_CAP } from '../src/daemon/plugins/protocol.ts';

// 插件协议：插件说的每一句话先在这里校验、降级，才轮得到进总线

const line = (o: Record<string, unknown>): string => JSON.stringify(o);
const sig = (type: string, summary = '一条', salience = 1): string => line({ t: 'signal', type, summary, salience });

test('信号：显著度封顶 2，类型与 summary 要合规，保留前缀不许冒用', () => {
  const hi = parseLine(line({ t: 'signal', type: 'mail.received', key: 'k1', summary: '一封新邮件', salience: 3 }));
  assert.ok(hi.ok && hi.msg.t === 'signal' && hi.msg.salience === SALIENCE_CAP && hi.msg.capped && hi.msg.key === 'k1');
  const lo = parseLine(sig('mail.received', '一封', 0));
  assert.ok(lo.ok && lo.msg.t === 'signal' && lo.msg.salience === 0 && !lo.msg.capped);
  for (const bad of [sig('user.told'), sig('hand.finished'), sig('git.committed'), sig('system.started'), sig('nodot'), sig('mail.received', '  ')]) assert.equal(parseLine(bad).ok, false, bad);
});

test('坏行：不是 JSON、不是对象、不认识的消息、result 没有 id 都拒掉', () => {
  for (const bad of ['{', '[]', '"x"', line({ t: 'nope' }), line({ t: 'result', ok: true })]) assert.equal(parseLine(bad).ok, false, bad);
});

test('state、health、attention、result 按字段收窄', () => {
  const s = parseLine(line({ t: 'state', line: '收件 3 封', digest: ['a', '', 7, 'b'] }));
  assert.ok(s.ok && s.msg.t === 'state' && s.msg.digest.length === 2);
  const h = parseLine(line({ t: 'health', status: 'weird', detail: 'x' }));
  assert.ok(h.ok && h.msg.t === 'health' && h.msg.status === 'ok');
  const a = parseLine(line({ t: 'attention', focused: true, why: '开会' }));
  assert.ok(a.ok && a.msg.t === 'attention' && a.msg.focused);
  const r = parseLine(line({ t: 'result', id: 'q1', ok: false, error: '没权限' }));
  assert.ok(r.ok && r.msg.t === 'result' && !r.msg.ok && r.msg.error === '没权限');
});

test('tell：要有 id 和 text，来源可空；清单里 tell 只认 true', () => {
  const ok = parseLine(line({ t: 'tell', id: 'om_1', text: '看看依赖', from: 'ou_me' }));
  assert.ok(ok.ok && ok.msg.t === 'tell' && ok.msg.text === '看看依赖' && ok.msg.from === 'ou_me');
  const bare = parseLine(line({ t: 'tell', id: 'om_2', text: '再说一句' }));
  assert.ok(bare.ok && bare.msg.t === 'tell' && bare.msg.from === null);
  for (const bad of [line({ t: 'tell', text: 'x' }), line({ t: 'tell', id: 'a' }), line({ t: 'tell', id: 'a', text: '  ' })]) assert.equal(parseLine(bad).ok, false, bad);
  const base = { name: 'chat', protocol: 1, command: ['node', 'a.mjs'] };
  const on = parseManifest({ ...base, tell: true });
  const off = parseManifest({ ...base, tell: 'yes' });
  assert.ok(on.ok && on.manifest.tell && off.ok && !off.manifest.tell);
});

test('plugin.json：名字、协议版本、command 要合规；查询只留合规的', () => {
  assert.equal(parseManifest({ name: 'Bad Name', protocol: 1, command: ['x'] }).ok, false);
  assert.equal(parseManifest({ name: 'mail', protocol: 2, command: ['x'] }).ok, false);
  assert.equal(parseManifest({ name: 'mail', protocol: 1, command: [] }).ok, false);
  const m = parseManifest({ name: 'mail', label: '邮件', protocol: 1, command: ['node', 'a.mjs'], queries: [{ op: 'thread', about: '会话最近的消息' }, { op: 'Bad Op', about: 'x' }, { op: 'noabout' }] });
  assert.ok(m.ok && m.manifest.queries.length === 1 && m.manifest.label === '邮件');
});
