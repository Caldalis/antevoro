#!/usr/bin/env node
import { startDaemon } from '../daemon/index.ts';
import { grantBrowser } from '../daemon/perception.ts';
import { readPerception, describePerception } from './status.ts';
import { readPlugins, describePlugins } from '../daemon/plugins/state.ts';
import { localTime } from '../shared/time.ts';
import { ensureInitialized } from '../daemon/init.ts';
import { subscribe } from './client.ts';
import { openStore, ask, notify } from './shared.ts';
import { webCmd } from './web.ts';
import { gmailCmd } from './gmail.ts';
import { enabledKinds, screenAllowed, LOOK_LABEL } from '../daemon/look.ts';
import { showInbox, showItem, react, reactById, confirm, undo, diff, answer, cliTypeLabel } from './inbox.ts';
import { tell } from './tell.ts';
import { launchDesktop } from './desktop.ts';
import { EVENT_KINDS } from '../daemon/events.ts';
import { loadConfig, modelReady, ANTEVORO_HOME } from '../shared/config.ts';
import { readLanguage, writeLanguage, normalizeLang } from '../shared/locale.ts';
import { computeMetrics, renderMetrics } from './metrics.ts';
import { renderStatus } from './status.ts';
import { renderOverview } from './overview.ts';
import { isLive } from '../daemon/triggers.ts';
import { runDoctor } from './doctor.ts';
import { zshHook, refreshHook } from './hook.ts';
import { Workspace } from '../daemon/workspace.ts';
import { listReplays, renderReplay } from '../daemon/replay/index.ts';
import { listSecrets, writeSecret, secretsDir } from '../daemon/secrets.ts';
import * as launchd from '../daemon/launchd.ts';
import { fileLogger } from '../daemon/logfile.ts';
import { Guard } from '../daemon/guard.ts';
import { describeCeiling } from '../daemon/record.ts';
import { trustCopy } from '../shared/trust.ts';
import { reviewMemory } from '../daemon/memory-review.ts';
import { Memory } from '../daemon/memory.ts';
import { evalMemory } from '../daemon/memory-eval.ts';
import { DEFAULT_GUARD } from '../shared/types.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

// CLI 是 daemon 的无逻辑客户端（architecture-v3 §1.2）：读库只读，写只经 spool。

const curLang = () => readLanguage(ANTEVORO_HOME);

// 工作区：config 的 [workspaces] roots；没配就用当前仓库（或当前目录）
function workspaceRoots(roots: string[]): string[] {
  if (roots.length) return roots;
  try { return [execSync('git rev-parse --show-toplevel', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()]; } catch { return [process.cwd()]; }
}

// antevoro watch [类…] [--json]：订阅 daemon 的推送，一行一件事；桌面壳用同一个口
async function watch(args: string[]): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  const json = args.includes('--json');
  const kinds = args.filter((a) => a !== '--json');
  const bad = kinds.filter((k) => !(EVENT_KINDS as readonly string[]).includes(k));
  if (bad.length) { console.log(zh ? `不认识的事件类 ${bad.join('、')}；有：${EVENT_KINDS.join('、')}` : `Unknown event kind(s): ${bad.join(', ')}; valid: ${EVENT_KINDS.join(', ')}`); process.exit(1); }
  const line = (e: { kind: string; ts: string; data: Record<string, unknown> }): string => {
    const d = e.data;
    const t = localTime(e.ts).slice(11);
    const s = (k: string) => (d[k] === undefined || d[k] === null ? '' : String(d[k]));
    switch (e.kind) {
      case 'inbox': { const items = (d.items as Array<{ type: string; title: string; badges: string[] }>) ?? []; return `${t} ${zh ? `收件箱 ${items.length} 条` : `inbox ${items.length}`}${s('badge') ? `: ${s('badge')}` : ''}${items.length ? `\n${items.slice(0, 8).map((i) => `      [${cliTypeLabel(i.type, lang)}]${i.badges.length ? ` [${i.badges.join('] [')}]` : ''} ${i.title}`).join('\n')}` : ''}`; }
      case 'wake': return `${t} ${zh ? '心智' : 'chief'} ${s('phase') === 'started' ? `${zh ? '醒了' : 'woke'} ${s('wakeId')}: ${((d.reasons as string[]) ?? []).join('; ').slice(0, 100)}` : `${zh ? '睡了' : 'slept'} ${s('wakeId')} (${s('endedWith')}, ${s('toolCalls')} tools): ${s('outcome').slice(0, 120)}`}`;
      case 'hands': return `${t} ${zh ? '手' : 'hand'} ${s('id')} ${s('state')}: ${s('what')}`;
      case 'attention': return `${t} ${zh ? '注意' : 'attention'} ${s('before')} → ${s('state')}${d.idleMinutes !== null ? ` (${zh ? `空闲 ${s('idleMinutes')} 分钟` : `idle ${s('idleMinutes')}m`})` : ''}`;
      case 'signal': return `${t} ${zh ? '信号' : 'signal'} ${s('source')}/${s('type')} (${s('salience')}): ${s('summary').slice(0, 120)}`;
      case 'halt': return `${t} ${d.halted ? `${zh ? '紧急停止：' : 'halted: '}${s('why')}` : (zh ? '解除停止' : 'resumed')}`;
      case 'gui': return `${t} ${zh ? '桌面' : 'gui'} ${s('phase')}${s('app') ? ` ${s('app')}` : ''}${s('step') ? ` #${s('step')} ${s('tool')}${d.ok === false ? ' failed' : ''}` : ''}${s('why') ? `: ${s('why')}` : ''}${s('title') ? `: ${s('title')}` : ''}${d.found !== undefined ? `: postcondition ${d.found ? 'met' : 'not met'} (${s('steps')} steps, ${s('secs')}s, ${s('outcome')})` : ''}${d.phase === 'finished' ? `: ${d.ok ? 'done' : 'failed'} ${s('detail').slice(0, 120)}` : ''}`;
      case 'perception': { const f = d.front as { app?: string; title?: string | null; host?: string | null; excluded?: boolean } | null; return `${t} ${zh ? '感知' : 'perception'} ${s('event')}${f ? `: ${f.excluded ? '(excluded)' : `${f.app ?? ''}${f.host ? ` (${f.host})` : f.title ? ` "${f.title.slice(0, 40)}"` : ''}`}` : ''}${d.locked ? ', locked' : ''}${d.asleep ? ', asleep' : ''}`; }
      default: return `${t} ${e.kind} ${JSON.stringify(d).slice(0, 200)}`;
    }
  };
  const sub = await subscribe(ANTEVORO_HOME, kinds, (e) => console.log(json ? JSON.stringify(e) : line(e)), (why) => { console.log(zh ? `连接断了：${why}` : `Disconnected: ${why}`); process.exit(0); });
  if (!sub) { console.log(zh ? 'daemon 没在跑（没有 socket），推送只在它在跑时有' : 'Daemon is not running (no socket); streaming requires a running daemon'); process.exit(1); }
  const snap = sub.snapshot as { attention?: { state: string }; halted?: unknown; chief?: { awake: boolean }; hands?: unknown[]; inbox?: { badge: string; items: unknown[] }; takeover?: { queued: string[]; running: string | null } } | null;
  if (json) console.log(JSON.stringify({ snapshot: sub.snapshot }));
  else if (snap) console.log(zh
    ? `已订阅 ${sub.kinds.join('、')}。此刻：注意 ${snap.attention?.state ?? '?'}${snap.halted ? '，紧急停止中' : ''}，心智${snap.chief?.awake ? '醒着' : '睡着'}，手 ${snap.hands?.length ?? 0} 只在跑，收件箱 ${snap.inbox?.items.length ?? 0} 条${snap.takeover?.queued.length ? `，${snap.takeover.queued.length} 条桌面操作等你离开` : ''}${snap.takeover?.running ? `，桌面操作 ${snap.takeover.running} 正在执行` : ''}。Ctrl-C 退出`
    : `Subscribed to ${sub.kinds.join(', ')}. Now: attention=${snap.attention?.state ?? '?'}${snap.halted ? ', HALTED' : ''}, chief=${snap.chief?.awake ? 'awake' : 'asleep'}, hands=${snap.hands?.length ?? 0}, inbox=${snap.inbox?.items.length ?? 0}${snap.takeover?.queued.length ? `, ${snap.takeover.queued.length} GUI queued` : ''}${snap.takeover?.running ? `, GUI ${snap.takeover.running} running` : ''}. Ctrl-C to exit`);
  await new Promise(() => {});
}

function metrics(sinceArg?: string): void {
  const store = openStore();
  const first = store.listWakes(100_000).at(-1)?.ts ?? new Date(0).toISOString();
  const since = sinceArg === 'today' ? new Date(new Date().setHours(0, 0, 0, 0)).toISOString() : sinceArg && /^\d+d$/.test(sinceArg) ? new Date(Date.now() - Number(sinceArg.slice(0, -1)) * 86_400_000).toISOString() : first;
  console.log(renderMetrics(computeMetrics(store, since), curLang()));
  store.close();
}

async function doctor(): Promise<void> {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  const lines = await runDoctor(store, cfg, curLang());
  store.close();
  console.log(lines.join('\n'));
}

function status(): void {
  const lang = curLang();
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  console.log(renderStatus(store, cfg, lang));
  const ws = new Workspace(workspaceRoots(cfg.workspaces.roots));
  console.log(lang === 'zh'
    ? `工作区：${ws.describe()}；仓库 ${ws.repos().map((r) => r.name).join('、') || '（没有）'}`
    : `Workspace: ${ws.describe()}; repos: ${ws.repos().map((r) => r.name).join(', ') || '(none)'}`);
  store.close();
}

function overview(): void {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  console.log(renderOverview(store, cfg, curLang()));
  store.close();
}

async function goalAdd(statement: string): Promise<void> {
  const zh = curLang() === 'zh';
  const r = await ask<{ ok: boolean; goalId?: string }>({ kind: 'goal_add', statement }, 15_000, false);
  console.log(r?.ok
    ? (zh ? `总目标已建：${r.goalId}。心智会在下一拍醒来定向。` : `Top-level goal created: ${r.goalId}. Chief will orient on the next tick.`)
    : (zh ? '已交给 daemon（没等到回执，它可能没在运行）' : 'Queued for daemon (no reply — it may not be running)'));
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
  const ws = new Workspace(workspaceRoots(cfg.workspaces.roots));
  const r = reviewMemory(store, new Date(), [...ws.roots, ...ws.repos().map((x) => x.path)], join(ANTEVORO_HOME, 'wakes'));
  store.close();
  for (const l of r.lines) console.log(`- ${l}`);
}

// 记忆评测：改述检索、行为（决定前查没查记忆）、预取覆盖、体积与信任审计
function memoryEval(daysArg?: string): void {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  const memory = new Memory(store, join(ANTEVORO_HOME, 'memory'));
  const ws = new Workspace(workspaceRoots(cfg.workspaces.roots));
  const days = daysArg && /^\d+$/.test(daysArg) ? Number(daysArg) : 30;
  const r = evalMemory(store, memory, { home: ANTEVORO_HOME, days, roots: [...ws.roots, ...ws.repos().map((x) => x.path)] });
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
    const transcript = join(ANTEVORO_HOME, 'wakes', id, 'transcript.jsonl');
    if (existsSync(transcript)) {
      console.log('\n--- 转录（第 0 层，单条截断）---');
      for (const line of readFileSync(transcript, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as { ts?: string; kind?: string; tool?: string; outcome?: string; endedWith?: string; text?: string; output?: string; reasons?: string[]; command?: string };
          const head = `${String(r.ts ?? '').slice(11, 19)} ${r.kind ?? '?'}${r.tool ? ` ${r.tool}` : ''}${r.outcome ? ` ${r.outcome}` : ''}${r.endedWith ? ` ${r.endedWith}` : ''}`;
          const body = String(r.text ?? r.output ?? (r.reasons ?? []).join('；') ?? r.command ?? '').replace(/\s+/g, ' ').slice(0, 160);
          console.log(`${head} ${body}`);
        } catch { /* 坏行跳过 */ }
      }
    }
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
  const r = await ask<{ ok: boolean; path?: string; verdict?: string; detail?: string }>({ kind: 'replay', wakeId, charterPath, model, seed }, 25 * 60_000, true);
  if (!r) { console.log('daemon 没有回执。它在运行吗？'); process.exitCode = 1; return; }
  if (!r.ok) { console.log(`✗ ${r.detail}`); process.exitCode = 1; return; }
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
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'goal_patch', ...req }, 15_000, true);
  console.log(r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : '没等到 daemon 的回执，它在运行吗？');
  if (!r?.ok) process.exitCode = 1;
}

// 守卫：antevoro guard 看现值；guard ceiling L1 [7d|2026-11-07|off] 设阶段门；guard set <键> <JSON>
async function guardCmd(sub: string | undefined, args: string[]): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  const tc = trustCopy(lang);
  if (!sub) {
    const store = openStore();
    const guard = new Guard(store, loadConfig(ANTEVORO_HOME).guard);
    const v = guard.values() as unknown as Record<string, unknown>;
    const c = guard.ceiling(new Date());
    console.log(`${zh ? '权限模式：' : 'Permission mode: '}${tc.label[v.trustMode as keyof typeof tc.label] ?? String(v.trustMode)} (${String(v.trustMode)})`);
    console.log(c ? describeCeiling(c, lang) : (zh ? '权威上限：无' : 'Authority ceiling: none'));
    for (const k of Object.keys(DEFAULT_GUARD)) if (!k.startsWith('authorityCeiling')) console.log(`${k} = ${JSON.stringify(v[k])}`);
    store.close();
    return;
  }
  let values: Record<string, unknown>;
  let note = '';
  if (sub === 'ceiling') {
    const [level, when, ...why] = args;
    if (!level || !/^(L[0-4]|off)$/i.test(level)) { console.log(zh ? '用法：antevoro guard ceiling <L0-L4|off> [7d|2026-11-07T09:00|forever] [为什么]' : 'Usage: antevoro guard ceiling <L0-L4|off> [7d|2026-11-07T09:00|forever] [reason]'); process.exit(1); }
    if (level.toLowerCase() === 'off') values = { authorityCeiling: '', authorityCeilingUntil: '' };
    else {
      let until = '';
      if (when && when !== 'forever') {
        const days = /^(\d+)d$/.exec(when);
        const at = days ? Date.now() + Number(days[1]) * 86_400_000 : new Date(when).getTime();
        if (Number.isNaN(at)) { console.log(zh ? `${when} 不是时长（7d）也不是时刻（2026-11-07T09:00）` : `${when} is neither a duration (7d) nor a timestamp (2026-11-07T09:00)`); process.exit(1); }
        until = new Date(at).toISOString();
      }
      values = { authorityCeiling: level.toUpperCase(), authorityCeilingUntil: until };
    }
    note = why.join(' ');
  } else if (sub === 'set') {
    const [key, raw, ...why] = args;
    if (!key || raw === undefined) { console.log(zh ? '用法：antevoro guard set <键> <JSON 值> [为什么]；键见 antevoro guard' : 'Usage: antevoro guard set <key> <JSON> [reason] (run antevoro guard for keys)'); process.exit(1); }
    let value: unknown;
    try { value = JSON.parse(raw); } catch { console.log(zh ? `${raw} 不是合法 JSON（字符串要带引号）` : `${raw} is not valid JSON (quote strings)`); process.exit(1); }
    values = { [key]: value };
    note = why.join(' ');
  } else if (sub === 'mode') {
    const [mode, ...rest] = args;
    if (mode !== 'auto' && mode !== 'open' && mode !== 'bypass') {
      console.log(zh
        ? '用法：antevoro guard mode <auto|open|bypass> [为什么]；auto 按目标的等级走（默认）；open 全部放开，落地仍每次问你；bypass 落地不问（危险，要加 --yes）'
        : 'Usage: antevoro guard mode <auto|open|bypass> [reason]; auto = per-goal authority (default); open = unrestricted, still asks before landing; bypass = auto-execute (dangerous, requires --yes)');
      process.exit(1);
    }
    if (mode === 'bypass' && !args.includes('--yes')) {
      console.log(`${tc.label.bypass}: ${tc.help.bypass}\n${tc.bypassRisks.map((r) => `- ${r}`).join('\n')}\n${zh ? '不建议开启。看明白了仍要开：antevoro guard mode bypass --yes' : 'Not recommended. If you understand the risks: antevoro guard mode bypass --yes'}`);
      process.exit(1);
    }
    values = { trustMode: mode };
    note = rest.filter((a) => a !== '--yes').join(' ');
  } else if (sub === 'task') {
    const [mode, ...rest] = args;
    if (mode !== 'default' && mode !== 'open') {
      console.log(zh
        ? '用法：antevoro guard task <default|open> [为什么]；open：你主动说的任务里，心智可以派不受沙箱限制的手；项目自己醒来做的事不受影响，仍是默认档'
        : 'Usage: antevoro guard task <default|open> [reason]; open allows unrestricted hands for user-initiated requests; proactive wakes remain sandboxed');
      process.exit(1);
    }
    if (mode === 'open' && !args.includes('--yes')) {
      console.log(tc.taskAccessHelp);
      for (const r of tc.taskAccessRisks) console.log(`- ${r}`);
      console.log(zh ? '看明白了仍要开：antevoro guard task open --yes' : 'If you understand the risks: antevoro guard task open --yes');
      process.exit(1);
    }
    values = { userTaskAccess: mode };
    note = rest.filter((a) => a !== '--yes').join(' ');
  } else {
    console.log(zh
      ? '用法：antevoro guard | guard ceiling <L0-L4|off> [时长|时刻] [为什么] | guard mode <auto|open|bypass> [为什么] | guard set <键> <JSON> [为什么] | guard task <default|open> [为什么]'
      : 'Usage: antevoro guard | guard ceiling <L0-L4|off> [duration|time] | guard mode <auto|open|bypass> | guard set <key> <JSON> | guard task <default|open>');
    process.exit(1);
  }
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'guard_set', values, note }, 15_000, false);
  console.log(r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : (zh ? '没等到 daemon 的回执。请求留在 spool/ 里：daemon 没在跑就等它启动，启动时先于第一次唤醒应用；在跑的话看 daemon.log' : 'No reply from daemon. Request queued in spool/ and will apply on startup.'));
}

// 紧急停止（architecture §11）：停全部手、打断心智，此后不唤醒、不派手、不落地，直到 resume。daemon 不在跑时请求留在 spool 里，它一起来就先停
async function haltCmd(args: string[]): Promise<void> {
  const zh = curLang() === 'zh';
  const notifyFlag = args.includes('--notify');
  const why = args.filter((a) => a !== '--notify').join(' ').trim();
  ensureInitialized(ANTEVORO_HOME);
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'halt', why }, 20_000, false);
  const msg = r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : (zh ? '没等到 daemon 的回执。请求留在 spool/ 里：daemon 一启动就先执行它；在跑的话看 daemon.log。要连 daemon 一起停：antevoro service uninstall' : 'No reply from daemon. Request queued in spool/ and will execute on startup. To stop the service too: antevoro service uninstall');
  console.log(msg);
  if (notifyFlag) notify(r?.ok ? (zh ? '已紧急停止' : 'Emergency stop active') : (zh ? '紧急停止已排队' : 'Emergency stop queued'), r ? r.detail : (zh ? 'antevoro 没在跑：请求已排队，一启动就会停下' : 'antevoro is not running; stop is queued for startup'));
}

async function resumeCmd(args: string[]): Promise<void> {
  const zh = curLang() === 'zh';
  const notifyFlag = args.includes('--notify');
  ensureInitialized(ANTEVORO_HOME);
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'resume' }, 20_000, true);
  const msg = r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : (zh ? '没等到 daemon 的回执，它在运行吗？' : 'No reply from daemon. Is it running?');
  console.log(msg);
  if (notifyFlag) notify(r?.ok ? (zh ? '已解除停止' : 'Resumed') : (zh ? '没有解除停止' : 'Could not resume'), r ? r.detail : (zh ? 'antevoro 没在运行' : 'antevoro is not running'));
  if (!r?.ok) process.exitCode = 1;
}

// 飞书信号源的状态：日程、会议、@ 各自在不在跑、缺什么 scope；grant 交给 lark-cli 走一次用户授权（增量，已有的 scope 不丢）
function larkCmd(sub: string | undefined): void {
  const lang = curLang();
  const zh = lang === 'zh';
  if (sub === 'grant') {
    const p = readPlugins(ANTEVORO_HOME)?.find((x) => x.name === 'lark');
    const missing = new Set<string>(p?.detail.match(/[a-z_]+:[\w.]+:[a-z_]+/g) ?? []);
    if (!missing.size) for (const s of ['calendar:calendar.event:read', 'vc:meeting.meetingevent:read']) missing.add(s);
    console.log(zh
      ? `要授的 scope：${[...missing].join(' ')}\n下面交给 lark-cli：它会给你一个链接或二维码，在飞书里点一次"同意"。授完 daemon 半小时内自动接上，等不及就 antevoro service restart\n`
      : `Scopes to grant: ${[...missing].join(' ')}\nHanding off to lark-cli; approve in Lark, then run antevoro service restart (or wait ~30m for auto-reconnect).\n`);
    const r = spawnSync('lark-cli', ['auth', 'login', '--scope', [...missing].join(' ')], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  console.log(describePlugins(readPlugins(ANTEVORO_HOME)?.filter((x) => x.name === 'lark') ?? null, true, lang).join('\n'));
}

// 密钥：antevoro secrets 列出；secrets set <环境变量名> 从 stdin 读一行（不经命令行参数，不进 shell 历史）
async function secretsCmd(sub: string | undefined, args: string[]): Promise<void> {
  const zh = curLang() === 'zh';
  ensureInitialized(ANTEVORO_HOME);
  if (sub === 'set') {
    const name = args[0];
    if (!name) { console.log(zh ? '用法：echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY' : 'Usage: echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY'); process.exit(1); }
    const value = (await readStdin()).trim();
    if (!value) { console.log(zh ? 'stdin 里没有值' : 'No value on stdin'); process.exit(1); }
    const path = writeSecret(ANTEVORO_HOME, name, value);
    console.log(zh ? `已写 ${path}（0600）。daemon 下次启动读入 app-server 的环境；常驻的话 antevoro service restart` : `Wrote ${path} (0600). Loaded on next daemon start; run antevoro service restart if running.`);
    return;
  }
  const rows = listSecrets(ANTEVORO_HOME);
  if (!rows.length) { console.log(zh ? `${secretsDir(ANTEVORO_HOME)} 里还没有密钥。写入：echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY` : `No secrets in ${secretsDir(ANTEVORO_HOME)} yet. Add one: echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY`); return; }
  for (const r of rows) console.log(`${r.name}  mode ${r.mode}  ${r.bytes} ${zh ? '字节' : 'bytes'}${r.mode !== '600' ? (zh ? '  ← 别人也能读，chmod 600' : '  ← readable by others, chmod 600') : ''}`);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => { let buf = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { buf += c; }); process.stdin.on('end', () => resolve(buf)); });
}

// 感知助手的状态；grant-browser 是唯一会弹系统授权框的时刻（读浏览器当前标签要 Apple Events 权限）
async function perceptionCmd(sub: string | undefined): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  if (sub === 'grant-accessibility') {
    ensureInitialized(ANTEVORO_HOME);
    const r = await ask<{ ok: boolean; detail: string }>({ kind: 'perception_grant', what: 'accessibility' }, 8_000, true);
    console.log(r ? r.detail : (zh ? '没等到 daemon 的回执：daemon 在跑吗？辅助功能权限归属当前运行的 Antevoro 常驻服务，需在它运行时请求' : 'No reply from daemon (is it running?). Accessibility permission is attributed to the running Antevoro service and must be requested while it is active.'));
    if (!r?.ok) process.exitCode = 1;
    return;
  }
  if (sub === 'grant-browser') {
    ensureInitialized(ANTEVORO_HOME);
    const r = await ask<{ ok: boolean; detail: string }>({ kind: 'perception_grant', what: 'browser' }, 8_000, true);
    if (r?.ok) { console.log(r.detail); return; }
    if (r) console.log(`${r.detail}${zh ? '；改在本地弹框（只对前台跑的 daemon 有效）' : '; falling back to local prompt'}`);
    const rows = grantBrowser(ANTEVORO_HOME, (l) => console.log(l));
    if (!rows.length) { console.log(zh ? '没有找到支持的浏览器（Chrome、Safari、Edge、Brave、Arc）' : 'No supported browsers found (Chrome, Safari, Edge, Brave, Arc)'); return; }
    for (const row of rows) {
      const st = row.result === 'granted' ? (zh ? '已授权' : 'granted')
        : row.result === 'not-running' ? (zh ? '浏览器没开，先打开它再来一次' : 'browser not running — open it and retry')
        : row.result === 'denied' ? (zh ? '被拒绝了（系统设置 → 隐私与安全性 → 自动化 里可以改）' : 'denied (change in System Settings → Privacy & Security → Automation)')
        : row.result;
      console.log(`${row.bundle}: ${st}`);
    }
    console.log(zh ? '常驻的话 antevoro service restart 让助手重新查一次权限' : 'Run antevoro service restart so the helper re-checks permissions');
    return;
  }
  const p = readPerception(ANTEVORO_HOME);
  console.log(describePerception(p, lang));
  if (p?.alive && p.front && !p.front.excluded) console.log(`${zh ? '前台：' : 'Front: '}${p.front.app}${p.front.title ? ` "${p.front.title}"` : ''}${p.front.host ? ` ${p.front.host}` : ''}; ${zh ? '采样于' : 'sampled'} ${p.sampleAt ? localTime(p.sampleAt) : '-'}`);
  const cfg = loadConfig(ANTEVORO_HOME).perception;
  console.log(zh
    ? `排除的应用：${cfg.excludedApps.join('、')}${cfg.excludedHosts.length ? `；排除的站点：${cfg.excludedHosts.join('、')}` : ''}；活动账保留 ${cfg.retentionDays} 天`
    : `Excluded apps: ${cfg.excludedApps.join(', ')}${cfg.excludedHosts.length ? `; excluded hosts: ${cfg.excludedHosts.join(', ')}` : ''}; retention ${cfg.retentionDays} days`);
  const kinds = enabledKinds(cfg);
  console.log(zh
    ? `主动看（look、screenshot）：${kinds.length ? kinds.map((k) => LOOK_LABEL[k]).join('、') : '一类都没打开'}${screenAllowed(cfg) ? '；整个屏幕能截' : ''}（config.toml [perception] look_*，或桌面端 设置 → 感知）`
    : `Active look / screenshot: ${kinds.length ? kinds.join(', ') : 'all off'}${screenAllowed(cfg) ? '; full-screen enabled' : ''} (config.toml [perception] look_* or Settings → Perception)`);
  if (p?.alive && Object.values(p.browsers).some((s) => s === 'denied' || s === 'would-prompt')) console.log(zh ? '浏览器标签还没授权：antevoro perception grant-browser（会弹一次系统授权框）' : 'Browser tab permission missing: run antevoro perception grant-browser');
  if (p?.alive && p.accessibility === false) console.log(zh ? '窗口标题、主动读屏与桌面操作要辅助功能权限：antevoro perception grant-accessibility（系统设置里勾上 Antevoro）' : 'Window titles, active reading, and GUI actions need Accessibility permission: run antevoro perception grant-accessibility and enable Antevoro in System Settings');
}

function serviceCmd(sub: string | undefined, args: string[] = []): void {
  const zh = curLang() === 'zh';
  const notifyFlag = args.includes('--notify');
  if (sub === 'install') {
    ensureInitialized(ANTEVORO_HOME);
    const cfg = loadConfig(ANTEVORO_HOME);
    if (!listSecrets(ANTEVORO_HOME).length) console.log(zh ? `提醒：${secretsDir(ANTEVORO_HOME)} 里没有密钥，launchd 下没有你的 shell 环境，模型会连不上。先 echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY` : `Note: no secrets in ${secretsDir(ANTEVORO_HOME)}; launchd does not inherit shell env. Run: echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY`);
    const cwd = workspaceRoots(cfg.workspaces.roots)[0]!;
    const path = launchd.install({ home: ANTEVORO_HOME, node: process.execPath, path: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', cwd });
    console.log(zh ? `已装 ${path} 并拉起；日志 ${join(ANTEVORO_HOME, 'daemon.log')}。看状态：antevoro service status` : `Installed ${path} and started; log: ${join(ANTEVORO_HOME, 'daemon.log')}. Check with: antevoro service status`);
  } else if (sub === 'uninstall') {
    console.log(launchd.uninstall() ? (zh ? '已停并删掉 LaunchAgent' : 'Stopped and removed LaunchAgent') : (zh ? '没有装过' : 'Not installed'));
  } else if (sub === 'restart') {
    try {
      launchd.restart();
      console.log(zh ? '已让 launchd 重拉' : 'Requested launchd restart');
      if (notifyFlag) notify(zh ? '已重新拉起' : 'Restarted', zh ? '已让系统重新启动 antevoro 常驻服务' : 'Requested macOS to restart the antevoro background service');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.log(`${zh ? '重拉失败：' : 'Restart failed: '}${msg}`);
      if (notifyFlag) notify(zh ? '重新拉起失败' : 'Restart failed', msg);
      process.exit(1);
    }
  } else {
    const st = launchd.status();
    console.log(zh
      ? `${st.installed ? '已装' : '未装'}；${st.running ? `在跑，pid ${st.pid}` : '没在跑'}${st.lastExit ? `；上次退出 ${st.lastExit}` : ''}；plist ${launchd.plistPath()}`
      : `${st.installed ? 'installed' : 'not installed'}; ${st.running ? `running, pid ${st.pid}` : 'not running'}${st.lastExit ? `; last exit ${st.lastExit}` : ''}; plist ${launchd.plistPath()}`);
  }
}

function languageCmd(next?: string): void {
  if (!next) { console.log(readLanguage(ANTEVORO_HOME)); return; }
  if (next !== 'en' && next !== 'zh') {
    console.log('Usage: antevoro language [en|zh]');
    process.exit(1);
  }
  const lang = normalizeLang(next);
  writeLanguage(ANTEVORO_HOME, lang);
  console.log(lang === 'zh' ? '语言已切换为简体中文（zh）' : 'Language set to English (en)');
}

const [command, sub, ...rest] = process.argv.slice(2);
const argText = () => [sub, ...rest].filter((x) => x !== undefined).join(' ').trim();

switch (command) {
  case 'daemon': {
    if (sub !== 'start') { console.log('用法：antevoro daemon start [--log 路径]'); process.exit(1); }
    ensureInitialized(ANTEVORO_HOME);
    if (refreshHook(ANTEVORO_HOME)) console.log('[init] 更新 hook.zsh 到新模板（新开的 shell 生效）');
    const config = loadConfig(ANTEVORO_HOME);
    if (!modelReady(config.models.chief)) console.warn('[init] 模型还没配置：在 设置 → 模型 里填模型名和提供方（或写 ~/.antevoro/config.toml 的 [models.chief]），起来后不会醒。');
    const logAt = rest.indexOf('--log');
    const log = logAt >= 0 && rest[logAt + 1] ? fileLogger(rest[logAt + 1]!) : undefined;
    await startDaemon(config, workspaceRoots(config.workspaces.roots), log);
    break;
  }
  case 'tell': {
    const words = [sub, ...rest].filter((x): x is string => x !== undefined);
    const text = words.filter((x) => x !== '--no-wait').join(' ').trim();
    if (!text) { console.log('用法：antevoro tell <一句话> [--no-wait]'); process.exit(1); }
    await tell(text, !words.includes('--no-wait'));
    break;
  }
  case 'goal':
    if (sub === 'add') await goalAdd(rest.join(' ').trim());
    else if (sub === 'authority' || sub === 'drop' || sub === 'scope') await goalPatch(sub, rest);
    else goals();
    break;
  case 'inbox':
    if (sub === 'show') showItem(rest[0]);
    else showInbox();
    break;
  case 'react':
    if (sub === '--id') await reactById(rest);
    else await react(argText());
    break;
  case 'diff': diff(sub); break;
  case 'answer': await answer(sub); break;
  case 'undo':
    await undo(sub, rest.join(' ').trim());
    break;
  case 'confirm':
    if (!sub || !/^(\d+|item-[\w-]+)$/.test(sub) || (rest[0] !== undefined && rest[0] !== 'now')) { console.log('用法：antevoro confirm <n> [now]（n 来自 antevoro inbox；桌面操作默认等你离开再执行，now 是现在就跑）'); process.exit(1); }
    await confirm(sub, rest[0] === 'now');
    break;
  case 'watch': await watch([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'guard': await guardCmd(sub, rest); break;
  case 'perception': await perceptionCmd(sub); break;
  case 'stop': await haltCmd([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'resume': await resumeCmd([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'lark': larkCmd(sub); break;
  case 'secrets': await secretsCmd(sub, rest); break;
  case 'service': serviceCmd(sub, rest); break;
  case 'metrics': metrics(sub); break;
  case 'status': status(); break;
  case 'overview': overview(); break;
  case 'doctor': await doctor(); break;
  case 'desktop': await launchDesktop([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'hook':
    if (sub !== 'zsh') { console.log('用法：eval "$(antevoro hook zsh)"'); process.exit(1); }
    process.stdout.write(zshHook(ANTEVORO_HOME));
    break;
  case 'memory':
    if (sub === 'search') memorySearch(rest.join(' '));
    else if (sub === 'show') memoryShow(rest[0] ?? '');
    else if (sub === 'review') memoryReview();
    else if (sub === 'eval') memoryEval(rest[0]);
    else console.log('用法：antevoro memory search <词> | memory show <id> | memory review | memory eval [天数]');
    break;
  case 'hands': hands(); break;
  case 'wakes': wakes(sub === 'show' ? rest[0] : undefined); break;
  case 'tools': tools(); break;
  case 'replay': await replay([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'triggers': triggers(); break;
  case 'web': webCmd(sub, rest); break;
  case 'gmail': await gmailCmd(sub, rest); break;
  case 'language': languageCmd(sub); break;
  default:
    console.log(curLang() === 'zh'
      ? `antevoro

  desktop [页面]          打开桌面端（已开着直接切到前台并跳转页面），下面这些命令能做的界面上都能做
  language [en|zh]        查看或切换语言（默认英文 en）
  daemon start [--log 路径]  前台启动 daemon
  service install|status|restart|uninstall  常驻：launchd 用户代理，日志在 ~/.antevoro/daemon.log
  secrets / secrets set <环境变量名>  模型 key 放 ~/.antevoro/secrets/<名>（0600，从 stdin 读）
  guard / guard ceiling <L0-L4|off> [7d|时刻] / guard set <键> <JSON>  看、设守卫与权威上限
  tell <一句话> [--no-wait]  对心智说一句（立刻叫醒），等待这次唤醒结果
  goal add <一句话>        立一个总目标；goal 列出目标
  goal authority <id> <能力> <L0-L4>   手动调权威；goal scope <id> <能力> '<JSON>' 设 L4 范围；goal drop <id> 归档
  inbox / inbox show <n>  看收件箱 / 看一条细节
  diff <n>                看一条"要你决定"的全部改动
  react "1Y 2A 3=2 …"     反应；react --id <条目 id> <字母> 按 id 反应
  confirm <n> [now]       R3 单独确认
  undo [n] [为什么]        撤销最近一次（或第 n 条）已落地的决定
  status                  手、预算、守卫、注意状态、感知、下次会醒
  watch [类…] [--json]    订阅 daemon 实时推送
  perception [grant-browser|grant-accessibility]  感知助手状态与授权
  lark [grant]            飞书信号源状态与授权
  gmail auth <client_secret.json> [--token-file 路径] [--force]  邮件插件授权
  stop [为什么] / resume   紧急停止 / 解除停止
  web [n] / web show <id>  联网记录
  metrics [today|7d]      效率指标
  overview                总览一页
  doctor                  体检
  hook zsh                打印 zsh 钩子：eval "$(antevoro hook zsh)"
  memory search <词> | memory show <id> | memory review | memory eval [天数]
  replay <wakeId> [--charter 路径] [--model 名] [--fresh] | replay list|show <wakeId>
  hands / wakes / wakes show <id> / tools / triggers`
      : `antevoro

  desktop [route]         Open desktop app (focuses existing window and navigates to route)
  language [en|zh]        Show or switch language (default: en)
  daemon start [--log path]  Start daemon in foreground
  service install|status|restart|uninstall  Manage macOS LaunchAgent (log: ~/.antevoro/daemon.log)
  secrets / secrets set <ENV_VAR>  Manage API keys in ~/.antevoro/secrets/ (0600, reads stdin)
  guard / guard ceiling <L0-L4|off> [7d|time] / guard mode <auto|open|bypass> / guard set <key> <JSON>
  tell <message> [--no-wait]  Speak directly to Chief and wait for this wake's result
  goal / goal add <statement> / goal authority <id> <cap> <L0-L4> / goal scope <id> <cap> '<JSON>' / goal drop <id>
  inbox / inbox show <n>  Inspect Inbox / item details
  diff <n>                View full diff for a decision item
  react "1Y 2A 3=2 …"     React to items; react --id <item-id> <letter>
  confirm <n> [now]       Explicit confirmation for R3 actions
  undo [n] [reason]       Undo latest (or item #n) landed decision
  status                  Hands, budget, guard, attention, perception, and next wake
  watch [kinds…] [--json] Stream live daemon events
  perception [grant-browser|grant-accessibility]  Perception helper status & grants
  lark [grant]            Lark plugin status & scope authorization
  gmail auth <client_secret.json> [--token-file path] [--force]  Authorize Gmail plugin
  stop [reason] / resume  Emergency stop / resume
  web [n] / web show <id> Web search & fetch log
  metrics [today|7d]      Efficiency and autonomy metrics
  overview                Single-page overview
  doctor                  Diagnostics and setup checks
  hook zsh                Print zsh hook (tier 2): eval "$(antevoro hook zsh)"
  memory search <query> | memory show <id> | memory review | memory eval [days]
  replay <wakeId> [--charter path] [--model name] [--fresh] | replay list|show <wakeId>
  hands / wakes / wakes show <id> / tools / triggers`);
    process.exit(command ? 1 : 0);
}
