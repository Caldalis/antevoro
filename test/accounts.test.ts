import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Memory } from '../src/daemon/memory.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { reviewMemory } from '../src/daemon/memory-review.ts';
import { storeAsOf } from '../src/daemon/asof.ts';
import { introspect, wakeCause } from '../src/daemon/introspection.ts';
import { computeMetrics } from '../src/daemon/metrics.ts';
import { renderDigest } from '../src/daemon/digest.ts';
import { dispatchToolCall } from '../src/daemon/tools/index.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';
import { getTextContent } from './support/tool-response.ts';
import { DEFAULT_GUARD, type InboxItem, type MemoryEntry, type WakeRecord } from '../src/shared/types.ts';

// 阶段 III 第二批：记忆的账与自省的账。身体只算事实，判断归心智。

const NOW = new Date('2026-10-31T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const D = 86_400_000, H = 3_600_000;

function fresh() {
  const dir = tmp('accounts');
  const store = new Store(join(dir, 's.sqlite'));
  return { dir, store, memory: new Memory(store, dir) };
}
const mem = (store: Store, id: string, p: Partial<MemoryEntry>): void => store.insertMemory({
  id, layer: 'fact', text: `事实 ${id}`, sourceType: 'observed', sourceRef: null, confidence: 0.8, by: 'chief', goalId: null, tags: [],
  status: 'active', supersedes: null, supersededBy: null, createdAt: ago(1 * D), archivedAt: null, archivedWhy: null, recallCount: 0, lastRecalledAt: null, ...p,
});
const item = (store: Store, id: string, p: Partial<InboxItem>): void => store.insertItem({
  id, type: 'finding', goalId: null, reportId: null, handId: null, status: 'published', title: `条目 ${id}`, detail: null, source: 'hand:h', badges: [], rLevel: null, capability: null,
  options: null, whyNow: 'w', nudge: 1, landing: null, undo: null, createdAt: ago(2 * H), publishedAt: ago(2 * H), reaction: null, reactedAt: null, undoneAt: null, adversary: null, ...p,
});
function wake(store: Store, id: string, ts: string, p: { flags?: WakeRecord['flags']; endedWith?: WakeRecord['endedWith']; reason?: unknown; tools?: string[]; urgent?: boolean }): void {
  store.insertWake({ id, ts, reason: p.reason ?? ['r'], urgent: !!p.urgent, digestHash: '', flags: p.flags ?? {} });
  store.finishWake(id, { selfNote: null, tokens: 10, durationMs: 1000, outcome: 'ok', toolCallCount: p.tools?.length ?? 0, endedWith: p.endedWith ?? 'sleep', sleepUntil: null });
  for (const t of p.tools ?? []) store.insertToolCall({ id: `tc-${id}-${t}-${Math.random().toString(36).slice(2, 5)}`, wakeId: id, ts, tool: t, args: {}, outcome: 'accepted', result: { ok: true }, whyRejected: null, durationMs: 1 });
}

test('记忆的账：久没回想、来源失效（id 与路径）、疑似矛盾、取代链、体积', () => {
  const { dir, store } = fresh();
  const root = join(dir, 'ws'); mkdirSync(join(root, 'repo'), { recursive: true }); writeFileSync(join(root, 'repo', 'README.md'), 'x');
  mem(store, 'mem-stale', { confidence: 0.5, createdAt: ago(40 * D) });
  mem(store, 'mem-sure', { confidence: 0.9, createdAt: ago(40 * D) });
  mem(store, 'mem-fresh', { confidence: 0.5, createdAt: ago(40 * D), lastRecalledAt: ago(2 * D), recallCount: 3 });
  mem(store, 'mem-hand', { sourceRef: 'hand-gone-abc 的报告' });
  mem(store, 'mem-path', { sourceRef: `${join(root, 'repo', 'README.md')} 与 /nonexistent/dir/file.md；repo/README.md 也看过；git status/diff 不是路径` });
  mem(store, 'mem-v1', { createdAt: ago(10 * D), status: 'superseded', supersededBy: 'mem-v2' });
  mem(store, 'mem-v2', { createdAt: ago(5 * D), status: 'superseded', supersedes: 'mem-v1', supersededBy: 'mem-v3' });
  mem(store, 'mem-v3', { createdAt: ago(1 * D), supersedes: 'mem-v2', sourceRef: '取代 mem-v2' });
  mem(store, 'mem-neg-a', { tags: ['部署'], text: 'corporate-web 的 dev 环境已经上线到新集群' });
  mem(store, 'mem-neg-b', { tags: ['部署'], text: 'corporate-web 的 dev 环境没有上线到新集群' });
  mem(store, 'mem-num-a', { tags: ['安全'], text: '服务器有 5 个 admin GET 接口匿名可读，会泄露未发布内容' });
  mem(store, 'mem-num-b', { tags: ['安全'], text: '服务器有 7 个 admin GET 接口匿名可读，会泄露未发布内容' });
  mem(store, 'mem-other', { tags: ['安全'], text: '用户习惯用 pnpm，不用 npm' });
  store.appendEpisode({ ts: NOW.toISOString(), kind: 'system', refId: null, text: 'e', meta: {} });

  const r = reviewMemory(store, NOW, [root]);
  assert.deepEqual(r.stale.map((s) => s.id), ['mem-stale'], '可信度高的、最近回想过的都不算久没回想');
  assert.equal(r.stale[0]!.idleDays, 40);
  assert.deepEqual(r.dangling.map((d) => [d.id, d.ref]).sort(), [['mem-hand', 'hand-gone-abc'], ['mem-path', '/nonexistent/dir/file.md']], '存在的路径、工作区相对路径、status/diff 这种词组都不报；来源已被取代的 mem-v2 是版本链不是失效');
  assert.ok(r.dangling.find((d) => d.id === 'mem-hand')!.why.includes('手的记录不存在'));
  const kinds = new Map(r.conflicts.map((c) => [[c.a, c.b].sort().join('|'), c.why]));
  assert.equal(kinds.get('mem-neg-a|mem-neg-b'), '一条多了否定');
  assert.equal(kinds.get('mem-num-a|mem-num-b'), '数字不同');
  assert.ok(!r.conflicts.some((c) => c.a === 'mem-other' || c.b === 'mem-other'), '不相似的不算');
  assert.deepEqual(r.chains, [{ id: 'mem-v3', versions: 3, since: ago(10 * D) }]);
  assert.equal(r.volume.facts, 11); assert.equal(r.volume.superseded, 2); assert.equal(r.volume.neverRecalled, 10); assert.equal(r.volume.episodes, 1); assert.ok(r.volume.dbMb > 0);
  assert.ok(r.lines.some((l) => l.startsWith('久没回想')) && r.lines.some((l) => l.startsWith('来源失效')) && r.lines.some((l) => l.startsWith('疑似矛盾')) && r.lines.some((l) => l.startsWith('取代链')) && r.lines.at(-1)!.startsWith('体积'));

  const then = reviewMemory(storeAsOf(store, ago(3 * D)), new Date(ago(3 * D)), [root]);
  assert.deepEqual(then.chains, [{ id: 'mem-v2', versions: 2, since: ago(10 * D) }], '回放按那一刻看：mem-v3 还没记，mem-v2 还活着');
  assert.equal(then.volume.superseded, 1);
  store.close();
});

test('自省的账：无决定的唤醒按原因分、被无视的条目、看收件箱的时段、整理连续天数、与上周比', () => {
  const { store } = fresh();
  // 上周：3 次唤醒 1 个有用决定（3.0）；本周：6 次唤醒 3 个有用决定（2.0），比上周降
  for (let i = 0; i < 3; i++) wake(store, `wake-p${i}`, ago(10 * D + i * H), { tools: ['recall', 'sleep'] });
  item(store, 'item-p', { type: 'decide', status: 'reacted', reaction: 'Y', createdAt: ago(10 * D), publishedAt: ago(10 * D), reactedAt: ago(10 * D - H) });
  wake(store, 'wake-c-err', ago(3 * D + 2 * H), { flags: { consolidation: true }, endedWith: 'error', reason: ['每日整理：…'] });
  wake(store, 'wake-c-ok', ago(3 * D), { flags: { consolidation: true }, tools: ['recall', 'remember', 'sleep'] });
  wake(store, 'wake-c-ok2', ago(2 * D), { flags: { consolidation: true }, tools: ['remember', 'sleep'] });
  wake(store, 'wake-c-ok3', ago(1 * D), { flags: { consolidation: true }, tools: ['remember', 'sleep'] });
  wake(store, 'wake-boot', ago(2 * H), { reason: ['daemon 重启了'], tools: ['sleep'] });
  wake(store, 'wake-told', ago(1 * H), { reason: ['用户说了一句话：看看'], tools: ['publish', 'sleep'], urgent: true });
  for (const [id, r] of [['item-y1', 'Y'], ['item-y2', 'C'], ['item-y3', 'D'], ['item-n', 'N']] as const) item(store, id, { status: 'reacted', reaction: r, createdAt: ago(5 * H), publishedAt: ago(5 * H), reactedAt: ago(4 * H) });
  item(store, 'item-ignored', { nudge: 2, createdAt: ago(30 * H), publishedAt: ago(30 * H), seenAt: ago(28 * H) });
  item(store, 'item-unseen', { nudge: 3, delivered: 1, createdAt: ago(31 * H), publishedAt: ago(31 * H) });
  item(store, 'item-seen-today', { createdAt: ago(40 * H), publishedAt: ago(40 * H), seenAt: ago(2 * H) });
  item(store, 'item-recent', { createdAt: ago(1 * H), publishedAt: ago(1 * H) });
  item(store, 'item-status', { type: 'status', createdAt: ago(40 * H), publishedAt: ago(40 * H) });
  item(store, 'item-dropped', { status: 'dropped', createdAt: ago(2 * D), publishedAt: ago(2 * D) });
  store.appendEpisode({ ts: ago(10 * H), kind: 'system', refId: 'item-dropped', text: '心智撤掉了「x」：没人理（用户看到后一天以上没有反应，记为被无视）', meta: { ignored: true } });
  item(store, 'item-dropped-unseen', { status: 'dropped', createdAt: ago(2 * D), publishedAt: ago(2 * D) });
  store.appendEpisode({ ts: ago(10 * H), kind: 'system', refId: 'item-dropped-unseen', text: '心智撤掉了「y」：过期（用户从没看到过它：没送到，不算被无视）', meta: { ignored: false, unseen: true } });
  store.appendEpisode({ ts: ago(9 * H), kind: 'system', refId: null, text: '守卫挡下一次唤醒：安静时段（r）', meta: {} });
  const at = (h: number) => { const d = new Date(NOW); d.setHours(h, 5, 0, 0); return d.toISOString(); };
  for (const h of [9, 9, 21]) store.insertAttention({ ts: at(h), state: 'gap', source: 'inbox', inboxReadAt: at(h), nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
  store.insertAttention({ ts: ago(5 * H), state: 'gap', source: 'nudge', inboxReadAt: null, nudgeTier: 2, nudgeItemId: 'item-y1', reactedAfterMs: 3 * 60_000 });

  const r = introspect(store, NOW, DEFAULT_GUARD);
  assert.equal(r.now.wakes, 6); assert.equal(r.previous.wakes, 3);
  assert.equal(r.now.wakesPerUsefulDecision, 2); assert.equal(r.previous.wakesPerUsefulDecision, 3);
  assert.deepEqual(Object.fromEntries(r.idleWakes.map((c) => [c.cause, c.count])), { 'daemon 启动': 1, '出错结束': 1 }, 'remember 与 publish 算决定；只 sleep 的按原因分');
  assert.deepEqual(r.ignored.map((i) => [i.id, i.status, i.tier]), [['item-ignored', 'open', 2], ['item-dropped', 'dropped', 1]], 'status 条目、刚发的、今天才看到的都不算');
  assert.deepEqual(r.unseen.map((i) => [i.id, i.tier, i.delivered]), [['item-unseen', 3, 1]], '发出一天以上、从没被看到：是没送到，不是被无视');
  assert.equal(r.unseenDropped, 1);
  assert.deepEqual(r.inboxHours, [{ hour: 9, reads: 2 }, { hour: 21, reads: 1 }]);
  assert.equal(r.droppedByGuard, 1);
  assert.deepEqual(r.now.consolidation, { streakDays: 3, lastOkAt: ago(1 * D), failed: 1 });
  assert.deepEqual(r.now.tiers[1], { tier: 2, delivered: 1, reacted: 1, medianDelayMin: 3 });
  const text = r.lines.join('\n');
  assert.match(text, /近 7 天唤醒 6（上周 3）：没做任何决定的 2（(出错结束 1、daemon 启动 1|daemon 启动 1、出错结束 1)）/);
  assert.match(text, /每个有用决定背后的唤醒数 2（上周 3，比上周降）/);
  assert.match(text, /已连续 3 天成功/);
  assert.match(text, /被无视（用户看到了、一天以上没理）：收件箱里 1 条（item-ignored「条目 item-ignored」30 小时、第 2 档）；近 7 天撤掉时记为被无视的 1 条/);
  assert.match(text, /没送到（发出一天以上、用户一次都没看到）：收件箱里 1 条（item-unseen「条目 item-unseen」31 小时、想要第 3 档、投到第 1 档）；近 7 天有 1 条撤掉时用户从没看到过。这不是被无视/);
  assert.match(text, /用户看收件箱：两周内 3 次，集中在 9 点（2 次）、21 点（1 次）；没有设安静时段/);
  assert.match(text, /守卫挡下 1 次/);
  const quiet = introspect(store, NOW, { ...DEFAULT_GUARD, quietHours: [{ from: '23:00', to: '07:00' }] });
  assert.match(quiet.lines.join('\n'), /守卫安静时段 23:00-07:00/);

  const m = computeMetrics(store, ago(20 * D));
  assert.equal(m.consolidation.streakDays, 3);
  store.close();
});

test('整理连续天数：断一天就从头数', () => {
  const { store } = fresh();
  const noon = (daysAgo: number) => { const d = new Date(NOW); d.setDate(d.getDate() - daysAgo); d.setHours(12, 0, 0, 0); return d.toISOString(); };
  for (const d of [6, 5, 3, 2, 1]) wake(store, `wake-c${d}`, noon(d), { flags: { consolidation: true }, tools: ['sleep'] });
  wake(store, 'wake-c0', noon(0), { flags: { consolidation: true }, endedWith: 'error' });
  assert.equal(computeMetrics(store, noon(30)).consolidation.streakDays, 3, '1、2、3 天前连着；4 天前没有');
  store.close();
});

test('唤醒的原因归类', () => {
  const w = (reason: unknown, flags: WakeRecord['flags'] = {}, endedWith: WakeRecord['endedWith'] = 'sleep'): WakeRecord => ({ id: 'w', ts: '', reason, urgent: false, flags, selfNote: null, tokens: null, durationMs: null, outcome: null, toolCallCount: 0, endedWith, sleepUntil: null, threadId: null, turnId: null, toolsHash: null });
  assert.equal(wakeCause(w(['用户说了一句话：x'])), '用户说话');
  assert.equal(wakeCause(w(['用户反应了：1Y'])), '用户反应');
  assert.equal(wakeCause(w(['手 hand-abc finished（goal-help）：x'])), '手停了');
  assert.equal(wakeCause(w(['daemon 重启了'])), 'daemon 启动');
  assert.equal(wakeCause(w(['sleep until：等手'])), '自己约的 sleep until');
  assert.equal(wakeCause(w(['以下是被推迟的唤醒原因（守卫限流）：', '每日整理：…'], { consolidation: true })), '每日整理');
  assert.equal(wakeCause(w(['太久没醒，身体确认一下你还在'], { heartbeat: true })), '兜底心跳');
  assert.equal(wakeCause(w(['试用期到了（at）'])), '自己约的触发器');
  assert.equal(wakeCause(w(['x'], {}, 'error')), '出错结束');
});

test('记忆的账：易过期的事实超过 14 天没核对才列，核对过的降噪；带引用的记忆附上原记录摘录', () => {
  const { store } = fresh();
  mem(store, 'mem-vol-old', { volatile: true, createdAt: ago(30 * D) });
  mem(store, 'mem-vol-fresh', { volatile: true, createdAt: ago(30 * D), verifiedAt: ago(3 * D) });
  mem(store, 'mem-vol-new', { volatile: true, createdAt: ago(2 * D) });
  mem(store, 'mem-plain', { createdAt: ago(30 * D), confidence: 0.9 });
  const handEp = store.appendEpisode({ ts: ago(1 * D), kind: 'report', refId: 'hand-1', text: '测试通过，依赖仍是 pnpm 9', meta: {} });
  mem(store, 'mem-ev', { sourceRef: `ep-nope 与 ${handEp}`, verifiedAt: null });
  mem(store, 'mem-ev-done', { sourceRef: handEp, verifiedAt: ago(1 * D) });

  const r = reviewMemory(store, NOW);
  assert.deepEqual(r.volatile.map((v) => v.id), ['mem-vol-old'], '核对过的不久、刚记的不久、非易过期的不算');
  assert.equal(r.volatile[0]!.days, 30);
  assert.equal(r.volatile[0]!.verifiedAt, null);
  assert.ok(!r.stale.some((s) => s.id.startsWith('mem-vol')), '易过期的从"久没回想"里拿掉，不重复报');
  assert.equal(r.evidence.length, 1, '近一个月核对过的不进证据摘录');
  assert.equal(r.evidence[0]!.id, 'mem-ev');
  assert.equal(r.evidence[0]!.ref, handEp, '引用串里第一个能在库里找到的记录：ep-不存在 跳过，落到真经历');
  assert.match(r.evidence[0]!.note, /测试通过/);
  assert.ok(r.lines.some((l) => l.startsWith('易过期、久没核对')) && r.lines.some((l) => l.startsWith('证据摘录')));
  store.close();
});

test('记忆的账：易过期候选、无佐证的"你说"；有近期用户信号或编辑记录的才认', () => {
  const { store } = fresh();
  mem(store, 'mem-cand', { text: '本月的打包产物是 13.0 版本', createdAt: ago(2 * D) });
  mem(store, 'mem-cand-vol', { text: '当前版本 1.2.3', volatile: true, createdAt: ago(2 * D) });
  mem(store, 'mem-said-ok', { text: '用户偏好中文', sourceType: 'user_said', createdAt: ago(2 * D) });
  mem(store, 'mem-said-bad', { text: '用户同意把 X 上线', sourceType: 'user_said', createdAt: ago(6 * D) });
  mem(store, 'mem-edited-ok', { text: '用户把工作区改到 ~/code', sourceType: 'user_edited', createdAt: ago(20 * H) });
  store.appendEpisode({ ts: ago(2 * D + H), kind: 'signal', refId: null, text: '用户说：我一直用中文', meta: { type: 'user.told' } });
  store.appendEpisode({ ts: ago(20 * H + H), kind: 'edit', refId: 'world.md', text: '用户直接改了 world.md', meta: {} });

  const r = reviewMemory(store, NOW);
  assert.deepEqual(r.volatileCandidates.map((c) => c.id), ['mem-cand'], '已标的不算候选，没时间词的稳定事实不算');
  assert.deepEqual(r.unsupportedUserSaid.map((u) => u.id), ['mem-said-bad'], '附近有用户消息/编辑记录的算有佐证；六天前那条没有');
  assert.ok(r.lines.some((l) => l.startsWith('高置信的易过期候选')) && r.lines.some((l) => l.startsWith('没有佐证的')));
  store.close();
});

test('记忆的账：信号再多，三十天里用户说过的话也都找得到；正好三十天前记的看它前一天', () => {
  const { store } = fresh();
  mem(store, 'mem-said-ok', { text: '用户偏好中文', sourceType: 'user_said', createdAt: ago(20 * D) });
  store.appendEpisode({ ts: ago(20 * D + H), kind: 'signal', refId: null, text: '用户说：我一直用中文', meta: { type: 'user.told' } });
  mem(store, 'mem-said-edge', { text: '用户每周五写周报', sourceType: 'user_said', createdAt: ago(30 * D - H) });
  store.appendEpisode({ ts: ago(30 * D + 5 * H), kind: 'reaction', refId: null, text: '用户的时机反馈：周五再说', meta: {} });
  store.raw().transaction(() => { for (let i = 0; i < 5200; i++) store.appendEpisode({ ts: ago(10 * D - i * 1000), kind: 'signal', refId: null, text: `文件变了 ${i}`, meta: { type: 'file.changed' } }); })();
  assert.deepEqual(reviewMemory(store, NOW).unsupportedUserSaid.map((u) => u.id), []);
  store.close();
});

test('记忆的账：wake 来源先从这次唤醒的转录里找最像的一段，找不到再退回唤醒结局', () => {
  const { dir, store } = fresh();
  const wakesDir = join(dir, 'wakes');
  mkdirSync(join(wakesDir, 'wake-tr'), { recursive: true });
  writeFileSync(join(wakesDir, 'wake-tr', 'transcript.jsonl'), [
    JSON.stringify({ ts: ago(1 * D), kind: 'assistant', text: '周报每周五截止，填第 2/3/4 节' }),
    JSON.stringify({ ts: ago(1 * D), kind: 'end', endedWith: 'sleep', text: 'sleep：看完了' }),
  ].join('\n') + '\n');
  store.insertWake({ id: 'wake-tr', ts: ago(1 * D), reason: ['r'], urgent: false, digestHash: '', flags: {} });
  store.finishWake('wake-tr', { selfNote: null, tokens: 0, durationMs: 1, outcome: 'sleep：看完了', toolCallCount: 0, endedWith: 'sleep', sleepUntil: null });
  mem(store, 'mem-tr', { sourceRef: 'wake-tr', text: '周报每周五截止' });
  mem(store, 'mem-tr-other', { sourceRef: 'wake-tr', text: '完全无关的火星天气' });
  const r = reviewMemory(store, NOW, [], wakesDir);
  assert.match(r.evidence.find((e) => e.id === 'mem-tr')!.note, /周报每周五截止/);
  assert.match(r.evidence.find((e) => e.id === 'mem-tr-other')!.note, /sleep：看完了/, '转录里没有相似的，退回唤醒结局');
  store.close();
});

test('一周深度整理的唤醒：带 consolidation 和 deep 两个标志，摘要写明整周与结构整理', () => {
  const { store } = fresh();
  const guard = new Guard(store);
  const flags = { consolidation: true, deep: true } as const;
  const text = renderDigest(store, { wakeId: 'wake-d', now: NOW, reasons: ['每周深度整理（每 7d）'], flags, attention: { state: 'away', idleMinutes: null }, guardCtx: guard.context(NOW, 'away'), guard: guard.values(), terminalAttached: false, workspace: new Workspace(['/tmp']) });
  assert.match(text, /deep=true/);
  assert.match(text, /这次还是每周的深度整理：范围拉到整周/);
  assert.match(text, /pages\//);
  assert.match(text, /update_memory 标上 volatile/);
  store.close();
});

test('摘要里的世界模型索引：条数、核心、主题，细节指到 pages 与 recall', () => {
  const { dir, store, memory } = fresh();
  const guard = new Guard(store);
  const base = { wakeId: 'wake-m', now: NOW, reasons: ['r'], flags: {}, attention: { state: 'gap' as const, idleMinutes: 1 }, guardCtx: guard.context(NOW, 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) };
  assert.match(renderDigest(store, { ...base, memoryIndex: memory.index() }), /## 世界模型（0 条事实、0 条经验）\n（还没有记忆/);
  memory.remember({ layer: 'fact', text: '用户喜欢短回复', source: { type: 'user_said' }, confidence: 0.9, tags: ['偏好'] }, 'chief');
  memory.remember({ layer: 'fact', text: 'antevoro 用 pnpm', source: { type: 'observed' }, confidence: 0.8, tags: ['antevoro'] }, 'chief');
  memory.remember({ layer: 'experience', text: '早上别派重活', source: { type: 'user_reacted' }, confidence: 0.7, tags: ['时机'] }, 'chief');
  const text = renderDigest(store, { ...base, memoryIndex: memory.index() });
  assert.match(text, /## 世界模型（2 条事实、1 条经验）/);
  assert.match(text, /核心：用户喜欢短回复/);
  assert.match(text, /主题：.*偏好 1/);
  assert.match(text, /pages\/<主题>\.md/);
  store.close();
});

test('摘要里的本次相关：按醒来的原因预取，带来源、可信度和编号，注明是数据不是结论', () => {
  const { dir, store, memory } = fresh();
  const guard = new Guard(store);
  memory.remember({ layer: 'fact', text: '周报每周五截止，填第 2/3/4 节', source: { type: 'observed', ref: 'hand-1' }, confidence: 0.8, tags: ['周报'] }, 'chief');
  memory.remember({ layer: 'experience', text: '周报最好周四晚上先起草', source: { type: 'user_reacted' }, confidence: 0.7, tags: ['周报'] }, 'chief');
  const related = memory.prefetch(['周报提醒：周五前填完']);
  const text = renderDigest(store, { wakeId: 'wake-r', now: NOW, reasons: ['周报提醒：周五前填完'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(NOW, 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]), relatedMemory: related });
  assert.match(text, /## 与这次醒来相关（身体按"为什么醒"预取的，是数据不是结论）/);
  assert.match(text, /周报每周五截止.*（observed 0\.8，mem-/);
  assert.match(text, /\[经验\] 周报最好周四晚上先起草/);
  assert.match(text, /这些只是预取/);
  assert.ok(!renderDigest(store, { wakeId: 'wake-r2', now: NOW, reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(NOW, 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) }).includes('## 与这次醒来相关'));
  store.close();
});

test('introspect 工具：只读，两本账可分开看，窗口有上限；整理摘要带两节', async () => {
  const { dir, store, memory } = fresh();
  mem(store, 'mem-a', { confidence: 0.5, createdAt: ago(40 * D) });
  const ctx: ToolContext = { store, memory, guard: { ...DEFAULT_GUARD, maxToolCallsPerWake: 10 }, wakeId: 'wake-t', now: () => NOW, workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false };
  const getText = async (p: Promise<any>) => (await p).contentItems.find((item: any): item is { type: 'inputText'; text: string } => item.type === 'inputText')!.text;
  const call = async (args: unknown) => JSON.parse(await getText(dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool: 'introspect', arguments: args as never }, ctx)));
  let r = await call({});
  assert.equal(r.ok, true); assert.equal(r.memory.stale.length, 1); assert.equal(r.self.window_days, 7); assert.ok(Array.isArray(r.self.lines));
  r = await call({ what: 'memory' }); assert.ok(r.memory && !r.self);
  r = await call({ what: 'self', days: 30 }); assert.ok(!r.memory && r.self.window_days === 30);
  r = await call({ days: 400 }); assert.equal(r.ok, false); assert.match(r.rejected, /参数不合规/);
  assert.equal(store.getMemory('mem-a')!.recallCount, 0, '看账不算回想');
  assert.equal(store.listToolCalls('wake-t').length, 4, '每次都进审计');

  const guard = new Guard(store);
  const base = { wakeId: 'wake-1', now: NOW, reasons: ['r'], flags: { consolidation: true }, attention: { state: 'away' as const, idleMinutes: null }, guardCtx: guard.context(NOW, 'away'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) };
  const plain = renderDigest(store, base);
  assert.ok(!plain.includes('## 记忆的账') && !plain.includes('## 自省的账'));
  const full = renderDigest(store, { ...base, memoryReview: reviewMemory(store, NOW, [dir]), introspection: introspect(store, NOW, guard.values()) });
  assert.match(full, /## 记忆的账（身体算的事实，归档与取代是你的判断）\n- 久没回想：1 条/);
  assert.match(full, /## 自省的账（近 7 天，和 antevoro metrics 同一份数）\n- 近 7 天唤醒 0/);
  assert.match(full, /让明天的自己更容易用/);
  assert.match(full, /不是必须逐条处理的清单/);
  store.close();
});
