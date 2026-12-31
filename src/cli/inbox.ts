import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { signal as tellDaemon } from './client.ts';
import { openStore, ask, notify } from './shared.ts';
import { renderConfirm, readConfirmLetter } from './confirm.ts';
import { writeAtomic } from '../daemon/sources/spool.ts';
import { latestLanded } from '../daemon/reactions.ts';
import { parseRecipe, describeRecipe } from '../daemon/landing/index.ts';
import { parseReact } from '../shared/react-syntax.ts';
import { splitOption, optionLetter, isFixedOption, isSkipOption, skipOption, hasRecommendMark, stripRecommendMark, recommendMark } from '../shared/options.ts';
import { localTime } from '../shared/time.ts';
import { ANTEVORO_HOME } from '../shared/config.ts';
import { readLanguage, type Lang } from '../shared/locale.ts';
import type { InboxItem } from '../shared/types.ts';

// 收件箱的几条命令：看、看一条、看改动、反应、确认、撤销。条目可以用 `antevoro inbox` 打出来的序号指，也可以直接给 id（菜单栏用 id）。

const LAST_INBOX = join(ANTEVORO_HOME, 'cli', 'last-inbox.json');
const TYPE_ORDER = ['decide', 'question', 'finding', 'candidate', 'status'] as const;
export const TYPE_LABEL_EN: Record<string, string> = { decide: 'Decision', question: 'Question', finding: 'Finding', candidate: 'Candidate', status: 'Status' };
export const TYPE_LABEL_ZH: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };
export const TYPE_LABEL = TYPE_LABEL_EN;
export const cliTypeLabel = (type: string, lang: Lang = 'en'): string => (lang === 'zh' ? TYPE_LABEL_ZH[type] : TYPE_LABEL_EN[type]) ?? type;
const HINT_ZH: Record<string, string> = { decide: 'Y/N/E/L', question: 'A/B/C… 选一个，N 暂时不用，后面可写备注；=0 自己说', finding: 'A/B/C/D', candidate: 'Y/N', status: '' };
const HINT_EN: Record<string, string> = { decide: 'Y/N/E/L', question: 'A/B/C… pick one, N skip, optional remark; =0 custom', finding: 'A/B/C/D', candidate: 'Y/N', status: '' };
const hintFor = (it: InboxItem, lang: Lang): string => (it.type === 'decide' && it.rLevel === 'R3' ? 'confirm <n> / N / E / L' : (lang === 'zh' ? HINT_ZH : HINT_EN)[it.type] ?? '');
const LEGEND_ZH: Record<string, string> = {
  decide: '要你决定：Y 同意  N 不要  E 我来接手  L 以后再说',
  finding: '发现：A 已经知道  B 没用  C 有用  D 有用，多来点',
  candidate: '候选目标：Y 要这个方向  N 不要',
  question: '问题：A/B/C… 选一个方案，N 暂时不用（--id 形式后面可以接备注）；=0 后面写你自己的答案',
};
const LEGEND_EN: Record<string, string> = {
  decide: 'Decision: Y approve  N decline  E take over  L later',
  finding: 'Finding: A already knew  B not useful  C useful  D useful, more like this',
  candidate: 'Candidate goal: Y adopt  N decline',
  question: 'Question: A/B/C… pick a plan, N skip; =0 write your own answer',
};
const REACTION = /^(=\d+|[YNELABCD])$/i;

function curLang(): Lang { return readLanguage(ANTEVORO_HOME); }
function lastInbox(): string[] { try { return JSON.parse(readFileSync(LAST_INBOX, 'utf8')) as string[]; } catch { return []; } }

// 序号（来自上一次 antevoro inbox）或条目 id
export function resolveItemId(ref: string | undefined): string | null {
  if (!ref) return null;
  if (ref.startsWith('item-')) return ref;
  return /^\d+$/.test(ref) ? lastInbox()[Number(ref) - 1] ?? null : null;
}

function load(ref: string | undefined): { item: InboxItem; n: number } {
  const zh = curLang() === 'zh';
  const id = resolveItemId(ref);
  if (!id) { console.log(zh ? `没有第 ${ref ?? '?'} 条：先运行 antevoro inbox` : `No item #${ref ?? '?'}: run antevoro inbox first`); process.exit(1); }
  const store = openStore();
  const item = store.getItem(id);
  store.close();
  if (!item) { console.log(zh ? '这条已经不存在' : 'This item no longer exists'); process.exit(1); }
  return { item, n: lastInbox().indexOf(id) + 1 };
}

export function showInbox(): void {
  const lang = curLang();
  const zh = lang === 'zh';
  const legend = zh ? LEGEND_ZH : LEGEND_EN;
  const store = openStore();
  const items = store.listItems({ status: ['published', 'held'] })
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt));
  store.close();
  mkdirSync(join(ANTEVORO_HOME, 'cli'), { recursive: true });
  writeAtomic(LAST_INBOX, JSON.stringify(items.map((i) => i.id)));
  void tellDaemon(ANTEVORO_HOME, { source: 'user', type: 'inbox.read', summary: `User checked inbox (${items.length} items)`, salience: 0 });
  if (!items.length) { console.log(zh ? '收件箱是空的' : 'Inbox is empty'); return; }
  items.forEach((it, i) => printLine(i + 1, it, lang));
  console.log('');
  for (const t of TYPE_ORDER) if (legend[t] && items.some((i) => i.type === t)) console.log(legend[t]);
  console.log(zh
    ? '反应：antevoro react "1Y 2A 3=2 一行时机反馈"    细节：antevoro inbox show <n>    改动：antevoro diff <n>'
    : 'React: antevoro react "1Y 2A 3=2 timing note"    Details: antevoro inbox show <n>    Diff: antevoro diff <n>');
}

// 只列其中几条（tell 的回音用）：序号和 antevoro inbox 的一致，所以接着就能 react "nY"；只把这几条记为看到了
export function showSome(ids: string[]): void {
  const lang = curLang();
  const zh = lang === 'zh';
  const legend = zh ? LEGEND_ZH : LEGEND_EN;
  const store = openStore();
  const items = store.listItems({ status: ['published', 'held'] })
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt));
  store.close();
  mkdirSync(join(ANTEVORO_HOME, 'cli'), { recursive: true });
  writeAtomic(LAST_INBOX, JSON.stringify(items.map((i) => i.id)));
  const shown = items.map((it, k) => ({ it, n: k + 1 })).filter((x) => ids.includes(x.it.id));
  if (!shown.length) return;
  for (const x of shown) printLine(x.n, x.it, lang);
  for (const t of TYPE_ORDER) if (legend[t] && shown.some((x) => x.it.type === t)) console.log(legend[t]);
  const sample = `${shown[0]!.n}${shown[0]!.it.type === 'finding' ? 'C' : shown[0]!.it.type === 'question' ? '=1' : 'Y'}`;
  console.log(zh
    ? `反应：antevoro react "${sample}"    细节：antevoro inbox show ${shown[0]!.n}`
    : `React: antevoro react "${sample}"    Details: antevoro inbox show ${shown[0]!.n}`);
  void tellDaemon(ANTEVORO_HOME, { source: 'user', type: 'inbox.read', key: `ids:${shown.map((x) => x.it.id).join(',')}`, summary: `User viewed ${shown.length} items from tell output`, salience: 0 });
}

function printLine(n: number, it: InboxItem, lang: Lang): void {
  const zh = lang === 'zh';
  const held = it.status === 'held'
    ? (zh ? `（以后${it.heldUntil ? `，到 ${localTime(it.heldUntil).slice(5, 16)}` : ''}）` : ` (held${it.heldUntil ? `, until ${localTime(it.heldUntil).slice(5, 16)}` : ''})`)
    : '';
  const badges = it.badges.length ? ` [${it.badges.join('] [')}]` : '';
  const hint = hintFor(it, lang);
  console.log(`${n > 0 ? `${String(n).padStart(2)}. ` : ''}[${cliTypeLabel(it.type, lang)}${hint ? ` ${hint}` : ''}]${held}${badges} ${it.title}`);
  if (it.whyNow) console.log(`    ${zh ? '为什么现在：' : 'Why now: '}${it.whyNow}`);
  if (it.type === 'question' && it.options?.length) {
    it.options.forEach((o, k) => {
      const { label, detail } = splitOption(o);
      const tag = !isFixedOption(label) ? optionLetter(k + 1) : label === '我自己说' ? '=0' : 'N';
      const rec = hasRecommendMark(label);
      const display = isSkipOption(label) ? skipOption(lang) : `${stripRecommendMark(label)}${rec ? recommendMark(lang) : ''}`;
      console.log(`    ${tag}) ${display}`);
      if (detail) for (const line of detail.split('\n')) console.log(`        ${line}`);
    });
  }
}

export function showItem(ref: string | undefined): void {
  const lang = curLang();
  const zh = lang === 'zh';
  const legend = zh ? LEGEND_ZH : LEGEND_EN;
  const { item, n } = load(ref);
  printLine(n, item, lang);
  if (item.detail) console.log(`\n${item.detail}`);
  const recipe = item.type === 'decide' ? parseRecipe(item.landing ?? null) : null;
  if (recipe?.kind === 'git.merge') {
    const stat = spawnSync('git', ['-C', recipe.repo, 'diff', '--stat', `${recipe.into}...${recipe.branch}`], { encoding: 'utf8' });
    if (stat.status === 0 && stat.stdout.trim()) {
      console.log(zh
        ? `\n改动概览（${recipe.branch} 相对 ${recipe.into}）：\n${stat.stdout.trimEnd()}\n全部改动：antevoro diff ${n > 0 ? n : item.id}`
        : `\nDiff summary (${recipe.branch} vs ${recipe.into}):\n${stat.stdout.trimEnd()}\nFull diff: antevoro diff ${n > 0 ? n : item.id}`);
    }
  }
  if (legend[item.type] && (item.status === 'published' || item.status === 'held')) {
    console.log(`\n${legend[item.type]}\n${zh ? '反应' : 'React'}: antevoro react --id ${item.id} <letter>`);
  }
}

// 一条"要你决定"的全部改动：手的分支相对目标分支；普通目录的手是副本相对原目录
export function diff(ref: string | undefined): void {
  const lang = curLang();
  const zh = lang === 'zh';
  const { item } = load(ref);
  const recipe = parseRecipe(item.landing ?? null);
  console.log(`${item.title}\n`);
  if (recipe?.kind === 'git.merge') {
    console.log(`${recipe.branch} → ${recipe.into} (${recipe.repo})\n`);
    spawnSync('git', ['-C', recipe.repo, 'diff', '--stat', `${recipe.into}...${recipe.branch}`], { stdio: 'inherit' });
    spawnSync('git', ['-C', recipe.repo, 'diff', `${recipe.into}...${recipe.branch}`], { stdio: 'inherit' });
  } else if (recipe?.kind === 'fs.apply') {
    console.log(zh ? `副本 ${recipe.from} → 原目录 ${recipe.to}\n` : `Copy ${recipe.from} → Target ${recipe.to}\n`);
    spawnSync('git', ['diff', '--no-index', '--stat', '--', recipe.to, recipe.from], { stdio: 'inherit' });
    spawnSync('git', ['diff', '--no-index', '--', recipe.to, recipe.from], { stdio: 'inherit' });
  } else {
    console.log(recipe
      ? (zh ? `这条不是文件改动。点头后：${describeRecipe(recipe, 'zh')}` : `This item is not a file change. On approval: ${describeRecipe(recipe, 'en')}`)
      : (zh ? '这条没有可看的改动' : 'No diff available for this item'));
  }
}

type Outcome = { reaction: string; title: string; ok: boolean; detail: string };

export async function react(input: string): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  const { picks, note } = parseReact(input);
  if (!picks.length && !note) {
    console.log(zh
      ? '用法：antevoro react "1Y 2N 3A 4=2 5=0 我自己的答案"，序号来自 antevoro inbox'
      : 'Usage: antevoro react "1Y 2N 3A 4=2 5=0 my custom answer" (numbers from antevoro inbox)');
    process.exit(1);
  }
  const mapped: Array<{ itemId: string; reaction: string; text?: string }> = [];
  for (const p of picks) {
    const itemId = resolveItemId(String(p.n));
    if (!itemId) { console.log(zh ? `没有第 ${p.n} 条：先运行 antevoro inbox` : `No item #${p.n}: run antevoro inbox first`); process.exit(1); }
    mapped.push({ itemId, reaction: p.reaction, ...(p.text !== undefined ? { text: p.text } : {}) });
  }
  const stray = note.split(/\s+/).filter((t) => /^\d+(=\d+|[YNELABCD])$/i.test(t));
  if (stray.length) console.log(zh ? `提醒：反馈文本里的 ${stray.join(' ')} 没有当作反应（字母要放在最前面，反馈放最后）` : `Note: ${stray.join(' ')} in feedback text was not parsed as reactions (put reactions first)`);
  const outcomes = await waiting(() => ask<Outcome[]>({ kind: 'react', picks: mapped, note }, LAND_TIMEOUT_MS, false), lang);
  if (!outcomes) { console.log(zh ? 'daemon 没有回执。它在运行吗？请求留在 spool 里，daemon 起来后会处理' : 'No reply from daemon (is it running?). Request queued in spool/.'); return; }
  for (const o of outcomes) console.log(`${o.ok ? '✓' : '✗'} ${o.reaction} ${o.title.slice(0, 50)}: ${o.detail}`);
  if (note) console.log(zh ? `已记下反馈：${note}` : `Feedback noted: ${note}`);
}

// antevoro react --id <条目 id> <字母> [=0 的答案…] [--notify]：菜单栏点一下走的就是这条。
// 只在 daemon 活着时执行（不排队：几天后才落地的点头没人记得）；--notify 把结果用一条通知回给用户
export async function reactById(args: string[]): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  const notifyFlag = args.includes('--notify');
  const [id, letter, ...text] = args.filter((a) => a !== '--notify');
  if (!id || !letter || !REACTION.test(letter)) {
    console.log(zh
      ? '用法：antevoro react --id <条目 id> <Y|N|E|L|A|B|C|D|=编号> [=0 的答案] [--notify]'
      : 'Usage: antevoro react --id <item-id> <Y|N|E|L|A|B|C|D|=N> [=0 text] [--notify]');
    process.exit(1);
  }
  const reaction = letter.toUpperCase();
  const outcomes = await waiting(() => ask<Outcome[]>({ kind: 'react', picks: [{ itemId: id, reaction, ...(text.length ? { text: text.join(' ') } : {}) }], note: '' }, LAND_TIMEOUT_MS, true), lang);
  const o = outcomes?.[0] ?? { ok: false, reaction, title: '', detail: zh ? 'antevoro 没在跑，这次点头没有执行（antevoro doctor 看原因）' : 'antevoro is not running; reaction was not executed (check antevoro doctor)' };
  console.log(`${o.ok ? '✓' : '✗'} ${o.reaction} ${o.title.slice(0, 50)}: ${o.detail}`);
  if (notifyFlag) notify(`${o.ok ? '✓' : (zh ? '✗ 没成' : '✗ Failed')} ${o.title.slice(0, 60)}`, o.detail);
  if (!o.ok) process.exitCode = 1;
}

// 问题类条目的"我自己说"：读一行当答案
export async function answer(ref: string | undefined): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  const { item } = load(ref);
  if (item.type !== 'question') { console.log(zh ? '这条不是问题' : 'This item is not a question'); process.exit(1); }
  printLine(0, item, lang);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const text = await new Promise<string>((resolve) => rl.question(zh ? '\n你的答案（直接回车放弃）：' : '\nYour answer (press Enter to cancel): ', (a) => { rl.close(); resolve(a.trim()); }));
  if (!text) { console.log(zh ? '放弃，问题留在收件箱' : 'Canceled; question remains in Inbox'); return; }
  await reactById([item.id, '=0', text]);
}

// R3：先看全貌，再单独 Y 一次
export async function confirm(ref: string, now = false): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  const { item: it, n } = load(ref);
  if (it.type !== 'decide' || it.rLevel !== 'R3') {
    console.log(zh ? `这条不是 R3 的决定，用 antevoro react ${n > 0 ? `"${n}Y"` : `--id ${it.id} Y`}` : `Not an R3 decision; use antevoro react ${n > 0 ? `"${n}Y"` : `--id ${it.id} Y`}`);
    process.exit(1);
  }
  if (it.status !== 'published' && it.status !== 'held') { console.log(zh ? `这条已经处理过（${it.reaction ?? it.status}）` : `Already handled (${it.reaction ?? it.status})`); process.exit(1); }
  console.log(renderConfirm(it, lang));
  if (it.adversary?.verdict !== 'approve') { console.log(zh ? '对手没有通过，这条不能执行' : 'Adversary did not approve; cannot execute'); process.exit(1); }
  if (!(await readConfirmLetter(undefined, lang))) { console.log(zh ? '放弃，条目留在收件箱' : 'Canceled; item remains in Inbox'); return; }
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'confirm', itemId: it.id, now }, LAND_TIMEOUT_MS, true);
  if (!r) { console.log(zh ? 'daemon 没有回执。它在运行吗？' : 'No reply from daemon. Is it running?'); process.exitCode = 1; return; }
  console.log(`${r.ok ? '✓' : '✗'} ${r.detail}`);
  if (!r.ok) process.exitCode = 1;
}

export async function undo(arg: string | undefined, note: string): Promise<void> {
  const lang = curLang();
  const zh = lang === 'zh';
  const store = openStore();
  const target = resolveItemId(arg) ?? (arg ? null : latestLanded(store)?.id ?? null);
  const item = target ? store.getItem(target) : null;
  store.close();
  if (!item) { console.log(arg ? (zh ? '没有这条' : 'Item not found') : (zh ? '没有可撤销的落地' : 'No undoable action found')); process.exit(1); }
  if (!item.undo) {
    console.log(zh
      ? `最近一次落地「${item.title}」（${item.rLevel ?? ''}）没有撤销。要撤更早的一次：antevoro inbox 看序号后 antevoro undo <n>`
      : `Latest action "${item.title}" (${item.rLevel ?? ''}) cannot be undone. Run antevoro inbox to pick an earlier item.`);
    process.exit(1);
  }
  console.log(zh ? `撤销「${item.title}」（${item.reactedAt ? localTime(item.reactedAt) : ''} 落地）` : `Undoing "${item.title}" (landed ${item.reactedAt ? localTime(item.reactedAt) : ''})`);
  const r = await ask<{ ok: boolean; detail: string }>({ kind: 'undo', itemId: item.id, note }, 60_000, true);
  if (!r) { console.log(zh ? 'daemon 60 秒内没有回执。它在运行吗？' : 'No reply from daemon within 60s. Is it running?'); process.exitCode = 1; return; }
  console.log(`${r.ok ? '✓' : '✗'} ${r.detail}`);
  if (!r.ok) process.exitCode = 1;
}

// 落地可能要先跟上基线、重跑验证（D72），最长等到验证的超时
const LAND_TIMEOUT_MS = 15 * 60_000;

async function waiting<T>(run: () => Promise<T>, lang: Lang): Promise<T> {
  const t = setTimeout(() => {
    if (process.stdout.isTTY) {
      console.log(lang === 'zh'
        ? '还在处理：目标分支在准备之后前进过的话，要先把改动跟上去并重跑验证…'
        : 'Still working: if the target branch moved ahead, rebasing and re-verifying...');
    }
  }, 5000);
  try { return await run(); } finally { clearTimeout(t); }
}
