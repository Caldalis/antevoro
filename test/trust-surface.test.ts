import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMenubar } from '../src/daemon/menubar.ts';
import { TRUST_LABEL, BYPASS_RISKS } from '../src/shared/trust.ts';

// 权限模式在菜单栏里的样子：落地不问常亮红字并给一键改回，全部放开只留一行灰字，自动档什么都不多出

const base = { items: [], more: 0, held: [], ambient: 0, halted: false, cli: 'antevoro' };

test('菜单栏：落地不问常亮提醒，并在顶层给「改回自动」', () => {
  const text = renderMenubar({ ...base, trust: 'bypass' });
  assert.match(text, /落地不问中：动作不等你点头就落地，每次都会通知你 \| color=red/);
  assert.match(text, /^改回自动 \| bash="antevoro" param1="desktop" param2="settings\/trust"/m);
});

test('菜单栏：全部放开只留一行灰字；自动档不多出任何一行', () => {
  assert.match(renderMenubar({ ...base, trust: 'open' }), /权限模式：全部放开（落地仍每次问你） \| color=gray/);
  const auto = renderMenubar({ ...base, trust: 'auto' });
  assert.doesNotMatch(auto, /权限模式|落地不问/);
  assert.equal(renderMenubar(base), auto, '不传 trust 和自动档一样');
});

test('权限模式文案：三档都有名字，风险说明里写明哪些仍然管着它', () => {
  assert.deepEqual(Object.values(TRUST_LABEL), ['自动', '全部放开', '落地不问']);
  const risks = BYPASS_RISKS.join('\n');
  assert.match(risks, /对手复核/);
  assert.match(risks, /紧急停止/);
  assert.match(risks, /执行范围/);
});
