#!/usr/bin/env node
import { startDaemon } from '../daemon/index.ts';
import { ensureInitialized } from '../daemon/init.ts';
import { writeSpool, writeSpoolRequest, writeAtomic, repliesDir } from '../daemon/sources/spool.ts';
import { Store } from '../store/repo.ts';
import { parseReact } from '../shared/react-syntax.ts';
import { loadConfig, ANTEVORO_HOME } from '../shared/config.ts';
import type { InboxItem } from '../shared/types.ts';
import { computeMetrics, renderMetrics } from './metrics.ts';
import { renderStatus } from './status.ts';
import { zshHook } from './hook.ts';
import { renderConfirm, readConfirmLetter } from './confirm.ts';
import { Workspace } from '../daemon/workspace.ts';
import { latestLanded } from '../daemon/reactions.ts';
import { listReplays, renderReplay } from '../daemon/replay/index.ts';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

// CLI 是 daemon 的无逻辑客户端（architecture-v3 §1.2）：读库只读，写只经 spool。

const DB_PATH = join(ANTEVORO_HOME, 'store.sqlite');
const SPOOL = join(ANTEVORO_HOME, 'spool');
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

async function waitReply<T>(id: string, timeoutMs = 60_000): Promise<T | null> {
  const reply = join(repliesDir(SPOOL), `${id}.json`);
  for (let waited = 0; waited < timeoutMs; waited += 500) {
    if (existsSync(reply)) { const r = JSON.parse(readFileSync(reply, 'utf8')) as T; rmSync(reply, { force: true }); return r; }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

function showInbox(): void {
  const store = openStore();
  const items = store.listItems({ status: ['published', 'held'] })
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt));
  store.close();
  mkdirSync(join(ANTEVORO_HOME, 'cli'), { recursive: true });
  writeAtomic(LAST_INBOX, JSON.stringify(items.map((i) => i.id)));
  writeSpool(SPOOL, { source: 'user', type: 'inbox.read', summary: `用户看了收件箱，${items.length} 条`, salience: 0 });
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
  const id = writeSpoolRequest(SPOOL, { kind: 'react', picks: mapped, note });
  const outcomes = await waitReply<Array<{ reaction: string; title: string; ok: boolean; detail: string }>>(id);
  if (!outcomes) { console.log('daemon 60 秒内没有回执。它在运行吗？请求留在 spool 里，daemon 起来后会处理'); return; }
  for (const o of outcomes) console.log(`${o.ok ? '✓' : '✗'} ${o.reaction} ${o.title.slice(0, 50)}：${o.detail}`);
  if (note) console.log(`已记下反馈：${note}`);
}

// R3：先看全貌，再单独 Y 一次
async function confirm(n: number): Promise<void> {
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
  const reqId = writeSpoolRequest(SPOOL, { kind: 'confirm', itemId: it.id });
  const r = await waitReply<{ ok: boolean; detail: string }>(reqId, 15 * 60_000);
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
  console.log(`撤销「${item.title}」（${item.reactedAt?.slice(0, 16) ?? ''} 落地）`);
  const id = writeSpoolRequest(SPOOL, { kind: 'undo', itemId: item.id, note });
  const r = await waitReply<{ ok: boolean; detail: string }>(id);
  if (!r) { console.log('daemon 60 秒内没有回执。它在运行吗？'); return; }
  console.log(`${r.ok ? '✓' : '✗'} ${r.detail}`);
}

function metrics(sinceArg?: string): void {
  const store = openStore();
  const first = store.listWakes(100_000).at(-1)?.ts ?? new Date(0).toISOString();
  const since = sinceArg === 'today' ? new Date(new Date().setHours(0, 0, 0, 0)).toISOString() : sinceArg && /^\d+d$/.test(sinceArg) ? new Date(Date.now() - Number(sinceArg.slice(0, -1)) * 86_400_000).toISOString() : first;
  console.log(renderMetrics(computeMetrics(store, since)));
  store.close();
}

function status(): void {
  const store = openStore();
  const cfg = loadConfig(ANTEVORO_HOME);
  console.log(renderStatus(store, cfg));
  const ws = new Workspace(workspaceRoots(cfg.workspaces.roots));
  console.log(`工作区：${ws.describe()}；仓库 ${ws.repos().map((r) => r.name).join('、') || '（没有）'}`);
  store.close();
}

async function goalAdd(statement: string): Promise<void> {
  const id = writeSpoolRequest(SPOOL, { kind: 'goal_add', statement });
  const r = await waitReply<{ ok: boolean; goalId?: string }>(id, 15_000);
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
    for (const w of store.listWakes(20)) console.log(`${w.id} ${w.ts.slice(0, 16)} ${w.endedWith ?? '进行中'} 工具 ${w.toolCallCount} token ${w.tokens ?? '-'} ${Object.entries(w.flags).filter(([, v]) => v).map(([k]) => k).join(',')} ${(w.outcome ?? '').slice(0, 60)}`);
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
    for (const r of reports) console.log(`${r.ts.slice(0, 16)} ${r.comparison.verdict} 模型 ${r.model} 调用 ${r.calls.length}（原 ${r.original.length}）token ${r.tokens} ${r.endedWith}`);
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
  console.log(`回放 ${wakeId}（${w.ts.slice(0, 16)}，原来 ${w.toolCallCount} 次工具调用）${seed === 'fresh' || !w.turnId ? '，新线程' : '，从原线程分叉'}${model ? `，模型 ${model}` : ''}${charterPath ? `，章程 ${charterPath}` : ''}。心智要重新想一遍，通常一到几分钟…`);
  const id = writeSpoolRequest(SPOOL, { kind: 'replay', wakeId, charterPath, model, seed });
  const r = await waitReply<{ ok: boolean; path?: string; verdict?: string; detail?: string }>(id, 25 * 60_000);
  if (!r) { console.log('daemon 没有回执。它在运行吗？'); return; }
  if (!r.ok) { console.log(`✗ ${r.detail}`); return; }
  console.log(readFileSync(r.path!, 'utf8'));
  console.log(`已存到 ${r.path}`);
}

function tools(): void {
  const store = openStore();
  for (const c of store.listRecentToolCalls(30)) console.log(`${c.ts.slice(0, 16)} ${c.wakeId} ${c.tool} ${c.outcome}${c.whyRejected ? `：${c.whyRejected}` : ''}`);
  store.close();
}

function triggers(): void {
  const store = openStore();
  for (const t of store.listTriggers()) console.log(`${t.id} [${t.state}, by ${t.by}] ${JSON.stringify(t.when)} fires=${t.fires} ${t.why.slice(0, 60)}`);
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

// 用户直接改目标账本：antevoro goal authority <id> <capability> <L0..L4> [为什么]；antevoro goal drop <id> [为什么]
async function goalPatch(sub: string, args: string[]): Promise<void> {
  const [goalId, ...rest] = args;
  if (!goalId) { console.log('用法：antevoro goal authority <id> <capability> <L0-L4> [为什么] | antevoro goal drop <id> [为什么]'); process.exit(1); }
  let req: { goalId: string; authority: Record<string, string> | null; state: string | null; note: string };
  if (sub === 'authority') {
    const [cap, level, ...why] = rest;
    if (!cap || !level) { console.log('用法：antevoro goal authority <id> <capability> <L0-L4> [为什么]'); process.exit(1); }
    req = { goalId, authority: { [cap]: level.toUpperCase() }, state: null, note: why.join(' ') };
  } else {
    req = { goalId, authority: null, state: 'archived', note: rest.join(' ') };
  }
  const id = writeSpoolRequest(SPOOL, { kind: 'goal_patch', ...req });
  const r = await waitReply<{ ok: boolean; detail: string }>(id, 15_000);
  console.log(r ? `${r.ok ? '✓' : '✗'} ${r.detail}` : '没等到 daemon 的回执，它在运行吗？');
}

const [command, sub, ...rest] = process.argv.slice(2);
const argText = () => [sub, ...rest].filter((x) => x !== undefined).join(' ').trim();

switch (command) {
  case 'daemon': {
    if (sub !== 'start') { console.log('用法：antevoro daemon start'); process.exit(1); }
    ensureInitialized(ANTEVORO_HOME);
    const config = loadConfig(ANTEVORO_HOME);
    await startDaemon(config, workspaceRoots(config.workspaces.roots));
    break;
  }
  case 'tell': {
    const text = argText();
    if (!text) { console.log('用法：antevoro tell <一句话>'); process.exit(1); }
    writeSpool(SPOOL, { source: 'user', type: 'user.told', summary: text, salience: 3 });
    console.log('已交给 daemon，下一拍叫醒心智');
    break;
  }
  case 'goal':
    if (sub === 'add') await goalAdd(rest.join(' ').trim());
    else if (sub === 'authority' || sub === 'drop') await goalPatch(sub, rest);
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
    if (!sub || !/^\d+$/.test(sub)) { console.log('用法：antevoro confirm <n>（n 来自 antevoro inbox）'); process.exit(1); }
    await confirm(Number(sub));
    break;
  case 'metrics': metrics(sub); break;
  case 'status': status(); break;
  case 'hook':
    if (sub !== 'zsh') { console.log('用法：eval "$(antevoro hook zsh)"'); process.exit(1); }
    process.stdout.write(zshHook(ANTEVORO_HOME));
    break;
  case 'memory':
    if (sub === 'search') memorySearch(rest.join(' '));
    else if (sub === 'show') memoryShow(rest[0] ?? '');
    else console.log('用法：antevoro memory search <词> | memory show <id>');
    break;
  case 'hands': hands(); break;
  case 'wakes': wakes(sub === 'show' ? rest[0] : undefined); break;
  case 'tools': tools(); break;
  case 'replay': await replay([sub, ...rest].filter((x): x is string => x !== undefined)); break;
  case 'triggers': triggers(); break;
  default:
    console.log(`antevoro

  daemon start            启动 daemon（在仓库根目录）
  tell <一句话>            对心智说一句（显著度 3，立刻叫醒）
  goal add <一句话>        立一个总目标；goal 列出目标（含战绩与非默认权威）
  goal authority <id> <能力> <L0-L4>   手动调权威；goal drop <id> 归档
  inbox / inbox show <n>  看收件箱 / 看一条的细节
  react "1Y 2A 3=2 …"     反应，尾巴是一行时机反馈
  confirm <n>             R3 的单独确认：看配方、改动、对手意见，再 Y 一次
  undo [n] [为什么]        撤销最近一次（或第 n 条）已落地的决定
  status                  手、预算、守卫、注意状态、下次会醒
  metrics [today|7d]      效率指标：每个有用决定背后的唤醒数、点头/完成、梯子反应率
  hook zsh                打印 zsh 钩子（梯子第 2 档）：eval "$(antevoro hook zsh)"
  memory search <词>      查事实与经验；memory show <id> 看版本链
  replay <wakeId> [--charter 路径] [--model 名] [--fresh]
                          从原线程在那次唤醒之前分叉、同一份摘要重跑心智（工具不执行），对比工具调用序列；replay list|show <wakeId>
  hands / wakes / wakes show <id> / tools / triggers`);
    process.exit(command ? 1 : 0);
}
