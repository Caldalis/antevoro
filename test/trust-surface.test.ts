import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMenubar } from '../src/daemon/menubar.ts';
import { TRUST_LABEL, BYPASS_RISKS, trustCopy } from '../src/shared/trust.ts';

// 权限模式在菜单栏里的样子：落地不问常亮红字并给一键改回，全部放开只留一行灰字，自动档什么都不多出

const base = { items: [], more: 0, held: [], ambient: 0, halted: false, cli: 'antevoro' };

test('菜单栏：落地不问常亮提醒，并在顶层给「改回自动」', () => {
  const text = renderMenubar({ ...base, trust: 'bypass' });
  assert.match(text, /Auto-execute active: actions run without asking \(notified each time\) \| color=red/);
  assert.match(text, /^Switch back to Automatic \| bash="antevoro" param1="desktop" param2="settings\/trust"/m);
  const zhText = renderMenubar({ ...base, trust: 'bypass', lang: 'zh' });
  assert.match(zhText, /落地不问中：动作不等你点头就落地，每次都会通知你 \| color=red/);
  assert.match(zhText, /^改回自动 \| bash="antevoro" param1="desktop" param2="settings\/trust"/m);
});

test('菜单栏：全部放开只留一行灰字；自动档不多出任何一行', () => {
  assert.match(renderMenubar({ ...base, trust: 'open' }), /Permission mode: Unrestricted \(still asks before executing\) \| color=gray/);
  assert.match(renderMenubar({ ...base, trust: 'open', lang: 'zh' }), /权限模式：全部放开（落地仍每次问你） \| color=gray/);
  const auto = renderMenubar({ ...base, trust: 'auto' });
  assert.doesNotMatch(auto, /Permission mode|Auto-execute/);
  assert.equal(renderMenubar(base), auto, '不传 trust 和自动档一样');
});

test('权限模式文案：三档都有名字，风险说明里写明哪些仍然管着它', () => {
  assert.deepEqual(Object.values(TRUST_LABEL), ['Auto', 'Open', 'Bypass']);
  const risks = BYPASS_RISKS.join('\n');
  assert.match(risks, /adversary review/i);
  assert.match(risks, /Emergency Stop/i);
  assert.match(risks, /Execution Scope/i);
  const zh = trustCopy('zh');
  assert.deepEqual(Object.values(zh.label), ['自动', '全部放开', '落地不问']);
  assert.match(zh.bypassRisks.join('\n'), /对手复核/);
});
