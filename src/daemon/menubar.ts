import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { InboxItem } from '../shared/types.ts';
import { parseRecipe, describeRecipe } from './landing/index.ts';
import { localTime } from '../shared/time.ts';
import { levelNeeded, levelRank, type Ceiling } from './record.ts';
import type { TrustMode } from '../shared/types.ts';
import { splitOption, optionLetter, isFixedOption, isSkipOption, skipOption, hasRecommendMark, stripRecommendMark, recommendMark } from '../shared/options.ts';
import type { Lang } from '../shared/lang.ts';

// 菜单栏（architecture-v3 §8.4，D71）：身体把整份 SwiftBar 菜单渲染成 state/menubar.txt，插件只管 cat。
// 单步反应后台静默执行并用系统通知回执；看全貌、R3 确认、看改动、自己写答案和总览都直接打开桌面端对应页面，不弹终端。

export interface MenubarInput { items: InboxItem[]; more: number; held: InboxItem[]; ambient: number; halted: boolean; cli: string; ceiling?: Ceiling | null; trust?: TrustMode; lang?: Lang }

const TYPE_LABEL_EN: Record<string, string> = { decide: 'Decision', question: 'Question', finding: 'Finding', candidate: 'Candidate', status: 'Status' };
const TYPE_LABEL_ZH: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };

// 菜单栏上的标志（点加光标）：模板图，颜色跟着菜单栏走。插件里旧 daemon 的那一段读的是同一个文件
const MARK = readFileSync(fileURLToPath(new URL('../../assets/menubar.png', import.meta.url))).toString('base64');

// SwiftBar 一行的格式是 "标题 | 参数"：标题里不能有竖线和换行，开头不能是横线（会被当成子菜单层级）
const clean = (s: string, max = 90): string => {
  const t = s.replace(/\s+/g, ' ').replace(/\|/g, '｜').trim().replace(/^-+/, '');
  return [...t].length > max ? `${[...t].slice(0, max - 1).join('')}…` : t;
};
const q = (s: string): string => `"${s.replace(/"/g, '\\"')}"`;

export function renderMenubar(m: MenubarInput): string {
  const lang: Lang = m.lang ?? 'en';
  const zh = lang === 'zh';
  const typeLabel = zh ? TYPE_LABEL_ZH : TYPE_LABEL_EN;
  const L: string[] = [];
  const run = (label: string, args: string[], opts: { prefix?: string; refresh?: boolean } = {}) =>
    `${opts.prefix ?? '--'}${label} | bash=${q(m.cli)} ${args.map((a, k) => `param${k + 1}=${q(a)}`).join(' ')} terminal=false${opts.refresh ? ' refresh=true' : ''}`;
  const react = (label: string, id: string, letter: string) => run(label, ['react', '--id', id, letter, '--notify'], { refresh: true });
  const open = (label: string, route: string, prefix = '--') => run(label, ['desktop', route], { prefix });
  if (m.halted) L.push(`${zh ? '停' : 'Paused'} | sfimage=pause.circle.fill sfcolor=red`);
  else if (m.ambient > 0) L.push(`${m.ambient} | templateImage=${MARK}`);
  else L.push(`| templateImage=${MARK}`);
  L.push('---');
  if (m.halted) L.push(`${zh ? '紧急停止中：不唤醒、不派手、不落地' : 'Emergency stop active: no wakes, hands, or actions'} | color=red`);
  if (m.trust === 'bypass') {
    L.push(`${zh ? '落地不问中：动作不等你点头就落地，每次都会通知你' : 'Auto-execute active: actions run without asking (notified each time)'} | color=red`);
    L.push(open(zh ? '改回自动' : 'Switch back to Automatic', 'settings/trust', ''));
  } else if (m.trust === 'open') {
    L.push(`${zh ? '权限模式：全部放开（落地仍每次问你）' : 'Permission mode: Unrestricted (still asks before executing)'} | color=gray`);
  }
  if (!m.items.length) L.push(zh ? '收件箱空，没什么等你' : 'Inbox empty — nothing waiting');
  for (const i of m.items) {
    L.push(`${(i.delivered ?? 0) < 1 ? '· ' : ''}[${typeLabel[i.type] ?? i.type}] ${clean(i.title, 70)}`);
    if (i.whyNow) L.push(`--${zh ? '为什么现在：' : 'Why now: '}${clean(i.whyNow, 110)} | color=gray`);
    if (i.badges.length) L.push(`--${clean(i.badges.join(' · '), 80)} | color=gray`);
    const recipe = i.type === 'decide' ? parseRecipe(i.landing ?? null) : null;
    if (recipe) L.push(`--${zh ? '点头后：' : 'On approval: '}${clean(describeRecipe(recipe, lang), 110)} | color=gray`);
    L.push('-----');
    const gated = !!(m.ceiling && recipe && i.capability && i.rLevel && levelRank(m.ceiling.level) < levelRank(levelNeeded(i.rLevel)));
    if (gated) {
      L.push(open(zh ? `你设的权威上限 ${m.ceiling!.level} 压着，点头也不会落地（去设置解除）` : `Capped by authority ceiling ${m.ceiling!.level} — won't execute (open Settings to lift)`, 'settings/ceiling'));
      L.push(react(zh ? '不要' : 'Decline', i.id, 'N'), react(zh ? '我来接手' : "I'll take over", i.id, 'E'), react(zh ? '以后再说' : 'Later', i.id, 'L'));
    } else if (i.type === 'decide' && i.rLevel === 'R3') {
      L.push(open(zh ? '确认执行（打开窗口看全貌）' : 'Confirm execution (open window to review)', `inbox/${i.id}/confirm`));
      L.push(react(zh ? '不要' : 'Decline', i.id, 'N'), react(zh ? '我来接手' : "I'll take over", i.id, 'E'), react(zh ? '以后再说' : 'Later', i.id, 'L'));
    } else if (i.type === 'decide') {
      L.push(react(zh ? '同意' : 'Approve', i.id, 'Y'), react(zh ? '不要' : 'Decline', i.id, 'N'), react(zh ? '我来接手' : "I'll take over", i.id, 'E'), react(zh ? '以后再说' : 'Later', i.id, 'L'));
    } else if (i.type === 'finding') {
      L.push(react(zh ? '有用' : 'Useful', i.id, 'C'), react(zh ? '有用，多来点' : 'Useful, more like this', i.id, 'D'), react(zh ? '已经知道' : 'Already knew', i.id, 'A'), react(zh ? '没用' : 'Not useful', i.id, 'B'));
    } else if (i.type === 'candidate') {
      L.push(react(zh ? '要这个方向' : 'Adopt goal', i.id, 'Y'), react(zh ? '不要' : 'Decline', i.id, 'N'));
    } else if (i.type === 'question') {
      const options = i.options ?? [];
      const picks = options.at(-1) === '我自己说' ? options.slice(0, -1) : options;
      picks.forEach((o, k) => {
        const { label } = splitOption(o);
        const rec = hasRecommendMark(label);
        const base = stripRecommendMark(label);
        const display = isSkipOption(label) ? skipOption(lang) : isFixedOption(label) ? label : `${optionLetter(k + 1)}. ${base}${rec ? recommendMark(lang) : ''}`;
        L.push(react(clean(display, 60), i.id, `=${k + 1}`));
      });
      L.push(open(zh ? '我自己说' : 'Write my own', `inbox/${i.id}/answer`));
    }
    if (i.type !== 'status') L.push('-----');
    if (recipe && (recipe.kind === 'git.merge' || recipe.kind === 'fs.apply')) L.push(open(zh ? '看改动' : 'View diff', `inbox/${i.id}/diff`));
    L.push(open(zh ? '看细节' : 'View details', `inbox/${i.id}`));
  }
  if (m.more > 0) L.push(open(zh ? `还有 ${m.more} 条没列出来：打开收件箱看` : `${m.more} more items: open Inbox`, 'inbox', ''));
  if (m.held.length) {
    L.push('---');
    L.push(zh ? `压后的 ${m.held.length} 条` : `${m.held.length} held`);
    for (const i of m.held.slice(0, 8)) L.push(open(`[${typeLabel[i.type] ?? i.type}] ${clean(i.title, 60)}${i.heldUntil ? (zh ? `（到 ${localTime(i.heldUntil).slice(5, 16)}）` : ` (until ${localTime(i.heldUntil).slice(5, 16)})`) : ''}`, `inbox/${i.id}`));
  }
  L.push('---');
  L.push(open(zh ? '打开收件箱' : 'Open Inbox', 'inbox', ''));
  L.push(open(zh ? '状态' : 'Overview', 'overview', ''));
  L.push(m.halted
    ? run(zh ? '解除停止' : 'Resume', ['resume', '--notify'], { prefix: '', refresh: true })
    : run(zh ? '紧急停止' : 'Emergency Stop', ['stop', '--notify'], { prefix: '', refresh: true }));
  return `${L.join('\n')}\n`;
}
