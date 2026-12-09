import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { TRUST_LABEL, BYPASS_RISKS, trustCopy } from '../src/shared/trust.ts';
import type { TrayState } from '../src/desktop/api.ts';

// 权限模式在原生菜单栏里的样子：落地不问常亮提醒并给一键改回，全部放开只留一行提示，自动档什么都不多出

const { buildTraySpec } = createRequire(import.meta.url)('../src/desktop/shell/tray.cjs') as {
  buildTraySpec(state: TrayState | null, opts?: { lang?: 'en' | 'zh' }): {
    title: string;
    tooltip: string;
    items: Array<{ label?: string; enabled?: boolean; action?: { type: string; route?: string } }>;
  };
};

const base: TrayState = {
  daemonUp: true,
  serviceInstalled: true,
  halted: false,
  trust: 'auto',
  ceiling: null,
  ambient: 0,
  unread: 0,
  items: [],
  more: 0,
  held: [],
};

test('菜单栏：落地不问常亮提醒，并在顶层给「改回自动」', () => {
  const en = buildTraySpec({ ...base, trust: 'bypass' }, { lang: 'en' });
  assert.ok(en.items.some((i) => i.enabled === false && /Auto-execute active: actions run without asking/.test(i.label ?? '')));
  assert.ok(en.items.some((i) => i.label === 'Switch back to Automatic' && i.action?.type === 'navigate' && i.action.route === 'settings/trust'));

  const zh = buildTraySpec({ ...base, trust: 'bypass' }, { lang: 'zh' });
  assert.ok(zh.items.some((i) => i.enabled === false && /落地不问中：动作不等你点头就落地/.test(i.label ?? '')));
  assert.ok(zh.items.some((i) => i.label === '改回自动' && i.action?.type === 'navigate' && i.action.route === 'settings/trust'));
});

test('菜单栏：全部放开只留一行提示；自动档不多出任何一行', () => {
  const enOpen = buildTraySpec({ ...base, trust: 'open' }, { lang: 'en' });
  assert.ok(enOpen.items.some((i) => i.enabled === false && /Permission mode: Unrestricted \(still asks before executing\)/.test(i.label ?? '')));
  const zhOpen = buildTraySpec({ ...base, trust: 'open' }, { lang: 'zh' });
  assert.ok(zhOpen.items.some((i) => i.enabled === false && /权限模式：全部放开（落地仍每次问你）/.test(i.label ?? '')));

  const auto = buildTraySpec({ ...base, trust: 'auto' }, { lang: 'en' });
  assert.ok(!auto.items.some((i) => /Permission mode|Auto-execute/.test(i.label ?? '')));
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
