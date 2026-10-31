import { basename } from 'node:path';
import type { Capability, L4Scope } from '../shared/types.ts';
import type { Recipe } from './landing/types.ts';
import type { Store } from '../store/repo.ts';

// L4 的范围（product-design §5.2，architecture §7.4）：升到 L4 的提议必须带机器能核对的范围，自动落地只在范围内。
// 范围是 glob：paths 对仓库或目录的相对路径，branches 对分支名，commands 对命令，repos 对仓库名或路径。
// 范围之外的 R1 动作不是被拒，是照常端给用户点头：L4 把用户从环里拿掉的只有范围内那一小块。

const MAX_PATTERNS = 20;
const MAX_PATTERN_LEN = 200;

export const EMPTY_SCOPE: L4Scope = { repos: [], paths: [], branches: [], commands: [], note: '' };

// 哪类能力的 L4 要哪种范围：files_code 的 R1 是 git.merge 与 fs.apply（看文件路径）；git 的 R1 是删分支（看分支名）；terminal 没有 R1 但范围先收着
const REQUIRED: Partial<Record<Capability, keyof Omit<L4Scope, 'note'>>> = { files_code: 'paths', git: 'branches', terminal: 'commands' };

export function parseScope(raw: unknown): { ok: true; scope: L4Scope } | { ok: false; why: string } {
  if (raw === null || raw === undefined) return { ok: true, scope: { ...EMPTY_SCOPE } };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, why: 'scope 要是对象：{ paths, branches, commands, repos, note }' };
  const r = raw as Record<string, unknown>;
  const list = (k: string): string[] | string => {
    const v = r[k];
    if (v === undefined || v === null) return [];
    const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : null;
    if (!arr) return `scope.${k} 要是字符串数组`;
    const out = arr.map((x) => String(x).trim()).filter(Boolean);
    if (out.length > MAX_PATTERNS) return `scope.${k} 最多 ${MAX_PATTERNS} 条`;
    for (const p of out) {
      if (p.length > MAX_PATTERN_LEN) return `scope.${k} 里有一条超过 ${MAX_PATTERN_LEN} 字`;
      if (k === 'paths' && (p.startsWith('/') || p.split('/').includes('..'))) return `scope.paths 要是相对路径的 glob，不能以 / 开头或含 ..：${p}`;
    }
    return out;
  };
  const out: Record<string, string[]> = {};
  for (const k of ['repos', 'paths', 'branches', 'commands'] as const) {
    const v = list(k);
    if (typeof v === 'string') return { ok: false, why: v };
    out[k] = v;
  }
  const note = typeof r.note === 'string' ? r.note.trim().slice(0, 300) : '';
  return { ok: true, scope: { repos: out.repos!, paths: out.paths!, branches: out.branches!, commands: out.commands!, note } };
}

// 升到 L4 时这类能力必须带哪种范围
export function scopeRequirement(capability: Capability, scope: L4Scope): string | null {
  const need = REQUIRED[capability];
  if (!need) return `${capability} 没有 R1 动作，L4（不问就做）对它没有意义；要的是 L3`;
  if (!scope[need].length) return `${capability} 升到 L4 必须给 scope.${need}（glob，如 ${need === 'paths' ? '"src/**", "docs/*.md"' : need === 'branches' ? '"work/*"' : '"pnpm test*"'}）：自动落地只在范围内`;
  return null;
}

export function describeScope(s: L4Scope | undefined): string {
  if (!s) return '没有范围';
  const bits: string[] = [];
  if (s.repos.length) bits.push(`仓库 ${s.repos.join('、')}`);
  if (s.paths.length) bits.push(`路径 ${s.paths.join('、')}`);
  if (s.branches.length) bits.push(`分支 ${s.branches.join('、')}`);
  if (s.commands.length) bits.push(`命令 ${s.commands.join('、')}`);
  if (s.note) bits.push(s.note);
  return bits.join('；') || '空范围（什么都不自动落地）';
}

// 一条配方在不在范围内。没有范围或没有改动信息都算不在：宁可多问一次
export function withinScope(scope: L4Scope | undefined, recipe: Recipe, files: string[] | null): { ok: true } | { ok: false; why: string } {
  if (!scope) return { ok: false, why: '这类能力的 L4 没有给范围' };
  const repoOf = recipe.kind === 'git.merge' || recipe.kind === 'git.branch.delete' || recipe.kind === 'git.push' ? recipe.repo : recipe.kind === 'fs.apply' ? recipe.to : null;
  if (scope.repos.length && repoOf && !scope.repos.some((p) => matchesGlob(repoOf, p) || matchesGlob(basename(repoOf), p))) return { ok: false, why: `${basename(repoOf)} 不在范围的仓库里（${scope.repos.join('、')}）` };
  if (recipe.kind === 'git.merge' || recipe.kind === 'fs.apply') {
    if (!files) return { ok: false, why: '没有改动信息，核对不了路径' };
    if (!files.length) return { ok: false, why: '没有改动' };
    const outside = files.filter((f) => !scope.paths.some((p) => matchesGlob(f, p)));
    if (outside.length) return { ok: false, why: `${outside.length} 个文件不在范围内（${outside.slice(0, 4).join('、')}${outside.length > 4 ? ' …' : ''}）；范围：${scope.paths.join('、') || '空'}` };
    return { ok: true };
  }
  if (recipe.kind === 'git.branch.delete') {
    if (!scope.branches.some((p) => matchesGlob(recipe.branch, p))) return { ok: false, why: `分支 ${recipe.branch} 不在范围内（${scope.branches.join('、') || '空'}）` };
    return { ok: true };
  }
  return { ok: false, why: `${recipe.kind} 不是 R1 动作，不自动落地` };
}

// 够用的 glob：** 跨目录，* 不跨目录，? 一个字符。没有 {a,b} 和字符类
export function globToRegExp(glob: string): RegExp {
  let re = '^';
  const g = glob.replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        const prevSlash = i === 0 || g[i - 1] === '/';
        if (prevSlash && g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; continue; }
        re += '.*'; i += 1; continue;
      }
      re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$');
}

export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path.replace(/^\.\//, ''));
}

// 一只手的改动涉及的相对路径：git.merge 与 fs.apply 的核对对象
export function changedFiles(c: { modified: string[]; created: string[]; deleted: string[] } | null | undefined): string[] | null {
  if (!c) return null;
  return [...c.modified, ...c.created, ...c.deleted];
}

// 这个目标在这类能力上的 L4 范围：自己的；小目标没有就用它服务的总目标里第一个有范围的（范围是总目标上授的）
export function scopeFor(store: Store, goalId: string | null, capability: Capability): L4Scope | undefined {
  const g = store.getGoal(goalId ?? 'goal-help');
  if (!g) return undefined;
  if (g.scopes?.[capability]) return g.scopes[capability];
  if (g.kind === 'small') for (const id of g.serves) { const t = store.getGoal(id); if (t?.scopes?.[capability]) return t.scopes[capability]; }
  return undefined;
}
