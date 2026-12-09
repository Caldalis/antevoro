import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureInitialized, ensureStoreDefaults } from '../src/daemon/init.ts';
import { SocketServer } from '../src/daemon/socket.ts';
import { parseRequest, parseSignal } from '../src/daemon/sources/spool.ts';
import { createHandlers } from '../src/desktop/bridge/handlers.ts';
import { collectChecks } from '../src/cli/doctor.ts';
import { loadConfig } from '../src/shared/config.ts';
import type { TrayItem, TrayState } from '../src/desktop/api.ts';

interface TrayMenuEntry {
  type?: 'normal' | 'separator' | 'submenu';
  label?: string;
  enabled?: boolean;
  action?: { type: string; route?: string; itemId?: string; reaction?: string; action?: string };
  submenu?: TrayMenuEntry[];
}

const require = createRequire(import.meta.url);
const trayMod = require('../src/desktop/shell/tray.cjs') as {
  buildTraySpec(state: TrayState | null, opts?: { lang?: 'en' | 'zh' }): { title: string; tooltip: string; items: TrayMenuEntry[] };
  toElectronTemplate(entries: TrayMenuEntry[], dispatch: (action: unknown) => void): Array<{ label?: string; type?: string; enabled?: boolean; click?: () => void; submenu?: unknown[] }>;
};
const menuMod = require('../src/desktop/shell/menu.cjs') as {
  buildAppMenuTemplate(opts: { lang?: 'en' | 'zh'; onCheckUpdate: () => void; onOpenSettings: () => void; onQuitRequest: () => void; onQuitAll: () => void }): Array<{ label?: string; submenu?: Array<{ label?: string; accelerator?: string; role?: string; click?: () => void }> }>;
};
const controlMod = require('../src/desktop/shell/control.cjs') as {
  startControlServer(sockPath: string, onOpen: (route: string) => void): { stop(): void };
};

const makeItem = (p: Partial<TrayItem>): TrayItem => ({
  id: 'item-1',
  type: 'finding',
  title: 'Example',
  whyNow: null,
  badges: [],
  delivered: 1,
  rLevel: null,
  recipeDescribe: null,
  canDiff: false,
  gatedBy: null,
  options: null,
  heldUntil: null,
  ...p,
});

const baseState = (p: Partial<TrayState> = {}): TrayState => ({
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
  ...p,
});

test('原生菜单栏：各类条目、R3 保护、阶段门、问题选项、压后、紧急停止与退出入口', () => {
  // 连接中状态仍保留导航和双退出入口
  const connecting = trayMod.buildTraySpec(null, { lang: 'zh' });
  assert.equal(connecting.title, '');
  assert.ok(connecting.items.some((i) => i.label === '正在连接后台…' && i.enabled === false));
  assert.ok(connecting.items.some((i) => i.action?.type === 'quit-ui'));
  assert.ok(connecting.items.some((i) => i.action?.type === 'quit-all'));

  // 正常在线态含所有条目类型
  const spec = trayMod.buildTraySpec(baseState({
    ambient: 4,
    more: 2,
    items: [
      makeItem({ id: 'd1', type: 'decide', title: 'Merge\nrate-limit', whyNow: 'Tests green', badges: ['R1', 'Verified'], rLevel: 'R1', recipeDescribe: 'Merge work/a into main', canDiff: true }),
      makeItem({ id: 'd3', type: 'decide', title: 'Push main', rLevel: 'R3', recipeDescribe: 'Push origin/main' }),
      makeItem({ id: 'dg', type: 'decide', title: 'Run shell', rLevel: 'R2', gatedBy: 'L1', recipeDescribe: 'Run deploy.sh' }),
      makeItem({ id: 'f1', type: 'finding', title: 'Stale doc', delivered: 0 }),
      makeItem({ id: 'q1', type: 'question', title: 'Which approach?', options: ['Plan A (Recommended)\ndetail', 'Plan B', 'Skip for now', '我自己说'] }),
      makeItem({ id: 'c1', type: 'candidate', title: 'Keep docs in sync' }),
    ],
    held: [
      makeItem({ id: 'h1', type: 'finding', title: 'Held item', heldUntil: '2026-12-09T10:30:00.000Z' }),
    ],
  }), { lang: 'en' });

  assert.equal(spec.title, '4');
  assert.match(spec.tooltip, /4 waiting/);

  const d1 = spec.items.find((i) => i.label === '[Decision] Merge rate-limit');
  assert.ok(d1?.submenu);
  assert.ok(d1.submenu.some((s) => s.label === 'Why now: Tests green' && s.enabled === false));
  assert.ok(d1.submenu.some((s) => s.label === 'R1 · Verified' && s.enabled === false));
  assert.ok(d1.submenu.some((s) => s.label === 'On approval: Merge work/a into main' && s.enabled === false));
  assert.ok(d1.submenu.some((s) => s.label === 'Approve' && s.action?.type === 'react' && s.action.reaction === 'Y'));
  assert.ok(d1.submenu.some((s) => s.label === 'View diff' && s.action?.route === 'inbox/d1/diff'));
  assert.ok(d1.submenu.some((s) => s.label === 'View details' && s.action?.route === 'inbox/d1'));

  const d3 = spec.items.find((i) => i.label === '[Decision] Push main');
  assert.ok(d3?.submenu);
  assert.ok(d3.submenu.some((s) => s.action?.type === 'navigate' && s.action.route === 'inbox/d3/confirm'));
  assert.ok(!d3.submenu.some((s) => s.action?.type === 'react' && s.action.reaction === 'Y'), 'R3 不能在菜单栏一键同意');

  const dg = spec.items.find((i) => i.label === '[Decision] Run shell');
  assert.ok(dg?.submenu);
  assert.ok(dg.submenu.some((s) => s.action?.route === 'settings/ceiling'));
  assert.ok(!dg.submenu.some((s) => s.action?.type === 'react' && s.action.reaction === 'Y'), '权威上限压着不给同意');

  const f1 = spec.items.find((i) => i.label === '· [Finding] Stale doc');
  assert.ok(f1?.submenu?.some((s) => s.label === 'Already knew' && s.action?.reaction === 'A'), '未亮过的第 0 档带前置点');

  const q1 = spec.items.find((i) => i.label === '[Question] Which approach?');
  assert.ok(q1?.submenu);
  assert.ok(q1.submenu.some((s) => s.label === 'A. Plan A (Recommended)' && s.action?.reaction === '=1'));
  assert.ok(q1.submenu.some((s) => s.label === 'B. Plan B' && s.action?.reaction === '=2'));
  assert.ok(q1.submenu.some((s) => s.label === 'Skip for now' && s.action?.reaction === '=3'));
  assert.equal(q1.submenu.filter((s) => s.action?.route === 'inbox/q1/answer').length, 1, '末尾的"我自己说"不重复渲染');

  const c1 = spec.items.find((i) => i.label === '[Candidate] Keep docs in sync');
  assert.ok(c1?.submenu?.some((s) => s.label === 'Adopt goal' && s.action?.reaction === 'Y'));

  assert.ok(spec.items.some((i) => i.label === '2 more items: open Inbox' && i.action?.route === 'inbox'));
  const held = spec.items.find((i) => i.label === '1 held');
  assert.ok(held?.submenu?.[0]?.action?.route === 'inbox/h1');
  assert.ok(spec.items.some((i) => i.label === 'Emergency Stop' && i.action?.type === 'halt'));
  assert.ok(spec.items.some((i) => i.action?.type === 'quit-ui'));
  assert.ok(spec.items.some((i) => i.action?.type === 'quit-all'));

  // 紧急停止态（中英文）
  const haltedEn = trayMod.buildTraySpec(baseState({ halted: true, ambient: 3 }), { lang: 'en' });
  assert.equal(haltedEn.title, 'Paused');
  assert.ok(haltedEn.items.some((i) => i.label === 'Resume' && i.action?.type === 'resume'));
  const haltedZh = trayMod.buildTraySpec(baseState({ halted: true }), { lang: 'zh' });
  assert.equal(haltedZh.title, '停');
  assert.ok(haltedZh.items.some((i) => i.label === '解除停止' && i.action?.type === 'resume'));

  // 离线态：亮 !、隐藏所有写操作、保留只读详情与重启/设置入口
  const offInstalled = trayMod.buildTraySpec(baseState({
    daemonUp: false,
    serviceInstalled: true,
    items: [makeItem({ id: 'd1', type: 'decide', title: 'Pending merge', rLevel: 'R1', canDiff: true })],
  }), { lang: 'zh' });
  assert.equal(offInstalled.title, '!');
  assert.ok(offInstalled.items.some((i) => i.action?.type === 'service' && i.action.action === 'restart'));
  const offSub = offInstalled.items.find((i) => i.submenu)?.submenu ?? [];
  assert.ok(!offSub.some((s) => s.action?.type === 'react'), '后台停着时不显示反应动作');
  assert.ok(offSub.some((s) => s.action?.route === 'inbox/d1/diff'));
  assert.ok(offSub.some((s) => s.action?.route === 'inbox/d1'));
  assert.ok(!offInstalled.items.some((i) => i.action?.type === 'halt' || i.action?.type === 'resume'));

  const offUninstalled = trayMod.buildTraySpec(baseState({ daemonUp: false, serviceInstalled: false }), { lang: 'en' });
  assert.ok(offUninstalled.items.some((i) => i.action?.type === 'navigate' && i.action.route === 'settings/service'));

  // Electron 模板转换与事件分发
  const dispatched: unknown[] = [];
  const tpl = trayMod.toElectronTemplate(spec.items, (a) => dispatched.push(a));
  const quitAllItem = tpl.find((t) => t.label === 'Quit Antevoro Completely');
  assert.ok(quitAllItem?.click);
  quitAllItem.click();
  assert.deepEqual(dispatched, [{ type: 'quit-all' }]);
});

test('应用菜单：包含设置、检查更新、标准编辑键和 ⌘Q / ⌥⌘Q 双退出入口', () => {
  const calls: string[] = [];
  const zh = menuMod.buildAppMenuTemplate({
    lang: 'zh',
    onCheckUpdate: () => calls.push('update'),
    onOpenSettings: () => calls.push('settings'),
    onQuitRequest: () => calls.push('quit'),
    onQuitAll: () => calls.push('quit-all'),
  });
  assert.equal(zh[0]?.label, 'Antevoro');
  const appSub = zh[0]?.submenu ?? [];
  const quit = appSub.find((i) => i.accelerator === 'Command+Q');
  const quitAll = appSub.find((i) => i.accelerator === 'Alt+Command+Q');
  const settings = appSub.find((i) => i.accelerator === 'Command+,');
  const check = appSub.find((i) => i.label === '检查更新…');
  assert.ok(quit?.click && quitAll?.click && settings?.click && check?.click);
  check.click(); settings.click(); quit.click(); quitAll.click();
  assert.deepEqual(calls, ['update', 'settings', 'quit', 'quit-all']);
  assert.ok(zh[1]?.submenu?.some((i) => i.role === 'copy'), '保留标准编辑菜单避免 ⌘C/⌘V 失效');

  const en = menuMod.buildAppMenuTemplate({
    lang: 'en',
    onCheckUpdate: () => {},
    onOpenSettings: () => {},
    onQuitRequest: () => {},
    onQuitAll: () => {},
  });
  assert.ok(en[0]?.submenu?.some((i) => i.label === 'Quit Antevoro Completely' && i.accelerator === 'Alt+Command+Q'));
});

test('桥接层：tray.state 读取真实收件箱、tray.opened 仅在 daemon 在线时写 inbox.read、service.stopAll 停止常驻与手动进程', async () => {
  const home = tmp('tray-bridge');
  ensureInitialized(home);
  const ws = join(home, 'ws');
  mkdirSync(ws);
  writeFileSync(join(home, 'config.toml'), readFileSync(join(home, 'config.toml'), 'utf8').replace('roots = ["~/work"]', `roots = [${JSON.stringify(ws)}]`));
  const store = new Store(join(home, 'store.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  guard.set('adversaryR2Rate', 0);
  const approve = { review: async () => ({ ok: true as const, verdict: { verdict: 'approve' as const, reasons: ['ok'], checked: [], unverifiable: [], model: 'fake', durationMs: 10, tokens: null } }) };
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([ws]), stateDir: join(home, 'state'), allowedHosts: [], log: () => {}, adversary: approve as never });
  await inbox.publish({ detail: null, whyNow: 'now', nudge: 0, goalId: null, handId: null, source: null, memoryIds: [], type: 'finding', title: 'Quiet finding' });
  await inbox.publish({ detail: null, whyNow: 'now', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], type: 'finding', title: 'Ambient finding' });
  const h = createHandlers(home, 'en', { uninstallLaunchd: () => true, killPid: () => true });

  // daemon 离线时：tray.state 标记 daemonUp=false，tray.opened 不向 spool 写垃圾信号
  const offState = await h['tray.state'](null);
  assert.equal(offState.daemonUp, false);
  assert.equal(offState.ambient, 1);
  assert.equal(offState.items.length, 2);
  await h['tray.opened'](null);
  const spoolFiles = existsSync(join(home, 'spool')) ? readdirSync(join(home, 'spool')).filter((f) => f.endsWith('.json')) : [];
  assert.equal(spoolFiles.length, 0, 'daemon 离线时点开菜单栏不记为已看');

  // daemon 在线时：tray.state 标记 daemonUp=true，tray.opened 发出 key=menubar 的 inbox.read
  const signals: Array<{ type?: string; key?: string }> = [];
  const srv = new SocketServer({
    home, log: () => {}, parseRequest, parseSignal,
    onSignal: (s) => { signals.push(s); return { ok: true, id: 's1' }; },
    onRequest: async () => ({ ok: true }),
  });
  srv.start();
  await new Promise((r) => setTimeout(r, 120));
  try {
    const liveState = await h['tray.state'](null);
    assert.equal(liveState.daemonUp, true);
    assert.equal(liveState.ambient, 1);
    await h['tray.opened'](null);
    assert.deepEqual(signals.map((s) => [s.type, s.key]), [['inbox.read', 'menubar']]);
  } finally {
    srv.stop();
  }

  // service.stopAll：卸载 launchd 并向非当前进程的手动 daemon 发 SIGTERM
  let uninstalled = false;
  const killed: number[] = [];
  let fakeAlive = true;
  const fakeDaemon = createServer((sock) => {
    createInterface({ input: sock }).on('line', (line) => {
      const m = JSON.parse(line) as { id?: unknown; method?: unknown };
      if (m.method === 'ping' && fakeAlive) {
        sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true, pid: 987654, version: '0.0.3' } })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => fakeDaemon.listen(join(home, 'antevoro.sock'), () => resolve()));
  try {
    const hStop = createHandlers(home, 'en', {
      uninstallLaunchd: () => { uninstalled = true; return false; },
      killPid: (pid) => {
        killed.push(pid);
        fakeAlive = false;
        fakeDaemon.close();
        return true;
      },
    });
    const res = await hStop['service.stopAll'](null);
    assert.equal(res.ok, true);
    assert.equal(uninstalled, true);
    assert.deepEqual(killed, [987654]);
    assert.equal(res.stoppedPid, 987654);
  } finally {
    fakeDaemon.close();
    store.close();
  }
});

test('体检：不再要求 SwiftBar，改为检查桌面端原生菜单栏通道且不误唤起窗口', async () => {
  const home = tmp('tray-doctor');
  ensureInitialized(home);
  const store = new Store(join(home, 'store.sqlite'));
  const cfg = loadConfig(home);
  try {
    const before = await collectChecks(store, cfg, 'zh');
    const barBefore = before.find((c) => c.name === '菜单栏');
    assert.ok(barBefore, '应有原生菜单栏检查项');
    assert.equal(barBefore.ok, null, '桌面端未打开时应为提示态，不报红叉');
    assert.ok(!before.some((c) => /SwiftBar/i.test(c.note) || /SwiftBar/i.test(c.fix ?? '')), '体检不再出现 SwiftBar');

    const opened: string[] = [];
    const ctrl = controlMod.startControlServer(join(home, 'desktop.sock'), (r) => opened.push(r));
    await new Promise((r) => setTimeout(r, 80));
    try {
      const after = await collectChecks(store, cfg, 'en');
      const barAfter = after.find((c) => c.name === 'Menu bar');
      assert.equal(barAfter?.ok, true);
      assert.match(barAfter?.note ?? '', /Native desktop menu bar active/);
      assert.deepEqual(opened, [], '体检探活 desktop.sock 不能误唤起或导航窗口');
    } finally {
      ctrl.stop();
    }
  } finally {
    store.close();
  }
});
