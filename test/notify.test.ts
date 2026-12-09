import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureInitialized, ensureStoreDefaults } from '../src/daemon/init.ts';
import { NudgeDeliverer, sendDesktopNotification, type DesktopNotifyPayload } from '../src/daemon/nudge.ts';
import { createHandlers } from '../src/desktop/bridge/handlers.ts';
import type { InboxItem } from '../src/shared/types.ts';

const require = createRequire(import.meta.url);
const notifyMod = require('../src/desktop/shell/notify.cjs') as {
  notifySocketPath(home?: string): string;
  dockBadgeText(state: { daemonUp?: boolean; halted?: boolean; unread?: number } | null | undefined): string;
  cleanNotificationPayload(raw: unknown): DesktopNotifyPayload | null;
  startNotifyServer(sockPath: string, onNotify: (payload: DesktopNotifyPayload) => boolean | Promise<boolean>): { stop(): void };
  createNotifier(opts: {
    onClick: (route: string) => void;
    NotificationCtor?: unknown;
    isSupported?: () => boolean;
  }): { show(raw: unknown): boolean; activeCount(): number; clear(): void };
};

const makeItem = (p: Partial<InboxItem> = {}): InboxItem => ({
  id: 'item-abc1',
  type: 'decide',
  goalId: null,
  reportId: null,
  handId: null,
  status: 'published',
  title: 'Merge rate-limit fix',
  detail: null,
  source: 'chief',
  badges: ['R1'],
  rLevel: 'R1',
  capability: 'files_code',
  options: null,
  whyNow: 'All tests passed',
  nudge: 3,
  landing: null,
  undo: null,
  createdAt: '2026-12-09T10:00:00.000Z',
  publishedAt: '2026-12-09T10:00:00.000Z',
  reaction: null,
  reactedAt: null,
  undoneAt: null,
  adversary: null,
  delivered: 3,
  seenAt: null,
  seeBy: null,
  nudgedAt: '2026-12-09T10:00:00.000Z',
  heldUntil: null,
  ...p,
});

test('Dock 红色数字角标：仅在线且非停止时显示未读数，超过 99 显示 99+', () => {
  assert.equal(notifyMod.dockBadgeText(null), '');
  assert.equal(notifyMod.dockBadgeText({ daemonUp: false, halted: false, unread: 3 }), '');
  assert.equal(notifyMod.dockBadgeText({ daemonUp: true, halted: true, unread: 3 }), '');
  assert.equal(notifyMod.dockBadgeText({ daemonUp: true, halted: false, unread: 0 }), '');
  assert.equal(notifyMod.dockBadgeText({ daemonUp: true, halted: false, unread: -2 }), '');
  assert.equal(notifyMod.dockBadgeText({ daemonUp: true, halted: false, unread: 4 }), '4');
  assert.equal(notifyMod.dockBadgeText({ daemonUp: true, halted: false, unread: 99 }), '99');
  assert.equal(notifyMod.dockBadgeText({ daemonUp: true, halted: false, unread: 120 }), '99+');
});

test('桌面原生通知封装：弹出时不主动打开窗口，仅在点击卡片时按安全路由跳转', () => {
  assert.equal(notifyMod.cleanNotificationPayload(null), null);
  assert.equal(notifyMod.cleanNotificationPayload({ title: 'Antevoro' }), null);
  assert.deepEqual(
    notifyMod.cleanNotificationPayload({ title: ' Antevoro · 发现 ', subtitle: '  标题\n换行 ', body: '详情', route: '../etc/passwd' }),
    { title: 'Antevoro · 发现', subtitle: '标题 换行', body: '详情', route: 'inbox', silent: true },
  );

  const created: Array<{ opts: Record<string, unknown>; shown: boolean; handlers: Record<string, () => void> }> = [];
  class FakeNotification {
    opts: Record<string, unknown>;
    shown = false;
    handlers: Record<string, () => void> = {};
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
      created.push(this);
    }
    on(event: string, fn: () => void) { this.handlers[event] = fn; }
    show() { this.shown = true; }
  }

  const clicked: string[] = [];
  const notifier = notifyMod.createNotifier({
    onClick: (route) => clicked.push(route),
    NotificationCtor: FakeNotification,
    isSupported: () => true,
  });

  assert.equal(notifier.show({ title: 'Antevoro · 要你决定', subtitle: '合并修复', body: '测试通过', route: 'inbox/item-1', silent: true }), true);
  assert.equal(created.length, 1);
  assert.equal(created[0]!.shown, true);
  assert.deepEqual(created[0]!.opts, { title: 'Antevoro · 要你决定', subtitle: '合并修复', body: '测试通过', silent: true });
  assert.deepEqual(clicked, [], '弹小通知时绝不自动打开主窗口');
  assert.equal(notifier.activeCount(), 1, '持有活跃引用，避免点击前被 GC');

  created[0]!.handlers.click?.();
  assert.deepEqual(clicked, ['inbox/item-1'], '点击卡片后才导航到对应条目');
  assert.equal(notifier.activeCount(), 0);

  const disabled = notifyMod.createNotifier({
    onClick: () => {},
    NotificationCtor: FakeNotification,
    isSupported: () => false,
  });
  assert.equal(disabled.show({ title: 'Antevoro', body: 'x' }), false);
});

test('notify.sock 与 NudgeDeliverer：桌面端在线时走原生通知卡片，离线时自动回退', async () => {
  const home = tmp('notify-flow');
  const sock = notifyMod.notifySocketPath(home);
  const store = new Store(join(home, 's.sqlite'));
  const received: DesktopNotifyPayload[] = [];
  const fallbacks: Array<{ title: string; subtitle: string; sound: boolean }> = [];
  const logs: string[] = [];

  const nudger = new NudgeDeliverer({
    store,
    config: { tier3: 'notification', larkChatId: null, larkUserId: null },
    log: (l) => logs.push(l),
    lang: () => 'zh',
    home,
    fallbackNotify: async (title, subtitle, sound) => { fallbacks.push({ title, subtitle, sound }); },
  });

  // 桌面端未启动时：sendDesktopNotification 立刻返回 false，NudgeDeliverer 回退到 fallbackNotify
  assert.equal(await sendDesktopNotification(sock, { title: 'Antevoro', subtitle: 'x', body: 'y', route: 'inbox', silent: true }, 200), false);
  nudger.deliver(makeItem({ id: 'item-off' }), 3, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0]!.sound, false);

  // 桌面端启动 notify.sock 后：第 3 档静默卡片、第 4 档带声卡片、汇总卡片都走桌面原生通知且不触发回退
  const srv = notifyMod.startNotifyServer(sock, (p) => { received.push(p); return true; });
  await new Promise((r) => setTimeout(r, 80));
  try {
    assert.equal((statSync(sock).mode & 0o777).toString(8), '600', 'notify.sock 仅本用户可连');

    nudger.deliver(makeItem({ id: 'item-t3', title: '有新发现' }), 3, 2);
    nudger.deliver(makeItem({ id: 'item-t4', title: '紧急截止' }), 4, 0);
    nudger.digest([makeItem({ id: 'item-d1', title: '汇总第一条' }), makeItem({ id: 'item-d2', title: '汇总第二条' })], 2, 3);
    nudger.digest([makeItem({ id: 'item-single', title: '仅一条汇总' })], 1, 3);
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(fallbacks.length, 1, '桌面端在线时不重复发 osascript 通知');
    assert.equal(received.length, 4);

    const t3 = received.find((r) => r.route === 'inbox/item-t3');
    assert.ok(t3);
    assert.equal(t3.silent, true);
    assert.equal(t3.subtitle, '有新发现');
    assert.match(t3.body, /另有 2 条没看过/);

    const t4 = received.find((r) => r.route === 'inbox/item-t4');
    assert.ok(t4);
    assert.equal(t4.silent, false, '第 4 档保留声音提醒');
    assert.equal(t4.subtitle, '紧急截止');

    const digestMulti = received.find((r) => r.route === 'inbox');
    assert.ok(digestMulti);
    assert.equal(digestMulti.silent, true);
    assert.match(digestMulti.subtitle, /2 条未读/);

    const digestOne = received.find((r) => r.route === 'inbox/item-single');
    assert.ok(digestOne, '汇总只有 1 条时点击直接跳到那一条');
    assert.equal(digestOne.silent, true);
  } finally {
    srv.stop();
    store.close();
  }
  assert.equal(existsSync(sock), false, '停止服务时清理 notify.sock');
});

test('未读角标计数：第 0 档不亮红点；第 1 档以上亮红点；看完后清零；重新定档再亮；处理后清零', async () => {
  const home = tmp('notify-unread');
  ensureInitialized(home);
  const ws = join(home, 'ws');
  mkdirSync(ws);
  writeFileSync(join(home, 'config.toml'), readFileSync(join(home, 'config.toml'), 'utf8').replace('roots = ["~/work"]', `roots = [${JSON.stringify(ws)}]`));
  const store = new Store(join(home, 'store.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const inbox = new Inbox({ store, guard, attention: () => 'focused', workspace: new Workspace([ws]), stateDir: join(home, 'state'), allowedHosts: [], log: () => {} });
  const h = createHandlers(home, 'zh');

  const r0 = await inbox.publish({ detail: null, whyNow: 'now', nudge: 0, goalId: null, handId: null, source: 'chief', memoryIds: [], type: 'finding', title: '静默条目' });
  assert.ok(r0.ok);
  let st = await h['tray.state'](null);
  assert.equal(st.ambient, 0);
  assert.equal(st.unread, 0);

  const r1 = await inbox.publish({ detail: null, whyNow: 'now', nudge: 1, goalId: null, handId: null, source: 'chief', memoryIds: [], type: 'finding', title: '提醒条目' });
  assert.ok(r1.ok);
  st = await h['tray.state'](null);
  assert.equal(st.ambient, 1);
  assert.equal(st.unread, 1);
  assert.equal((await h['inbox.list'](null)).open.find((i) => i.id === r1.itemId)?.unseen, true);

  // 看过后未读数归零，Dock 红点随之消失（菜单栏待处理总数仍保留直到用户反应）
  inbox.delivery.markSeen(new Date(Date.now() + 1000), [r1.itemId]);
  st = await h['tray.state'](null);
  assert.equal(st.ambient, 1);
  assert.equal(st.unread, 0);
  assert.equal((await h['inbox.list'](null)).open.find((i) => i.id === r1.itemId)?.unseen, false);

  // 重新定档后重新算作未读，Dock 红点再亮
  const renudged = inbox.delivery.nudge(r1.itemId, 2, undefined, '再次提醒', new Date(Date.now() + 2000));
  assert.ok(renudged.ok);
  st = await h['tray.state'](null);
  assert.equal(st.unread, 1);
  assert.equal((await h['inbox.list'](null)).open.find((i) => i.id === r1.itemId)?.unseen, true);

  // 处理后归零
  store.updateItem(r1.itemId, { status: 'reacted', reaction: 'C', reactedAt: new Date(Date.now() + 3000).toISOString() });
  st = await h['tray.state'](null);
  assert.equal(st.ambient, 0);
  assert.equal(st.unread, 0);
  store.close();
});
