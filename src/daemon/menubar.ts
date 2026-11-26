import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { InboxItem } from '../shared/types.ts';
import { parseRecipe, describeRecipe } from './landing/index.ts';
import { localTime } from '../shared/time.ts';
import { levelNeeded, levelRank, type Ceiling } from './record.ts';
import type { TrustMode } from '../shared/types.ts';
import { splitOption, optionLetter, FIXED_OPTIONS } from '../shared/options.ts';

// 菜单栏（architecture-v3 §8.4，D71）：身体把整份 SwiftBar 菜单渲染成 state/menubar.txt，插件只管 cat。
// 单步反应后台静默执行并用系统通知回执；看全貌、R3 确认、看改动、自己写答案和总览都直接打开桌面端对应页面，不弹终端。

export interface MenubarInput { items: InboxItem[]; more: number; held: InboxItem[]; ambient: number; halted: boolean; cli: string; ceiling?: Ceiling | null; trust?: TrustMode }

const TYPE_LABEL: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };

// 菜单栏上的标志（点加光标）：模板图，颜色跟着菜单栏走。插件里旧 daemon 的那一段读的是同一个文件
const MARK = readFileSync(fileURLToPath(new URL('../../assets/menubar.png', import.meta.url))).toString('base64');

// SwiftBar 一行的格式是 "标题 | 参数"：标题里不能有竖线和换行，开头不能是横线（会被当成子菜单层级）
const clean = (s: string, max = 90): string => {
  const t = s.replace(/\s+/g, ' ').replace(/\|/g, '｜').trim().replace(/^-+/, '');
  return [...t].length > max ? `${[...t].slice(0, max - 1).join('')}…` : t;
};
const q = (s: string): string => `"${s.replace(/"/g, '\\"')}"`;

export function renderMenubar(m: MenubarInput): string {
  const L: string[] = [];
  const run = (label: string, args: string[], opts: { prefix?: string; refresh?: boolean } = {}) =>
    `${opts.prefix ?? '--'}${label} | bash=${q(m.cli)} ${args.map((a, k) => `param${k + 1}=${q(a)}`).join(' ')} terminal=false${opts.refresh ? ' refresh=true' : ''}`;
  const react = (label: string, id: string, letter: string) => run(label, ['react', '--id', id, letter, '--notify'], { refresh: true });
  const open = (label: string, route: string, prefix = '--') => run(label, ['desktop', route], { prefix });
  if (m.halted) L.push('停 | sfimage=pause.circle.fill sfcolor=red');
  else if (m.ambient > 0) L.push(`${m.ambient} | templateImage=${MARK}`);
  else L.push(`| templateImage=${MARK}`);
  L.push('---');
  if (m.halted) L.push('紧急停止中：不唤醒、不派手、不落地 | color=red');
  if (m.trust === 'bypass') { L.push('落地不问中：动作不等你点头就落地，每次都会通知你 | color=red'); L.push(open('改回自动', 'settings/trust', '')); }
  else if (m.trust === 'open') L.push('权限模式：全部放开（落地仍每次问你） | color=gray');
  if (!m.items.length) L.push('收件箱空，没什么等你');
  for (const i of m.items) {
    L.push(`${(i.delivered ?? 0) < 1 ? '· ' : ''}[${TYPE_LABEL[i.type]}] ${clean(i.title, 70)}`);
    if (i.whyNow) L.push(`--为什么现在：${clean(i.whyNow, 110)} | color=gray`);
    if (i.badges.length) L.push(`--${clean(i.badges.join(' · '), 80)} | color=gray`);
    const recipe = i.type === 'decide' ? parseRecipe(i.landing ?? null) : null;
    if (recipe) L.push(`--点头后：${clean(describeRecipe(recipe), 110)} | color=gray`);
    L.push('-----');
    // 阶段门压着的动作点了头也不落地：不给一个必然失败的按钮，点一下去设置里解除
    const gated = !!(m.ceiling && recipe && i.capability && i.rLevel && levelRank(m.ceiling.level) < levelRank(levelNeeded(i.rLevel)));
    if (gated) {
      L.push(open(`你设的权威上限 ${m.ceiling!.level} 压着，点头也不会落地（去设置解除）`, 'settings/ceiling'));
      L.push(react('不要', i.id, 'N'), react('我来接手', i.id, 'E'), react('以后再说', i.id, 'L'));
    } else if (i.type === 'decide' && i.rLevel === 'R3') {
      L.push(open('确认执行（打开窗口看全貌）', `inbox/${i.id}/confirm`));
      L.push(react('不要', i.id, 'N'), react('我来接手', i.id, 'E'), react('以后再说', i.id, 'L'));
    } else if (i.type === 'decide') {
      L.push(react('同意', i.id, 'Y'), react('不要', i.id, 'N'), react('我来接手', i.id, 'E'), react('以后再说', i.id, 'L'));
    } else if (i.type === 'finding') {
      L.push(react('有用', i.id, 'C'), react('有用，多来点', i.id, 'D'), react('已经知道', i.id, 'A'), react('没用', i.id, 'B'));
    } else if (i.type === 'candidate') {
      L.push(react('要这个方向', i.id, 'Y'), react('不要', i.id, 'N'));
    } else if (i.type === 'question') {
      const options = i.options ?? [];
      const picks = options.at(-1) === '我自己说' ? options.slice(0, -1) : options;
      picks.forEach((o, k) => {
        const { label } = splitOption(o);
        L.push(react(clean(FIXED_OPTIONS.includes(label) ? label : `${optionLetter(k + 1)}. ${label}`, 60), i.id, `=${k + 1}`));
      });
      L.push(open('我自己说', `inbox/${i.id}/answer`));
    }
    if (i.type !== 'status') L.push('-----');
    if (recipe && (recipe.kind === 'git.merge' || recipe.kind === 'fs.apply')) L.push(open('看改动', `inbox/${i.id}/diff`));
    L.push(open('看细节', `inbox/${i.id}`));
  }
  if (m.more > 0) L.push(open(`还有 ${m.more} 条没列出来：打开收件箱看`, 'inbox', ''));
  if (m.held.length) {
    L.push('---');
    L.push(`压后的 ${m.held.length} 条`);
    for (const i of m.held.slice(0, 8)) L.push(open(`[${TYPE_LABEL[i.type]}] ${clean(i.title, 60)}${i.heldUntil ? `（到 ${localTime(i.heldUntil).slice(5, 16)}）` : ''}`, `inbox/${i.id}`));
  }
  L.push('---');
  L.push(open('打开收件箱', 'inbox', ''));
  L.push(open('状态', 'overview', ''));
  L.push(m.halted ? run('解除停止', ['resume', '--notify'], { prefix: '', refresh: true }) : run('紧急停止', ['stop', '--notify'], { prefix: '', refresh: true }));
  return `${L.join('\n')}\n`;
}
