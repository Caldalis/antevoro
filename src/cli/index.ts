#!/usr/bin/env node
import { startDaemon } from '../daemon/index.ts';
import { ensureInitialized } from '../daemon/init.ts';
import { writeSpool, writeSpoolRequest, writeAtomic, repliesDir } from '../daemon/sources/spool.ts';
import { Store } from '../store/repo.ts';
import { parseReact } from '../shared/react-syntax.ts';
import type { InboxItem } from '../shared/types.ts';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const ANTEVORO_HOME = join(homedir(), '.antevoro');
const DB_PATH = join(ANTEVORO_HOME, 'store.sqlite');
const SPOOL = join(ANTEVORO_HOME, 'spool');
// CLI 自己的视图状态：上一次 inbox 打印的序号 → 条目 id。daemon 不读它
const LAST_INBOX = join(ANTEVORO_HOME, 'cli', 'last-inbox.json');

const TYPE_ORDER = ['decide', 'question', 'finding', 'candidate', 'status'] as const;
const TYPE_LABEL: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };
const HINT: Record<string, string> = { decide: 'Y/N/E/L', question: '=编号，或 =0 自己说', finding: 'A/B/C/D', candidate: 'Y/N', status: '' };

function detectWorkspaceRoot(): string {
  try {
    return execSync('git rev-parse --show-toplevel', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return process.cwd();
  }
}

function openStore(): Store {
  if (!existsSync(DB_PATH)) {
    console.log('还没有数据：先运行 antevoro daemon start');
    process.exit(1);
  }
  return new Store(DB_PATH, { readonly: true });
}

function lastInbox(): string[] {
  try {
    return JSON.parse(readFileSync(LAST_INBOX, 'utf8')) as string[];
  } catch {
    return [];
  }
}

function itemAt(n: number): string | null {
  return lastInbox()[n - 1] ?? null;
}

function showInbox(): void {
  const store = openStore();
  const items = store.listItems({ status: ['pending', 'published', 'held'] })
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt));
  store.close();
  mkdirSync(join(ANTEVORO_HOME, 'cli'), { recursive: true });
  writeAtomic(LAST_INBOX, JSON.stringify(items.map((i) => i.id)));
  if (!items.length) {
    console.log('收件箱是空的');
    return;
  }
  items.forEach((it, i) => printLine(i + 1, it));
  console.log('\n反应：antevoro react "1Y 2A 3=2 一行时机反馈"    细节：antevoro inbox show <n>');
}

function printLine(n: number, it: InboxItem): void {
  const held = it.status === 'held' ? '（以后）' : '';
  console.log(`${String(n).padStart(2)}. [${TYPE_LABEL[it.type]}${HINT[it.type] ? ` ${HINT[it.type]}` : ''}]${held} ${it.title}`);
  if (it.whyNow) console.log(`    为什么现在：${it.whyNow}`);
  if (it.type === 'question' && it.options?.length) it.options.forEach((o, k) => console.log(`    ${k + 1}) ${o}`));
}

function showItem(n: number): void {
  const id = itemAt(n);
  if (!id) {
    console.log(`没有第 ${n} 条：先运行 antevoro inbox`);
    process.exit(1);
  }
  const store = openStore();
  const it = store.getItem(id);
  store.close();
  if (!it) {
    console.log('这条已经不存在');
    process.exit(1);
  }
  printLine(n, it);
  if (it.detail) console.log(`\n${it.detail}`);
}

async function react(input: string): Promise<void> {
  const { picks, note } = parseReact(input);
  if (!picks.length && !note) {
    console.log('用法：antevoro react "1Y 2N 3A 4=2 5=0 我自己的答案"，序号来自 antevoro inbox');
    process.exit(1);
  }
  const mapped = [];
  for (const p of picks) {
    const itemId = itemAt(p.n);
    if (!itemId) {
      console.log(`没有第 ${p.n} 条：先运行 antevoro inbox`);
      process.exit(1);
    }
    mapped.push({ itemId, reaction: p.reaction, ...(p.text !== undefined ? { text: p.text } : {}) });
  }
  const id = writeSpoolRequest(SPOOL, { picks: mapped, note });
  const reply = join(repliesDir(SPOOL), `${id}.json`);
  // daemon 每 2 秒收一次 spool；落地涉及 git，留足余量
  for (let waited = 0; waited < 60_000; waited += 500) {
    if (existsSync(reply)) {
      const outcomes = JSON.parse(readFileSync(reply, 'utf8')) as Array<{ reaction: string; title: string; ok: boolean; detail: string }>;
      rmSync(reply, { force: true });
      for (const o of outcomes) console.log(`${o.ok ? '✓' : '✗'} ${o.reaction} ${o.title.slice(0, 50)}：${o.detail}`);
      if (note) console.log(`已记下反馈：${note}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log('daemon 60 秒内没有回执。它在运行吗？请求留在 spool 里，daemon 起来后会处理');
}

const command = process.argv[2];

switch (command) {
  case 'daemon': {
    if (process.argv[3] !== 'start') {
      console.log('用法：antevoro daemon start');
      process.exit(1);
    }
    ensureInitialized();
    const workspaceRoot = detectWorkspaceRoot();
    console.log(`antevoro daemon starting in ${workspaceRoot}...`);
    await startDaemon(DB_PATH, workspaceRoot);
    break;
  }

  case 'tell': {
    // 显著度 3：用户亲口说的话能越过每小时唤醒上限（architecture-v3 §4.1、§4.4）
    const text = process.argv.slice(3).join(' ').trim();
    if (!text) {
      console.log('用法：antevoro tell <一句话>');
      process.exit(1);
    }
    writeSpool(SPOOL, { source: 'user', type: 'user.told', summary: text, salience: 3 });
    console.log('已交给 daemon，下一拍处理');
    break;
  }

  case 'inbox':
    if (process.argv[3] === 'show') showItem(Number(process.argv[4]));
    else showInbox();
    break;

  case 'react':
    await react(process.argv.slice(3).join(' '));
    break;

  default:
    console.log('antevoro CLI\n\nCommands:');
    console.log('  daemon start          Start the daemon');
    console.log('  tell <text>           Tell the daemon something');
    console.log('  inbox                 List inbox items');
    console.log('  inbox show <n>        Show one item in full');
    console.log('  react "<1Y 2A ...>"   React to items listed by inbox');
    process.exit(1);
}
