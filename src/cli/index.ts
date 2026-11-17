#!/usr/bin/env node
import { startDaemon } from '../daemon/index.ts';
import { grantBrowser } from '../daemon/perception.ts';
import { readPerception, describePerception, readLark, describeLark } from './status.ts';
import { SCOPE_HINT } from '../daemon/sources/lark.ts';
import { localTime } from '../shared/time.ts';
import { ensureInitialized } from '../daemon/init.ts';
import { writeAtomic } from '../daemon/sources/spool.ts';
import { request as askDaemon, signal as tellDaemon, subscribe } from './client.ts';
import { EVENT_KINDS } from '../daemon/events.ts';
import { Store } from '../store/repo.ts';
import { parseReact } from '../shared/react-syntax.ts';
import { loadConfig, ANTEVORO_HOME } from '../shared/config.ts';
import type { InboxItem } from '../shared/types.ts';
import { computeMetrics, renderMetrics } from './metrics.ts';
import { renderStatus } from './status.ts';
import { renderOverview } from './overview.ts';
import { isLive } from '../daemon/triggers.ts';
import { runDoctor } from './doctor.ts';
import { zshHook } from './hook.ts';
import { renderConfirm, readConfirmLetter } from './confirm.ts';
import { Workspace } from '../daemon/workspace.ts';
import { latestLanded } from '../daemon/reactions.ts';
import { listReplays, renderReplay } from '../daemon/replay/index.ts';
import { listSecrets, writeSecret, secretsDir } from '../daemon/secrets.ts';
import * as launchd from '../daemon/launchd.ts';
import { fileLogger } from '../daemon/logfile.ts';
import { Guard } from '../daemon/guard.ts';
import { describeCeiling } from '../daemon/record.ts';
import { reviewMemory } from '../daemon/memory-review.ts';
import { DEFAULT_GUARD } from '../shared/types.ts';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

// CLI 是 daemon 的无逻辑客户端（architecture-v3 §1.2）：读库只读，写只经 spool。

const DB_PATH = join(ANTEVORO_HOME, 'store.sqlite');
const LAST_INBOX = join(ANTEVORO_HOME, 'cli', 'last-inbox.json');

const TYPE_ORDER = ['decide', 'question', 'finding', 'candidate', 'status'] as const;
const TYPE_LABEL: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };
const HINT: Record<string, string> = { decide: 'Y/N/E/L', question: '=编号，或 =0 自己说', finding: 'A/B/C/D', candidate: 'Y/N', status: '' };
const hintFor = (it: InboxItem): string => (it.type === 'decide' && it.rLevel === 'R3' ? 'confirm <n> / N / E / L' : HINT[it.type] ?? '');

// 工作区：config 的 [workspaces] roots；没配就用当前仓库（或当前目录）
function workspaceRoots(roots: string[]): string[] {
  if (roots.length) return roots;
  try { return [execSync('git rev-parse --show-toplevel', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()]; } catch { return [process.cwd()]; }
}

function openStore(): Store {
  if (!existsSync(DB_PATH)) { console.log('还没有数据：先运行 antevoro daemon start'); process.exit(1); }
  return new Store(DB_PATH, { readonly: true });
}

function lastInbox(): string[] { try { return JSON.parse(readFileSync(LAST_INBOX, 'utf8')) as string[]; } catch { return []; } }
const itemAt = (n: number): string | null => lastInbox()[n - 1] ?? null;

// 经 socket 问 daemon；它不在跑就写 spool 等它起来（回执多半等不到，调用方自己说明）
async function ask<T>(req: Parameters<typeof askDaemon>[1], timeoutMs = 60_000): Promise<T | null> {
  const r = await askDaemon<T>(ANTEVORO_HOME, req, timeoutMs);
  return r.reply;
}

function showInbox(): void {
  const store = openStore();
  const items = store.listItems({ status: ['published', 'held'] })
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt));
  store.close();
  mkdirSync(join(ANTEVORO_HOME, 'cli'), { recursive: true });
  writeAtomic(LAST_INBOX, JSON.stringify(items.map((i) => i.id)));
  void tellDaemon(ANTEVORO_HOME, { source: 'user', type: 'inbox.read', summary: `用户看了收件箱，${items.length} 条`, salience: 0 });
  if (!items.length) { console.log('收件箱是空的'); return; }
  items.forEach((it, i) => printLine(i + 1, it));
  console.log('\n反应：antevoro react "1Y 2A 3=2 一行时机反馈"    细节：antevoro inbox show <n>');
}

function printLine(n: number, it: InboxItem): void {
  const held = it.status === 'held' ? '（以后）' : '';
  const badges = it.badges.length ? ` [${it.badges.join('] [')}]` : '';
  console.log(`${String(n).padStart(2)}. [${TYPE_LABEL[it.type]}${hintFor(it) ? ` ${hintFor(it)}` : ''}]${held}${badges} ${it.title}`);
  if (it.whyNow) console.log(`    为什么现在：${it.whyNow}`);
  if (it.type === 'question' && it.options?.length) it.options.forEach((o, k) => console.log(`    ${k + 1}) ${o}`));
}

function showItem(n: number): void {
  const id = itemAt(n);
  if (!id) { console.log(`没有第 ${n} 条：先运行 antevoro inbox`); process.exit(1); }
  const store = openStore();
  const it = store.getItem(id);
  store.close();
  if (!it) { console.log('这条已经不存在'); process.exit(1); }
  printLine(n, it);
  if (it.detail) console.log(`\n${it.detail}`);
}

async function react(input: string): Promise<void> {
  const { picks, note } = parseReact(input);
  if (!picks.length && !note) { console.log('用法：antevoro react "1Y 2N 3A 4=2 5=0 我自己的答案"，序号来自 antevoro inbox'); process.exit(1); }
  const mapped = [];
  for (const p of picks) {
    const itemId = itemAt(p.n);
    if (!itemId) { console.log(`没有第 ${p.n} 条：先运行 antevoro inbox`); process.exit(1); }
    mapped.push({ itemId, reaction: p.reaction, ...(p.text !== undefined ? { text: p.text } : {}) });
  }
  const stray = note.split(/\s+/).filter((t) => /^\d+(=\d+|[YNELABCD])$/i.test(t));
  if (stray.length) console.log(`提醒：反馈文本里的 ${stray.join(' ')} 没有当作反应（字母要放在最前面，反馈放最后）`);
  const outcomes = await ask<Array<{ reaction: string; title: string; ok: boolean; detail: string }>>({ kind: 'react', picks: mapped, note });
  if (!outcomes) { console.log('daemon 60 秒内没有回执。它在运行吗？请求留在 spool 里，daemon 起来后会处理'); return; }
  for (const o of outcomes) console.log(`${o.ok ? '✓' : '✗'} ${o.reaction} ${o.title.slice(0, 50)}：${o.detail}`);
  if (note) console.log(`已记下反馈：${note}`);
}

// R3：先看全貌，再单独 Y 一次
async function confirm(n: number, now = false): Promise<void> {
  const id = itemAt(n);
  if (!id) { console.log(`没有第 ${n} 条：先运行 antevoro inbox`); process.exit(1); }
  const store = openStore();
  const it = store.getItem(id);
  store.close();
  if (!it) { console.log('这条已经不存在'); process.exit(1); }
  if (it.type !== 'decide' || it.rLevel !== 'R3') { console.log(`第 ${n} 条不是 R3 的决定，用 antevoro react "${n}Y"`); process.exit(1); }
  if (it.status !== 'published' && it.status !== 'held') { console.log(`这条已经处理过（${it.reaction ?? it.status}）`); process.exit(1); }
  console.log(renderConfirm(it));
  if (it.adversary?.verdict !== 'approve') { console.log('对手没有通过，这条不能执行'); process.exit(1); }
  if (!(await readConfirmLetter())) { console.log('放弃，条目留在收件箱'); return; }
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'confirm', itemId: it.id, now }, 15 * 60_000);
  if (!r) { console.log('daemon 没有回执。它在运行吗？'); return; }
  console.log(`${r.ok ? '✓' : '✗'} ${r.detail}`);
}

async function undo(arg: string | undefined, note: string): Promise<void> {
  const store = openStore();
  const target = arg && /^\d+$/.test(arg) ? itemAt(Number(arg)) : arg && arg.startsWith('item-') ? arg : latestLanded(store)?.id ?? null;
  const item = target ? store.getItem(target) : null;
  store.close();
  if (!item) { console.log(arg ? '没有这条' : '没有可撤销的落地'); process.exit(1); }
  if (!item.undo) { console.log(`最近一次落地「${item.title}」（${item.rLevel ?? ''}）没有撤销。要撤更早的一次：antevoro inbox 看序号后 antevoro undo <n>`); process.exit(1); }
  console.log(`撤销「${item.title}」（${item.reactedAt ? localTime(item.reactedAt) : ''} 落地）`);
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'undo', itemId: item.id, note });
  if (!r) { console.log('daemon 60 秒内没有回执。它在运行吗？'); return; }
  console.log(`${r.ok ? '✓' : '✗'} ${r.detail}`);
}

// antevoro watch [类…] [--json]：订阅 daemon 的推送，一行一件事；桌面壳用同一个口
async function watch(args: string[]): Promise<void> {
  const json = args.includes('--json');
  const kinds = args.filter((a) => a !== '--json');
  const bad = kinds.filter((k) => !(EVENT_KINDS as readonly string[]).includes(k));
  if (bad.length) { console.log(`不认识的事件类 ${bad.join('、')}；有：${EVENT_KINDS.join('、')}`); process.exit(1); }
  const line = (e: { kind: string; ts: string; data: Record<string, unknown> }): string => {
    const d = e.data;
    const t = localTime(e.ts).slice(11);
    const s = (k: string) => (d[k] === undefined || d[k] === null ? '' : String(d[k]));
    switch (e.kind) {
      case 'inbox': { const items = (d.items as Array<{ type: string; title: string; badges: string[] }>) ?? []; return `${t} 收件箱 ${items.length} 条${s('badge') ? `：${s('badge')}` : ''}${items.length ? `\n${items.slice(0, 8).map((i) => `      [${TYPE_LABEL[i.type] ?? i.type}]${i.badges.length ? ` [${i.badges.join('] [')}]` : ''} ${i.title}`).join('\n')}` : ''}`; }
      case 'wake': return `${t} 心智 ${s('phase') === 'started' ? `醒了 ${s('wakeId')}：${((d.reasons as string[]) ?? []).join('；').slice(0, 100)}` : `睡了 ${s('wakeId')}（${s('endedWith')}，${s('toolCalls')} 次工具）：${s('outcome').slice(0, 120)}`}`;
      case 'hands': return `${t} 手 ${s('id')} ${s('state')}：${s('what')}`;
      case 'attention': return `${t} 注意 ${s('before')} → ${s('state')}${d.idleMinutes !== null ? `（空闲 ${s('idleMinutes')} 分钟）` : ''}`;
      case 'signal': return `${t} 信号 ${s('source')}/${s('type')}（${s('salience')}）：${s('summary').slice(0, 120)}`;
      case 'halt': return `${t} ${d.halted ? `紧急停止：${s('why')}` : '解除停止'}`;
      case 'gui': return `${t} 桌面 ${s('phase')}${s('app') ? ` ${s('app')}` : ''}${s('step') ? ` 第 ${s('step')} 步 ${s('tool')}${d.ok === false ? ' 失败' : ''}` : ''}${s('why') ? `：${s('why')}` : ''}${s('title') ? `：${s('title')}` : ''}${d.found !== undefined ? `：后置条件${d.found ? '成立' : '不成立'}（${s('steps')} 步 ${s('secs')} 秒，${s('outcome')}）` : ''}${d.phase === 'finished' ? `：${d.ok ? '做完了' : '没做成'} ${s('detail').slice(0, 120)}` : ''}`;
      case 'perception': { const f = d.front as { app?: string; title?: string | null; host?: string | null; excluded?: boolean } | null; return `${t} 感知 ${s('event')}${f ? `：前台 ${f.excluded ? '（排除）' : `${f.app ?? ''}${f.host ? `（${f.host}）` : f.title ? `「${f.title.slice(0, 40)}」` : ''}`}` : ''}${d.locked ? '，锁屏' : ''}${d.asleep ? '，睡了' : ''}`; }
      default: return `${t} ${e.kind} ${JSON.stringify(d).slice(0, 200)}`;
    }
  };
  const sub = await subscribe(ANTEVORO_HOME, kinds, (e) => console.log(json ? JSON.stringify(e) : line(e)), (why) => { console.log(`连接断了：${why}`); process.exit(0); });
  if (!sub) { console.log('daemon 没在跑（没有 socket），推送只在它在跑时有'); process.exit(1); }
  const snap = sub.snapshot as { attention?: { state: string }; halted?: unknown; chief?: { awake: boolean }; hands?: unknown[]; inbox?: { badge: string; items: unknown[] }; takeover?: { queued: string[]; running: string | null } } | null;
  if (json) console.log(JSON.stringify({ snapshot: sub.snapshot }));
  else if (snap) console.log(`已订阅 ${sub.kinds.join('、')}。此刻：注意 ${snap.attention?.state ?? '?'}${snap.halted ? '，紧急停止中' : ''}，心智${snap.chief?.awake ? '醒着' : '睡着'}，手 ${snap.hands?.length ?? 0} 只在跑，收件箱 ${snap.inbox?.items.length ?? 0} 条${snap.takeover?.queued.length ? `，${snap.takeover.queued.length} 条桌面操作等你离开` : ''}${snap.takeover?.running ? `，桌面操作 ${snap.takeover.running} 正在执行` : ''}。Ctrl-C 退出`);
  await new Promise(() => {});
}

function metrics(sinceArg?: string): void {
  const store = openStore();
  const first = store.listWakes(100_000).at(-1)?.ts ?? new Date(0).toISOString();
  const since = sinceArg === 'today' ? new Date(new Date().setHours(0, 0, 0, 0)).toISOString() : sinceArg && /^\d+d$/.test(sinceArg) ? new Date(Date.now() - Number(sinceArg.slice(0, -1)) * 86_400_000).toISOString() : first;
  console.log(renderMetrics(computeMetrics(store, since)));
  store.close();
}

async function doctor(): Promise<void> {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  const lines = await runDoctor(store, cfg);
  store.close();
  console.log(lines.join('\n'));
}

function status(): void {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  console.log(renderStatus(store, cfg));
  const ws = new Workspace(workspaceRoots(cfg.workspaces.roots));
  console.log(`工作区：${ws.describe()}；仓库 ${ws.repos().map((r) => r.name).join('、') || '（没有）'}`);
  store.close();
}

function overview(): void {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  console.log(renderOverview(store, cfg));
  store.close();
}

async function goalAdd(statement: string): Promise<void> {
  const r = await ask<{ ok: boolean; goalId?: string }>({ kind: 'goal_add', statement }, 15_000);
  console.log(r?.ok ? `总目标已建：${r.goalId}。心智会在下一拍醒来定向。` : '已交给 daemon（没等到回执，它可能没在运行）');
}

function memorySearch(q: string): void {
  const store = openStore();
  const ids = store.searchMemory(q, 30);
  const rows = ids.map((r) => store.getMemory(r.id)).filter((m) => m !== null);
  store.close();
  if (!rows.length) { console.log('没有匹配的记忆'); return; }
  for (const m of rows) console.log(`${m!.id} [${m!.layer} ${m!.status} ${m!.sourceType} ${m!.confidence}] ${m!.text.slice(0, 120)}`);
}

// 记忆的账：和整理摘要里心智看到的是同一份
function memoryReview(): void {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  const r = reviewMemory(store, new Date(), workspaceRoots(cfg.workspaces.roots));
  store.close();
  for (const l of r.lines) console.log(`- ${l}`);
}

function memoryShow(id: string): void {
  const store = openStore();
  const m = store.getMemory(id);
  if (!m) { console.log('不存在'); store.close(); process.exit(1); }
  console.log(JSON.stringify(m, null, 2));
  let cur = m.supersedes; const chain: string[] = [];
  while (cur) { const o = store.getMemory(cur); if (!o) break; chain.push(`${o.id}（${o.createdAt.slice(0, 10)}）${o.text.slice(0, 80)}`); cur = o.supersedes; }
  if (chain.length) console.log('\n取代了：\n' + chain.map((c) => `  ← ${c}`).join('\n'));
  store.close();
}

function hands(): void {
  const store = openStore();
  for (const h of store.listHands({ limit: 20 })) console.log(`${h.id} [${h.state}${h.disposed ? '' : '，未处置'}] ${h.goalId ?? '-'} ${h.what.slice(0, 70)} ${h.worktree ? `wt=${h.worktree}` : ''} tokens=${h.tokensUsed}`);
  store.close();
}

function wakes(id?: string): void {
  const store = openStore();
  if (id) {
    const w = store.getWake(id);
    if (!w) { console.log('不存在'); process.exit(1); }
    console.log(JSON.stringify(w, null, 2));
    const digest = join(ANTEVORO_HOME, 'wakes', id, 'digest.md');
    if (existsSync(digest)) console.log('\n--- 态势摘要 ---\n' + readFileSync(digest, 'utf8'));
    console.log('\n--- 工具调用 ---');
    for (const c of store.listToolCalls(id)) console.log(`${c.ts.slice(11, 19)} ${c.tool} ${c.outcome}${c.whyRejected ? `：${c.whyRejected}` : ''} ${JSON.stringify(c.args).slice(0, 120)}`);
  } else {
    for (const w of store.listWakes(20)) console.log(`${w.id} ${localTime(w.ts)} ${w.endedWith ?? '进行中'} 工具 ${w.toolCallCount} token ${w.tokens ?? '-'} ${Object.entries(w.flags).filter(([, v]) => v).map(([k]) => k).join(',')} ${(w.outcome ?? '').slice(0, 60)}`);
  }
  store.close();
}

// 回放：antevoro replay <wakeId> [--charter 路径] [--model 名] [--fresh]；replay list <wakeId> 看以前的
async function replay(args: string[]): Promise<void> {
  const [first, ...rest] = args;
  if (first === 'list' || first === 'show') {
    const wakeId = rest[0];
    if (!wakeId) { console.log('用法：antevoro replay list <wakeId>'); process.exit(1); }
    const reports = listReplays(join(ANTEVORO_HOME, 'wakes'), wakeId);
    if (!reports.length) { console.log(`${wakeId} 还没有回放过`); return; }
    if (first === 'show') { console.log(renderReplay(reports[0]!)); return; }
    for (const r of reports) console.log(`${localTime(r.ts)} ${r.comparison.verdict} 模型 ${r.model} 调用 ${r.calls.length}（原 ${r.original.length}）token ${r.tokens} ${r.endedWith}`);
    return;
  }
  const wakeId = first;
  if (!wakeId || !wakeId.startsWith('wake-')) { console.log('用法：antevoro replay <wakeId> [--charter 路径] [--model 名] [--fresh] | replay list <wakeId> | replay show <wakeId>'); process.exit(1); }
  let charterPath: string | null = null, model: string | null = null, seed: 'fork' | 'fresh' | null = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--charter') charterPath = rest[++i] ?? null;
    else if (rest[i] === '--model') model = rest[++i] ?? null;
    else if (rest[i] === '--fresh') seed = 'fresh';
    else { console.log(`不认识的参数 ${rest[i]}`); process.exit(1); }
  }
  if (charterPath) {
    charterPath = charterPath.replace(/^~(?=$|\/)/, process.env.HOME ?? '~');
    if (!existsSync(charterPath)) { console.log(`章程 ${charterPath} 不存在`); process.exit(1); }
    charterPath = execSync(`cd "$(dirname "${charterPath}")" && pwd`, { encoding: 'utf8' }).trim() + '/' + charterPath.split('/').pop();
  }
  const store = openStore();
  const w = store.getWake(wakeId);
  store.close();
  if (!w) { console.log(`没有唤醒 ${wakeId}：antevoro wakes 看列表`); process.exit(1); }
  console.log(`回放 ${wakeId}（${localTime(w.ts)}，原来 ${w.toolCallCount} 次工具调用）${seed === 'fresh' || !w.turnId ? '，新线程' : '，从原线程分叉'}${model ? `，模型 ${model}` : ''}${charterPath ? `，章程 ${charterPath}` : ''}。心智要重新想一遍，通常一到几分钟…`);
  const r = await ask<{ ok: boolean; path?: string; verdict?: string; detail?: string }>({ kind: 'replay', wakeId, charterPath, model, seed }, 25 * 60_000);
  if (!r) { console.log('daemon 没有回执。它在运行吗？'); return; }
  if (!r.ok) { console.log(`✗ ${r.detail}`); return; }
  console.log(readFileSync(r.path!, 'utf8'));
  console.log(`已存到 ${r.path}`);
}

function tools(): void {
  const store = openStore();
  for (const c of store.listRecentToolCalls(30)) console.log(`${localTime(c.ts)} ${c.wakeId} ${c.tool} ${c.outcome}${c.whyRejected ? `：${c.whyRejected}` : ''}`);
  store.close();
}

function triggers(): void {
  const store = openStore();
  const now = Date.now();
  for (const t of store.listTriggers()) {
    const spent = t.state !== 'active' ? t.state : isLive(t, now) ? 'active' : t.maxFires !== null && t.fires >= t.maxFires ? '用完' : '过期';
    console.log(`${t.id} [${spent}, by ${t.by}] ${JSON.stringify(t.when)} fires=${t.fires}${t.maxFires !== null ? `/${t.maxFires}` : ''}${t.failures ? ` 失败${t.failures}` : ''} ${t.why.slice(0, 60)}`);
  }
  store.close();
}

function goals(): void {
  const store = openStore();
  for (const g of store.listGoals()) {
    const auth = Object.entries(g.authority).filter(([, l]) => l !== 'L2').map(([c, l]) => `${c}=${l}`).join(' ');
    console.log(`${g.id} [${g.kind}, ${g.state}, by ${g.by}] ${g.statement}${g.hypothesis ? ` —— ${g.hypothesis.slice(0, 60)}` : ''} Y${g.record.Y} N${g.record.N} E${g.record.E}${g.record.undo ? ` undo${g.record.undo}` : ''}${auth ? ` [${auth}]` : ''}`);
  }
  store.close();
}

// 用户直接改目标账本：antevoro goal authority <id> <capability> <L0..L4> [为什么]；goal scope <id> <capability> '<JSON>'（L4 的范围）；goal drop <id> [为什么]
async function goalPatch(sub: string, args: string[]): Promise<void> {
  const [goalId, ...rest] = args;
  if (!goalId) { console.log('用法：antevoro goal authority <id> <capability> <L0-L4> [为什么] | goal scope <id> <capability> \'{"paths":["docs/**"]}\' | goal drop <id> [为什么]'); process.exit(1); }
  let req: { goalId: string; authority: Record<string, string> | null; scope?: { capability: string; scope: Record<string, unknown> } | null; state: string | null; note: string };
  if (sub === 'authority') {
    const [cap, level, ...why] = rest;
    if (!cap || !level) { console.log('用法：antevoro goal authority <id> <capability> <L0-L4> [为什么]'); process.exit(1); }
    req = { goalId, authority: { [cap]: level.toUpperCase() }, state: null, note: why.join(' ') };
  } else if (sub === 'scope') {
    const [cap, raw, ...why] = rest;
    if (!cap || !raw) { console.log('用法：antevoro goal scope <id> <capability> \'{"paths":["docs/**"],"branches":["work/*"],"repos":[],"note":"…"}\' [为什么]；范围是 glob，L4 的自动落地只在范围内'); process.exit(1); }
    let scope: unknown;
    try { scope = JSON.parse(raw); } catch { console.log(`${raw} 不是合法 JSON`); process.exit(1); }
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) { console.log('范围要是 JSON 对象'); process.exit(1); }
    req = { goalId, authority: null, scope: { capability: cap, scope: scope as Record<string, unknown> }, state: null, note: why.join(' ') };
  } else {
    req = { goalId, authority: null, state: 'archived', note: rest.join(' ') };
  }
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'goal_patch', ...req }, 15_000);
  console.log(r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : '没等到 daemon 的回执，它在运行吗？');
}

// 守卫：antevoro guard 看现值；guard ceiling L1 [7d|2026-11-07|off] 设阶段门；guard set <键> <JSON>
async function guardCmd(sub: string | undefined, args: string[]): Promise<void> {
  if (!sub) {
    const store = openStore();
    const guard = new Guard(store, loadConfig(ANTEVORO_HOME).guard);
    const v = guard.values() as unknown as Record<string, unknown>;
    const c = guard.ceiling(new Date());
    console.log(c ? describeCeiling(c) : '权威上限：无');
    for (const k of Object.keys(DEFAULT_GUARD)) if (!k.startsWith('authorityCeiling')) console.log(`${k} = ${JSON.stringify(v[k])}`);
    store.close();
    return;
  }
  let values: Record<string, unknown>;
  let note = '';
  if (sub === 'ceiling') {
    const [level, when, ...why] = args;
    if (!level || !/^(L[0-4]|off)$/i.test(level)) { console.log('用法：antevoro guard ceiling <L0-L4|off> [7d|2026-11-07T09:00|forever] [为什么]'); process.exit(1); }
    if (level.toLowerCase() === 'off') values = { authorityCeiling: '', authorityCeilingUntil: '' };
    else {
      let until = '';
      if (when && when !== 'forever') {
        const days = /^(\d+)d$/.exec(when);
        const at = days ? Date.now() + Number(days[1]) * 86_400_000 : new Date(when).getTime();
        if (Number.isNaN(at)) { console.log(`${when} 不是时长（7d）也不是时刻（2026-11-07T09:00）`); process.exit(1); }
        until = new Date(at).toISOString();
      }
      values = { authorityCeiling: level.toUpperCase(), authorityCeilingUntil: until };
    }
    note = why.join(' ');
  } else if (sub === 'set') {
    const [key, raw, ...why] = args;
    if (!key || raw === undefined) { console.log('用法：antevoro guard set <键> <JSON 值> [为什么]；键见 antevoro guard'); process.exit(1); }
    let value: unknown;
    try { value = JSON.parse(raw); } catch { console.log(`${raw} 不是合法 JSON（字符串要带引号）`); process.exit(1); }
    values = { [key]: value };
    note = why.join(' ');
  } else { console.log('用法：antevoro guard | guard ceiling <L0-L4|off> [时长|时刻] [为什么] | guard set <键> <JSON> [为什么]'); process.exit(1); }
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'guard_set', values, note }, 15_000);
  console.log(r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : '没等到 daemon 的回执。请求留在 spool/ 里：daemon 没在跑就等它启动，启动时先于第一次唤醒应用；在跑的话看 daemon.log');
}

// 紧急停止（architecture §11）：停全部手、打断心智，此后不唤醒、不派手、不落地，直到 resume。daemon 不在跑时请求留在 spool 里，它一起来就先停
async function haltCmd(why: string): Promise<void> {
  ensureInitialized(ANTEVORO_HOME);
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'halt', why }, 20_000);
  console.log(r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : '没等到 daemon 的回执。请求留在 spool/ 里：daemon 一启动就先执行它；在跑的话看 daemon.log。要连 daemon 一起停：antevoro service uninstall');
}

async function resumeCmd(): Promise<void> {
  ensureInitialized(ANTEVORO_HOME);
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'resume' }, 20_000);
  console.log(r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : '没等到 daemon 的回执，它在运行吗？');
}

// 飞书信号源的状态：日程、会议、@ 各自在不在跑、缺什么 scope；grant 交给 lark-cli 走一次用户授权（增量，已有的 scope 不丢）
function larkCmd(sub: string | undefined): void {
  if (sub === 'grant') {
    const st = readLark(ANTEVORO_HOME);
    const missing = new Set<string>();
    for (const lane of ['calendar', 'meetings', 'mentions'] as const) for (const s of st?.[lane].missingScopes ?? []) missing.add(s);
    if (!missing.size) { missing.add(SCOPE_HINT.calendar); missing.add(SCOPE_HINT.meetings); }
    console.log(`要授的 scope：${[...missing].join(' ')}\n下面交给 lark-cli：它会给你一个链接或二维码，在飞书里点一次"同意"。授完 daemon 半小时内自动接上，等不及就 antevoro service restart\n`);
    const r = spawnSync('lark-cli', ['auth', 'login', '--scope', [...missing].join(' ')], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  console.log(describeLark(readLark(ANTEVORO_HOME), true));
}

// 密钥：antevoro secrets 列出；secrets set <环境变量名> 从 stdin 读一行（不经命令行参数，不进 shell 历史）
async function secretsCmd(sub: string | undefined, args: string[]): Promise<void> {
  ensureInitialized(ANTEVORO_HOME);
  if (sub === 'set') {
    const name = args[0];
    if (!name) { console.log('用法：echo "$KEY" | antevoro secrets set ANTEVORO_MODELBEST_API_KEY'); process.exit(1); }
    const value = (await readStdin()).trim();
    if (!value) { console.log('stdin 里没有值'); process.exit(1); }
    const path = writeSecret(ANTEVORO_HOME, name, value);
    console.log(`已写 ${path}（0600）。daemon 下次启动读入 app-server 的环境；常驻的话 antevoro service restart`);
    return;
  }
  const rows = listSecrets(ANTEVORO_HOME);
  if (!rows.length) { console.log(`${secretsDir(ANTEVORO_HOME)} 里还没有密钥。写入：echo "$KEY" | antevoro secrets set ANTEVORO_MODELBEST_API_KEY`); return; }
  for (const r of rows) console.log(`${r.name}  mode ${r.mode}  ${r.bytes} 字节${r.mode !== '600' ? '  ← 别人也能读，chmod 600' : ''}`);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => { let buf = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { buf += c; }); process.stdin.on('end', () => resolve(buf)); });
}

// 常驻：antevoro service install|uninstall|restart|status。launchd 用户代理，登录即起、崩了重拉
// 感知助手的状态；grant-browser 是唯一会弹系统授权框的时刻（读浏览器当前标签要 Apple Events 权限）
async function perceptionCmd(sub: string | undefined): Promise<void> {
  if (sub === 'grant-accessibility') {
    ensureInitialized(ANTEVORO_HOME);
    const r = await ask<{ ok: boolean; detail: string }>({ kind: 'perception_grant', what: 'accessibility' }, 8_000);
    console.log(r ? r.detail : '没等到 daemon 的回执：daemon 在跑吗？权限记在助手名下，要由在跑的助手来请求');
    return;
  }
  if (sub === 'grant-browser') {
    ensureInitialized(ANTEVORO_HOME);
    const r = await ask<{ ok: boolean; detail: string }>({ kind: 'perception_grant', what: 'browser' }, 8_000);
    if (r?.ok) { console.log(r.detail); return; }
    if (r) console.log(`${r.detail}；改在本地弹框（只对前台跑的 daemon 有效）`);
    const rows = grantBrowser(ANTEVORO_HOME, (l) => console.log(l));
    if (!rows.length) { console.log('没有找到支持的浏览器（Chrome、Safari、Edge、Brave、Arc）'); return; }
    for (const r of rows) console.log(`${r.bundle}：${r.result === 'granted' ? '已授权' : r.result === 'not-running' ? '浏览器没开，先打开它再来一次' : r.result === 'denied' ? '被拒绝了（系统设置 → 隐私与安全性 → 自动化 里可以改）' : r.result}`);
    console.log('常驻的话 antevoro service restart 让助手重新查一次权限');
    return;
  }
  const p = readPerception(ANTEVORO_HOME);
  console.log(describePerception(p));
  if (p?.alive && p.front && !p.front.excluded) console.log(`前台：${p.front.app}${p.front.title ? `「${p.front.title}」` : ''}${p.front.host ? ` ${p.front.host}` : ''}；采样于 ${p.sampleAt ? localTime(p.sampleAt) : '-'}`);
  const cfg = loadConfig(ANTEVORO_HOME).perception;
  console.log(`排除的应用：${cfg.excludedApps.join('、')}${cfg.excludedHosts.length ? `；排除的站点：${cfg.excludedHosts.join('、')}` : ''}；活动账保留 ${cfg.retentionDays} 天`);
  if (p?.alive && Object.values(p.browsers).some((s) => s === 'denied' || s === 'would-prompt')) console.log('浏览器标签还没授权：antevoro perception grant-browser（会弹一次系统授权框）');
  if (p?.alive && p.accessibility === false) console.log('窗口标题与 agent 配方要辅助功能权限：antevoro perception grant-accessibility（系统设置里勾一次）');
}

function serviceCmd(sub: string | undefined): void {
  if (sub === 'install') {
    ensureInitialized(ANTEVORO_HOME);
    const cfg = loadConfig(ANTEVORO_HOME);
    if (!listSecrets(ANTEVORO_HOME).length) console.log(`提醒：${secretsDir(ANTEVORO_HOME)} 里没有密钥，launchd 下没有你的 shell 环境，模型会连不上。先 echo "$KEY" | antevoro secrets set ANTEVORO_MODELBEST_API_KEY`);
    const cwd = workspaceRoots(cfg.workspaces.roots)[0]!;
    const path = launchd.install({ home: ANTEVORO_HOME, node: process.execPath, path: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', cwd });
    console.log(`已装 ${path} 并拉起；日志 ${join(ANTEVORO_HOME, 'daemon.log')}。看状态：antevoro service status`);
  } else if (sub === 'uninstall') {
    console.log(launchd.uninstall() ? '已停并删掉 LaunchAgent' : '没有装过');
  } else if (sub === 'restart') {
    launchd.restart(); console.log('已让 launchd 重拉');
  } else {
    const st = launchd.status();
    console.log(`${st.installed ? '已装' : '未装'}；${st.running ? `在跑，pid ${st.pid}` : '没在跑'}${st.lastExit ? `；上次退出 ${st.lastExit}` : ''}；plist ${launchd.plistPath()}`);
  }
}

const [command, sub, ...rest] = process.argv.slice(2);
const argText = () => [sub, ...rest].filter((x) => x !== undefined).join(' ').trim();

switch (command) {
  case 'daemon': {
    if (sub !== 'start') { console.log('用法：antevoro daemon start [--log 路径]'); process.exit(1); }
    ensureInitialized(ANTEVORO_HOME);
    const config = loadConfig(ANTEVORO_HOME);
    const logAt = rest.indexOf('--log');
    const log = logAt >= 0 && rest[logAt + 1] ? fileLogger(rest[logAt + 1]!) : undefined;
    await startDaemon(config, workspaceRoots(config.workspaces.roots), log);
    break;
  }
  case 'tell': {
    const text = argText();
    if (!text) { console.log('用法：antevoro tell <一句话>'); process.exit(1); }
    const via = await tellDaemon(ANTEVORO_HOME, { source: 'user', type: 'user.told', summary: text, salience: 3 });
    console.log(via === 'socket' ? '已交给 daemon，这一拍就叫醒心智' : 'daemon 没在跑：留在 spool/ 里，它一起来就叫醒心智');
    break;
  }
  case 'goal':
    if (sub === 'add') await goalAdd(rest.join(' ').trim());
    else if (sub === 'authority' || sub === 'drop' || sub === 'scope') await goalPatch(sub, rest);
    else goals();
    break;
  case 'inbox':
    if (sub === 'show') showItem(Number(rest[0]));
    else showInbox();
    break;
  case 'react':
    await react(argText());
    break;
  case 'undo':
    await undo(sub, rest.join(' ').trim());
    break;
  case 'confirm':
    if (!sub || !/^\d+$/.test(sub) || (rest[0] !== undefined && rest[0] !== 'now')) { console.log('用法：antevoro confirm <n> [now]（n 来自 antevoro inbox；桌面操作默认等你离开再执行，now 是现在就跑）'); process.exit(1); }
    await confirm(Number(sub), rest[0] === 'now');
    break;
  case 'watch': await watch([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'guard': await guardCmd(sub, rest); break;
  case 'perception': await perceptionCmd(sub); break;
  case 'stop': await haltCmd([sub, ...rest].filter((x): x is string => x !== undefined).join(' ').trim()); break;
  case 'resume': await resumeCmd(); break;
  case 'lark': larkCmd(sub); break;
  case 'secrets': await secretsCmd(sub, rest); break;
  case 'service': serviceCmd(sub); break;
  case 'metrics': metrics(sub); break;
  case 'status': status(); break;
  case 'overview': overview(); break;
  case 'doctor': await doctor(); break;
  case 'hook':
    if (sub !== 'zsh') { console.log('用法：eval "$(antevoro hook zsh)"'); process.exit(1); }
    process.stdout.write(zshHook(ANTEVORO_HOME));
    break;
  case 'memory':
    if (sub === 'search') memorySearch(rest.join(' '));
    else if (sub === 'show') memoryShow(rest[0] ?? '');
    else if (sub === 'review') memoryReview();
    else console.log('用法：antevoro memory search <词> | memory show <id> | memory review');
    break;
  case 'hands': hands(); break;
  case 'wakes': wakes(sub === 'show' ? rest[0] : undefined); break;
  case 'tools': tools(); break;
  case 'replay': await replay([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'triggers': triggers(); break;
  default:
    console.log(`antevoro

  daemon start [--log 路径]  前台启动 daemon（在仓库根目录）
  service install|status|restart|uninstall  常驻：launchd 用户代理，登录即起、崩了重拉，日志在 ~/.antevoro/daemon.log
  secrets / secrets set <环境变量名>  模型 key 放 ~/.antevoro/secrets/<名>（0600，从 stdin 读），只进 app-server 的环境
  guard / guard ceiling <L0-L4|off> [7d|时刻] / guard set <键> <JSON>  看、设守卫；ceiling 是阶段门：所有目标的权威不超过它
  tell <一句话>            对心智说一句（显著度 3，立刻叫醒）
  goal add <一句话>        立一个总目标；goal 列出目标（含战绩与非默认权威）
  goal authority <id> <能力> <L0-L4>   手动调权威；goal scope <id> <能力> '<JSON>' 设 L4 的范围（glob）；goal drop <id> 归档
  inbox / inbox show <n>  看收件箱 / 看一条的细节
  react "1Y 2A 3=2 …"     反应，尾巴是一行时机反馈
  confirm <n> [now]       R3 的单独确认：看配方、改动、对手意见，再 Y 一次；桌面操作默认等你离开再执行，now 是现在就跑
  undo [n] [为什么]        撤销最近一次（或第 n 条）已落地的决定
  status                  手、预算、守卫、注意状态、感知、下次会醒
  watch [类…] [--json]    订阅 daemon 的推送，一行一件事（inbox、wake、hands、attention、signal、halt、gui、perception）；桌面壳接同一个口
  perception [grant-browser|grant-accessibility]  感知助手的状态；grant-browser 给浏览器标签授权，grant-accessibility 给窗口标题与 agent 配方授辅助功能权限（会弹系统框的两个时刻）
  lark [grant]            飞书信号源（日程、会议、@ 你）的状态；grant 授缺的 scope（打开飞书授权页点一次同意）
  stop [为什么] / resume   紧急停止：停全部手、打断心智，此后不唤醒、不派手、不落地，直到 resume
  metrics [today|7d]      效率指标：每个有用决定背后的唤醒数、点头/完成、梯子反应率（心智整理时读同一份，自省的账）
  overview                总览一页：目标与战绩、手、收件箱、下次会醒、近 7 天的账、工作区
  doctor                  体检：密钥、网关、常驻、socket、梯子每一档的接线、钩子挂载、菜单栏读者、工作区，断了的给出接上的命令
  hook zsh                打印 zsh 钩子（梯子第 2 档）：eval "$(antevoro hook zsh)"
  memory search <词>      查事实与经验；memory show <id> 看版本链；memory review 记忆的账（久没回想、来源失效、疑似矛盾、取代链、体积）
  replay <wakeId> [--charter 路径] [--model 名] [--fresh]
                          从原线程在那次唤醒之前分叉、同一份摘要重跑心智（工具不执行），对比工具调用序列；replay list|show <wakeId>
  hands / wakes / wakes show <id> / tools / triggers`);
    process.exit(command ? 1 : 0);
}
