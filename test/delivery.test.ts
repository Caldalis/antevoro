import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { renderMenubar } from '../src/daemon/menubar.ts';
import { introspect } from '../src/daemon/introspection.ts';
import type { InboxItem } from '../src/shared/types.ts';

// 投递队列（D70）。真实运行 20 天：16 次发布 9 次落在专注、第 3 档 0 次、一条安全修复等了 255 小时没人看到。
// 根子是投递绑死在发布那一刻、截断了就算了。这里钉住：差的那截等空档补、看过就不再投、没看到不算被无视。

function setup(start: 'focused' | 'gap' | 'away' = 'focused') {
  const dir = tmp('delivery');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const loud: Array<{ id: string; tier: number; others: number }> = [];
  const digests: Array<{ ids: string[]; unseen: number; tier: number }> = [];
  const state = { attention: start as 'focused' | 'gap' | 'away', halted: false };
  const nudger = {
    deliver: (i: InboxItem, tier: number, others = 0) => { loud.push({ id: i.id, tier, others }); },
    digest: (items: InboxItem[], unseen: number, tier: number) => { digests.push({ ids: items.map((i) => i.id), unseen, tier }); },
  };
  const inbox = new Inbox({ store, guard, attention: () => state.attention, workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, nudger: nudger as never, halted: () => state.halted, cli: '/opt/antevoro/bin/antevoro' });
  const file = (name: string) => readFileSync(join(dir, 'state', name), 'utf8');
  const base = { detail: null, whyNow: '为什么现在', goalId: DEFAULT_GOAL_ID, handId: null, source: 'chief', memoryIds: [] };
  const pub = async (title: string, nudge: number, extra: Record<string, unknown> = {}) => { const r = await inbox.publish({ ...base, type: 'finding', title, nudge, ...extra }); assert.ok(r.ok, JSON.stringify(r)); return r.itemId; };
  const later = (min: number) => new Date(Date.now() + min * 60_000);
  return { dir, store, inbox, loud, digests, state, file, pub, later };
}

test('投递：专注时先到第 1 档；下一个空档把所有没看过的合成一条汇总，全部到第 3 档', async () => {
  const { store, inbox, loud, digests, state, pub, later } = setup('focused');
  const a = await pub('安全修复备好了', 3);
  const b = await pub('文档有六处对不上', 3);
  assert.deepEqual([store.getItem(a)!.delivered, store.getItem(b)!.delivered], [1, 1]);
  assert.equal(loud.length, 0, '专注时不响');

  inbox.delivery.settle(later(30));
  assert.equal(digests.length, 0, '还在专注：不投汇总');

  state.attention = 'gap';   // 回来、解锁、开终端
  inbox.delivery.settle(later(31));
  assert.deepEqual(digests, [{ ids: [a, b], unseen: 2, tier: 3 }], '一条汇总，两条都在里面');
  assert.deepEqual([store.getItem(a)!.delivered, store.getItem(b)!.delivered], [3, 3], '汇总即投到第 3 档');
  assert.equal(loud.length, 0, '汇总不再逐条响');
  inbox.delivery.settle(later(32));
  assert.equal(digests.length, 1, '都到过第 3 档，同一个空档不重复');

  const c = await pub('第三条', 3);
  assert.equal(store.getItem(c)!.delivered, 2, '刚响过：这条先到第 2 档');
  inbox.delivery.markSeen(later(41));
  inbox.delivery.settle(later(50));
  assert.equal(digests.length, 1, '用户看过收件箱了，不再汇总');
  store.close();
});

test('投递：离开时也发汇总，不拖到回来才说', async () => {
  const { store, inbox, digests, state, pub, later } = setup('focused');
  const a = await pub('第一条', 3);
  const b = await pub('第二条', 3);
  state.attention = 'away';
  inbox.delivery.settle(later(5));
  assert.deepEqual(digests.map((d) => d.ids), [[a, b]]);
  assert.deepEqual([store.getItem(a)!.delivered, store.getItem(b)!.delivered], [3, 3]);
  store.close();
});

test('投递：四档各有各的出口——0 不亮菜单栏，1 进菜单栏的数，2 进终端那一行，看过那一行就清', async () => {
  const { inbox, state, file, pub, later } = setup('focused');
  await pub('只进收件箱的', 0);
  assert.equal(file('badge.txt'), '', '第 0 档不进菜单栏的数');
  assert.equal(file('line.txt'), '');
  assert.match(file('menubar.txt'), /^\| templateImage=\S+\n---\n· \[Finding\] 只进收件箱的/, '但点开菜单能看到它，带一个点表示没亮过');

  await pub('菜单栏那档的', 1);
  assert.equal(file('badge.txt'), 'antevoro Inbox: 1 finding (antevoro inbox)\n');
  assert.equal(file('line.txt'), '', '第 1 档不进终端那一行');
  assert.match(file('menubar.txt'), /^1 \| templateImage=\S+\n/);

  await pub('空档一行的', 2);
  assert.equal(file('line.txt'), '', '专注时第 2 档先到 1');
  state.attention = 'gap';
  inbox.renderBadge();
  assert.equal(file('line.txt'), 'antevoro: 1 finding waiting (menubar icon, or antevoro inbox)\n');
  assert.equal(file('badge.txt'), 'antevoro Inbox: 2 findings (antevoro inbox)\n');

  inbox.delivery.markSeen(later(1));
  inbox.renderBadge();
  assert.equal(file('line.txt'), '', '看过了，那一行不再打');
  assert.equal(file('badge.txt'), 'antevoro Inbox: 2 findings (antevoro inbox)\n', '菜单栏的数还在：没反应的还等着');
  assert.match(file('alive'), /^\d{4}-\d\d-\d\dT/);
});

test('投递：see_by 到点还没看到，下一个空档进汇总按第 3 档投一次；看到过就不投；不是时间的被拒', async () => {
  const { store, inbox, digests, state, pub, later } = setup('focused');
  const due = later(60).toISOString();
  const a = await pub('同事要的表今天截止', 1, { seeBy: due });
  const seen = await pub('另一条也有时限', 1, { seeBy: due });
  store.updateItem(seen, { seenAt: later(5).toISOString() });
  state.attention = 'gap';
  inbox.delivery.settle(later(30));
  assert.equal(digests.length, 0, '还没到时限');
  inbox.delivery.settle(later(61));
  assert.deepEqual(digests.map((d) => [d.ids, d.tier]), [[[a], 3]], '到时限、没看到的那条进汇总；看到过的不进');
  assert.equal(store.getItem(a)!.nudge, 1, '心智给的档没被改写');
  const bad = await inbox.publish({ detail: null, whyNow: 'w', goalId: null, handId: null, source: 'chief', memoryIds: [], type: 'finding', title: 'x', nudge: 1, seeBy: '明天下午' });
  assert.ok(!bad.ok && /see_by/.test(bad.rejected));
  store.close();
});

test('投递：每天第 3 档用完的不丢，第二天空档汇总接着投', async () => {
  const { store, inbox, digests, pub, later } = setup('gap');
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) { ids.push(await pub(`第 ${i} 条`, 3)); inbox.delivery.settle(later(10 * (i + 1))); }
  assert.deepEqual(ids.map((id) => store.getItem(id)!.delivered), [3, 3, 3], '今天三次都到了第 3 档');
  const d = await pub('第四条', 3);
  inbox.delivery.settle(later(60));
  assert.equal(store.getItem(d)!.delivered, 2);
  assert.equal(store.getItem(d)!.nudge, 3, '想要的档还记着');
  inbox.delivery.settle(later(24 * 60 + 60));
  assert.equal(store.getItem(d)!.delivered, 3, '第二天进汇总补上');
  assert.ok(digests.some((x) => x.ids.includes(d)));
  store.close();
});

test('压后：到点身体放回收件箱重新投；用户说以后再说的由心智用 nudge_item 端回来', async () => {
  const { store, inbox, file, pub, later } = setup('focused');
  const a = await pub('等门解除再说', 1);
  const r = inbox.hold(a, later(60).toISOString(), '现在端也做不了');
  assert.ok(r.ok);
  inbox.renderBadge();
  assert.equal(file('badge.txt'), '');
  assert.match(file('menubar.txt'), /1 held\n--\[Finding\] 等门解除再说 \(until /);
  inbox.delivery.settle(later(30));
  assert.equal(store.getItem(a)!.status, 'held');
  inbox.delivery.settle(later(61));
  const back = store.getItem(a)!;
  assert.equal(back.status, 'published'); assert.equal(back.heldUntil, null); assert.equal(back.delivered, 1);
  inbox.renderBadge();
  assert.equal(file('badge.txt'), 'antevoro Inbox: 1 finding (antevoro inbox)\n');

  store.updateItem(a, { status: 'held', reaction: 'L', reactedAt: later(62).toISOString(), heldUntil: null });   // 用户 L
  inbox.delivery.settle(later(24 * 60));
  assert.equal(store.getItem(a)!.status, 'held', '没有时限的不会自己回来');
  const n = inbox.nudge(a, 2, undefined, '他刚合完相关的分支，现在是时候');
  assert.ok(n.ok && n.wanted === 2 && n.delivered === 1 && /下一个空档/.test(String(n.note)));
  const again = store.getItem(a)!;
  assert.equal(again.status, 'published'); assert.equal(again.reaction, null); assert.equal(again.whyNow, '他刚合完相关的分支，现在是时候');
  store.close();
});

test('nudge_item：没看到的往上调；看过之后重新定档算一次新的问；关掉的不能再投；旁路的最高第 2 档', async () => {
  const { store, inbox, loud, state, pub, later } = setup('focused');
  const a = await pub('没人看到的发现', 0);
  inbox.delivery.markSeen(later(1));
  state.attention = 'gap';
  const up = inbox.nudge(a, 3, later(120).toISOString(), '今天截止');
  assert.ok(up.ok && up.delivered === 3, '看过也照投：这是心智新的一次问');
  assert.deepEqual(loud.map((l) => l.tier), [3]);
  assert.equal(store.getItem(a)!.seeBy, later(120).toISOString().slice(0, 16) + store.getItem(a)!.seeBy!.slice(16));
  assert.ok(!inbox.nudge(a, 1, 'not-a-date', 'x').ok);
  store.updateItem(a, { status: 'reacted', reaction: 'C' });
  assert.match((inbox.nudge(a, 3, undefined, 'x') as { rejected: string }).rejected, /已经 C/);
  const s = await pub('旁路看到的', 1);
  store.updateItem(s, { badges: ['旁路'] });
  const capped = inbox.nudge(s, 4, undefined, 'x');
  assert.ok(capped.ok && capped.wanted === 2);
  store.close();
});

test('看到：收件箱看全部、菜单栏只算列出来的；状态类看过即关；直接插进库的状态条目下一次渲染就进菜单栏', async () => {
  const { store, inbox, file, pub, later } = setup('focused');
  for (let i = 0; i < 13; i++) await pub(`发现 ${String(i).padStart(2, '0')}`, 1);
  const ts = new Date().toISOString();
  store.insertItem({ id: 'item-status', type: 'status', goalId: null, reportId: null, handId: null, status: 'published', title: '心智连不上模型', detail: null, source: 'daemon', badges: [], rLevel: null, capability: null, options: null, whyNow: 'w', nudge: 1, landing: null, undo: null, createdAt: ts, publishedAt: ts, reaction: null, reactedAt: null });
  inbox.renderBadge();
  assert.equal(store.getItem('item-status')!.delivered, 1, '身体自己放的状态条目也走投递');
  assert.match(file('badge.txt'), /13 findings, 1 status/);
  assert.match(file('menubar.txt'), /2 more items: open Inbox/);
  assert.equal(inbox.delivery.markSeen(later(1), 'menu'), 12);
  const open = store.listItems({ status: ['published'] });
  assert.equal(open.filter((i) => i.seenAt).length, 12);
  assert.equal(store.getItem('item-status')!.status, 'published', '状态条目排在最后，没列出来就不算看过');
  inbox.delivery.markSeen(later(2), 'all');
  assert.equal(store.getItem('item-status')!.reaction, 'seen');
  assert.equal(store.listItems({ status: ['published'] }).every((i) => i.seenAt), true);
  store.close();
});

test('菜单栏：每类条目带能点的反应；看全貌/R3/看改动/自己答走桌面端，全程不开终端；标题里的竖线、换行、开头的横线不破坏格式', () => {
  const now = new Date().toISOString();
  const item = (p: Partial<InboxItem>): InboxItem => ({ id: 'item-x', type: 'finding', goalId: null, reportId: null, handId: null, status: 'published', title: 't', detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 1, delivered: 1, landing: null, undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, ...p });
  const merge = JSON.stringify({ kind: 'git.merge', repo: '/r', worktree: '/w', branch: 'work/a', into: 'main' });
  const out = renderMenubar({
    cli: '/Users/a b/bin/antevoro', more: 0, held: [], ambient: 4, halted: false,
    items: [
      item({ id: 'item-d', type: 'decide', title: '--合并 | 限流\n改动', whyNow: '你刚提交了相关的文件', badges: ['R1', '机器✓'], rLevel: 'R1', landing: merge }),
      item({ id: 'item-r3', type: 'decide', title: '推 main', rLevel: 'R3', landing: JSON.stringify({ kind: 'git.push', repo: '/r', remote: 'origin', branch: 'main', localSha: 'a', remoteSha: 'b', shared: true }) }),
      item({ id: 'item-f', type: 'finding', title: '文档对不上' }),
      item({ id: 'item-q', type: 'question', title: '你在做哪个？', options: ['甲', '乙', '都不对', '我自己说'] }),
      item({ id: 'item-c', type: 'candidate', title: '保持文档一致' }),
    ],
  });
  const lines = out.split('\n');
  assert.equal(lines[0], `4 | templateImage=${readFileSync(new URL('../assets/menubar.png', import.meta.url)).toString('base64')}`, '标题行带的是 assets 里那张标志');
  assert.ok(lines.includes('[Decision] 合并 ｜ 限流 改动'), out);
  assert.ok(lines.includes('--Why now: 你刚提交了相关的文件 | color=gray'));
  assert.ok(lines.includes('--R1 · 机器✓ | color=gray'));
  assert.ok(lines.includes('--Approve | bash="/Users/a b/bin/antevoro" param1="react" param2="--id" param3="item-d" param4="Y" param5="--notify" terminal=false refresh=true'));
  assert.ok(lines.includes('--View diff | bash="/Users/a b/bin/antevoro" param1="desktop" param2="inbox/item-d/diff" terminal=false'));
  assert.ok(lines.includes('--View details | bash="/Users/a b/bin/antevoro" param1="desktop" param2="inbox/item-d" terminal=false'));
  assert.ok(lines.some((l) => l.startsWith('--Confirm execution') && l.includes('param1="desktop" param2="inbox/item-r3/confirm" terminal=false')));
  assert.ok(!lines.some((l) => l.includes('"item-r3" param4="Y"')), 'R3 不能在菜单里一点就落地');
  assert.ok(lines.includes('--Already knew | bash="/Users/a b/bin/antevoro" param1="react" param2="--id" param3="item-f" param4="A" param5="--notify" terminal=false refresh=true'));
  assert.ok(lines.some((l) => l.startsWith('--B. 乙 |') && l.includes('param4="=2"')));
  assert.equal(lines.filter((l) => l.startsWith('--Write my own')).length, 1, '末尾的"我自己说"不重复渲染');
  assert.ok(lines.includes('--Write my own | bash="/Users/a b/bin/antevoro" param1="desktop" param2="inbox/item-q/answer" terminal=false'));
  assert.ok(lines.some((l) => l.startsWith('--Adopt goal |') && l.includes('"item-c" param4="Y"')));
  assert.ok(lines.includes('Open Inbox | bash="/Users/a b/bin/antevoro" param1="desktop" param2="inbox" terminal=false'));
  assert.ok(lines.includes('Overview | bash="/Users/a b/bin/antevoro" param1="desktop" param2="overview" terminal=false'));
  assert.ok(lines.includes('Emergency Stop | bash="/Users/a b/bin/antevoro" param1="stop" param2="--notify" terminal=false refresh=true'));
  assert.ok(!out.includes('terminal=true'), '菜单栏全部改走桌面端或后台通知，不再弹终端');
  for (const l of lines) assert.ok(l === '' || l === '---' || l === '-----' || !/^-{3,}/.test(l), `不该有被当成分隔线的行：${l}`);
  const halted = renderMenubar({ cli: 'antevoro', more: 0, held: [], ambient: 0, halted: true, items: [] });
  assert.match(halted, /^Paused \| sfimage=pause\.circle\.fill sfcolor=red/);
  assert.match(halted, /Resume \| bash="antevoro" param1="resume" param2="--notify" terminal=false refresh=true/);
  const zhOut = renderMenubar({ cli: 'antevoro', more: 0, held: [], ambient: 0, halted: true, items: [], lang: 'zh' });
  assert.match(zhOut, /^停 \| sfimage=pause\.circle\.fill sfcolor=red/);
  assert.match(zhOut, /解除停止 \| bash="antevoro" param1="resume" param2="--notify" terminal=false refresh=true/);
});

test('自省的账：点开菜单栏的次数进通道状态', async () => {
  const { dir, store, inbox, pub } = setup('focused');
  await pub('x', 1);
  inbox.renderBadge();
  store.insertSignal({ id: 's-menu', ts: new Date().toISOString(), source: 'user', type: 'inbox.read', key: 'menubar', summary: '用户点开了菜单栏', salience: 0 });
  store.insertSignal({ id: 's-cli', ts: new Date().toISOString(), source: 'user', type: 'inbox.read', summary: '用户看了收件箱', salience: 0 });
  const r = introspect(store, new Date(Date.now() + 1000), new Guard(store).values(), 7, dir);
  assert.match(r.channels.find((c) => c.tier === 1)!.note, /用户点开菜单栏 1 次/);
  store.close();
});

test('摘要：收件箱每条写明想要的档、已投的档、看没看到；反应那一行写明是哪一次投递换来的', async () => {
  const { dir, store, inbox, state, pub, later } = setup('focused');
  const a = await pub('安全修复备好了', 3);
  const b = await pub('只进收件箱的', 0);
  const held = await pub('压后的那条', 1);
  inbox.hold(held, later(600).toISOString(), '等他合完分支');
  state.attention = 'gap';
  inbox.delivery.settle(later(2));
  const guard = new Guard(store);
  const { renderDigest } = await import('../src/daemon/digest.ts');
  const render = (now: Date) => renderDigest(store, { wakeId: 'w', now, reasons: ['r'], flags: {}, attention: { state: 'focused', idleMinutes: 0 }, guardCtx: guard.context(now, 'focused'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) });
  const before = render(later(3));
  assert.match(before, /published 未反应 2（其中用户还没看到的 2），held 1/);
  assert.match(before, /安全修复备好了（.*）——第 3 档；用户还没看到（发出 /);
  assert.match(before, /只进收件箱的（.*）——第 0 档；用户还没看到/);
  assert.match(before, /- 压后 \[finding\] 压后的那条（.*）——到 .* 身体自动放回收件箱/);
  assert.ok(b);

  store.updateItem(a, { status: 'reacted', reaction: 'C', reactedAt: later(3).toISOString(), seenAt: later(2.5).toISOString() });
  const after = render(later(4));
  assert.match(after, /C 「安全修复备好了」（finding，.*）——投递：第 1 档 \d\d:\d\d（专注时）、第 3 档 \d\d:\d\d（空档时）；\d\d:\d\d 看到；反应在最后一次投递（第 3 档）之后 1 分钟/);
  store.close();
});

test('投递：取代旧条目时不重复记账（撤旧条目会先触发一次渲染补投）', async () => {
  const { store, inbox, state, pub } = setup('away');
  const old = await pub('旧的', 2);
  state.attention = 'away';
  const r = await inbox.publish({ detail: null, whyNow: 'w', goalId: DEFAULT_GOAL_ID, handId: null, source: 'chief', memoryIds: [], type: 'finding', title: '新的', nudge: 2, replaces: old });
  assert.ok(r.ok);
  assert.equal(store.listAttention(50).filter((a) => a.nudgeItemId === r.itemId).length, 1);
  store.close();
});
