import type { Capability, HandGrant, RLevel } from '../../shared/types.ts';
import type { Lang } from '../../shared/lang.ts';
import { describeGrants } from '../grants.ts';

// 落地配方（architecture-v3 §7.3）：会进入真实世界的副作用只能是这几种 daemon 能确定性执行、能分档、能撤销的原语。
// 手造不出第八种；心智只能把档位往上调，不能往下调。

export interface GitMergeRecipe { kind: 'git.merge'; repo: string; worktree: string; branch: string; into: string }
export interface BranchDeleteRecipe { kind: 'git.branch.delete'; repo: string; branch: string; sha: string }
export interface GitPushRecipe { kind: 'git.push'; repo: string; remote: string; branch: string; localSha: string; remoteSha: string | null; shared: boolean }
export interface ShellRecipe { kind: 'shell'; cwd: string; cmd: string; undoCmd: string | null; network: boolean; expect: string | null }
export interface HttpRecipe { kind: 'http'; method: string; url: string; body: string | null; expectStatus: number | null }
// 副本 → 原目录（普通目录的手）。base：建副本时原目录里这些文件的哈希，落地前核对用户没动过
export interface FsApplyRecipe { kind: 'fs.apply'; from: string; to: string; modified: string[]; created: string[]; deleted: string[]; base: Record<string, string>; snapshotDir: string }
export interface LarkSendRecipe { kind: 'lark.send'; to: string; toName: string; toKind: 'chat' | 'user'; text: string }
// agent（阶段 V 的 GUI 落地，2026-10-31 做实）：在一个应用里经辅助功能树做一件事。R3、无撤销、desktop_gui；应用要在 [landing] allowed_apps 里
export interface AgentRecipe { kind: 'agent'; app: string; appName: string; task: string; expect: string; expectRole: string | null; maxSteps: number; timeoutSec: number }
// 插件动作（感知插件的写侧）：插件只执行，不发起。effect 与 reversible 由 daemon 从插件声明里盖章，不信心智改写。
// effect=send 且不可撤（如发到外部邮箱）是 R3，且绕不过「有人点头」：落地不问和 L4 都不自动做
export interface PluginActionRecipe { kind: 'plugin.action'; plugin: string; op: string; about: string; effect: 'draft' | 'send' | 'other'; reversible: boolean; params: Record<string, unknown> }
export interface GoalPatchRecipe { kind: 'goal.patch'; goalId: string; patch: Record<string, unknown> }
export interface GuardSetRecipe { kind: 'guard.set'; key: string; value: unknown }
export interface WorkspaceAddRecipe { kind: 'workspace.add'; dir: string }
// 手被权限挡住后用户点头放行的几项：只对这只手这一次任务生效；碰到凭据目录的（credential）按 R3
export interface HandGrantRecipe { kind: 'hand.grant'; handId: string; grants: HandGrant[]; credential: boolean }
export type Recipe = GitMergeRecipe | BranchDeleteRecipe | GitPushRecipe | ShellRecipe | HttpRecipe | FsApplyRecipe | LarkSendRecipe | AgentRecipe | PluginActionRecipe | GoalPatchRecipe | GuardSetRecipe | WorkspaceAddRecipe | HandGrantRecipe;

export interface GitResetUndo { kind: 'git.reset'; repo: string; branch: string; to: string; from: string; workBranch: string | null }
export interface BranchRestoreUndo { kind: 'git.branch.restore'; repo: string; branch: string; sha: string }
export interface RemoteResetUndo { kind: 'git.remote.reset'; repo: string; remote: string; branch: string; to: string | null; from: string }   // to=null：远端原本没有这条分支，撤销即删
export interface ShellUndo { kind: 'shell.undo'; cwd: string; cmd: string; network: boolean }
// after：落地之后这个文件该是什么样，哈希，或 null（落地把它删了）；旧条目没有这一项
export interface FsRestoreUndo { kind: 'fs.restore'; dir: string; snapshotDir: string; files: Array<{ path: string; was: 'present' | 'absent'; after?: string | null }> }
export interface LarkRecallUndo { kind: 'lark.recall'; messageId: string; to: string; toName: string; sentAt: string }
export type Undo = GitResetUndo | BranchRestoreUndo | RemoteResetUndo | ShellUndo | FsRestoreUndo | LarkRecallUndo;

// interrupted：没做完是被打断的（桌面操作跑到一半用户回来了、紧急停止），不是配方的错
export type LandResult = { ok: true; detail: string; undo: Undo | null; postcondition: string } | { ok: false; why: string; undone?: boolean; interrupted?: boolean };
export type UndoResult = { ok: true; detail: string } | { ok: false; why: string };

// 每种配方占哪类能力、默认哪一档（product-design §5.1、architecture §7.3 表）
export function recipeCapability(r: Recipe): Capability | null {
  switch (r.kind) {
    case 'git.merge': case 'fs.apply': return 'files_code';
    case 'git.branch.delete': case 'git.push': return 'git';
    case 'shell': return 'terminal';
    case 'http': return 'browser';
    case 'lark.send': return 'messaging';
    case 'plugin.action': return 'messaging';
    case 'agent': return 'desktop_gui';
    default: return null;
  }
}

export function defaultRLevel(r: Recipe): RLevel {
  switch (r.kind) {
    case 'git.merge': case 'fs.apply': case 'git.branch.delete': case 'goal.patch': case 'guard.set': case 'workspace.add': return 'R1';
    case 'hand.grant': return r.credential ? 'R3' : 'R1';   // 碰凭据目录的放行最严
    case 'git.push': return r.shared ? 'R3' : 'R2';
    case 'shell': return r.undoCmd ? 'R2' : 'R3';   // 有撤销命令且对手认可才算 R2；对手不认可由 inbox 抬回 R3
    case 'http': return 'R3';
    case 'lark.send': return 'R2';   // 发出后 24 小时内能撤回
    case 'plugin.action': return r.effect === 'send' ? (r.reversible ? 'R2' : 'R3') : 'R1';   // 草稿这类不改世界；发出去收不回的最严
    case 'agent': return 'R3';       // 点过的按钮收不回
  }
}

export const R_RANK: Record<RLevel, number> = { R1: 1, R2: 2, R3: 3 };
export const maxR = (a: RLevel, b: RLevel): RLevel => (R_RANK[a] >= R_RANK[b] ? a : b);

const PLUGIN_PARAM_HEAD = ['to', 'cc', 'bcc', 'recipient', 'recipients', 'chat', 'chat_id', 'user_id', 'channel', 'subject', 'title'];
const PLUGIN_PARAM_TAIL = ['body', 'text', 'content', 'message', 'html'];

function pluginParamRank(key: string, value: unknown): [number, number] {
  const k = key.toLowerCase();
  const hi = PLUGIN_PARAM_HEAD.indexOf(k);
  if (hi >= 0) return [0, hi];
  const ti = PLUGIN_PARAM_TAIL.indexOf(k);
  if (ti >= 0) return [3, ti];
  const isLong = typeof value === 'string' ? (value.length > 120 || /[\r\n]/.test(value)) : (value !== null && typeof value === 'object');
  return [isLong ? 2 : 1, 0];
}

// 收件人、主题等关键字段排在正文前面，避免摘要或长正文把目标信息挤出视野
function orderPluginParams(params: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(params)
    .map((entry, idx) => ({ entry, idx, rank: pluginParamRank(entry[0], entry[1]) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.idx - b.idx)
    .map((x) => x.entry);
}

export function formatPluginParams(params: Record<string, unknown>, lang: Lang = 'en'): string {
  const entries = orderPluginParams(params);
  if (!entries.length) return lang === 'zh' ? '（无参数）' : '(no parameters)';
  const indent = (s: string) => s.split('\n').map((l) => (l ? `  ${l}` : '')).join('\n');
  return entries.map(([rawKey, value]) => {
    const key = rawKey.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
    if (typeof value === 'string') {
      if (value === '' || value.trim() === '') return `${key}: ${JSON.stringify(value)}`;
      const text = value.replace(/\r\n/g, '\n').replace(/\r/g, '\\r');
      if (text.includes('\n')) return `${key}:\n${indent(text)}`;
      return `${key}: ${text}`;
    }
    if (value !== null && typeof value === 'object') {
      const json = JSON.stringify(value, null, 2);
      if (json.includes('\n')) return `${key}:\n${indent(json)}`;
      return `${key}: ${json}`;
    }
    return `${key}: ${JSON.stringify(value) ?? 'undefined'}`;
  }).join('\n');
}

export function formatPluginAction(r: PluginActionRecipe, lang: Lang = 'en'): string {
  const zh = lang === 'zh';
  const head = zh
    ? `插件：${r.plugin}.${r.op}${r.about ? `（${r.about}）` : ''}`
    : `Plugin: ${r.plugin}.${r.op}${r.about ? ` (${r.about})` : ''}`;
  const undoNote = zh
    ? (r.effect === 'send' && !r.reversible ? '发出去收不回，没有撤销' : r.reversible ? '可撤销' : '无撤销')
    : (r.effect === 'send' && !r.reversible ? 'Irreversible once sent' : r.reversible ? 'Reversible' : 'No undo');
  return [head, `${zh ? '撤销：' : 'Undo: '}${undoNote}`, formatPluginParams(r.params, lang)].join('\n');
}

function previewPluginParams(params: Record<string, unknown>, lang: Lang, cap = 500): string {
  const full = formatPluginParams(params, lang);
  if (full.length <= cap) return full;
  const code = full.charCodeAt(cap - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? cap - 1 : cap;
  return `${full.slice(0, end)} …`;
}

export function describeRecipe(r: Recipe, lang: Lang = 'en'): string {
  if (lang === 'zh') {
    switch (r.kind) {
      case 'git.merge': return `快进合并：${r.branch} → ${r.into}（${r.repo}）`;
      case 'git.branch.delete': return `删分支 ${r.branch}（${r.repo}，现在在 ${r.sha.slice(0, 7)}）`;
      case 'git.push': return `推送：${r.branch}（${r.localSha.slice(0, 7)}）→ ${r.remote}/${r.branch}（远端${r.remoteSha ? `现在在 ${r.remoteSha.slice(0, 7)}` : '还没有这条分支'}）${r.shared ? '；共享分支，无撤销' : ''}`;
      case 'shell': return `在 ${r.cwd} 执行：${r.cmd}${r.undoCmd ? `\n撤销命令：${r.undoCmd}` : '\n没有撤销命令'}${r.network ? '（开网）' : '（不开网）'}`;
      case 'http': return `${r.method} ${r.url}${r.body ? `\n请求体：${r.body.slice(0, 500)}` : ''}；无撤销`;
      case 'fs.apply': return `把副本里的改动搬回 ${r.to}：改 ${r.modified.length}、新增 ${r.created.length}、删 ${r.deleted.length} 个文件（${[...r.modified, ...r.created, ...r.deleted].slice(0, 8).join('、')}${r.modified.length + r.created.length + r.deleted.length > 8 ? ' …' : ''}）`;
      case 'lark.send': return `以机器人身份发飞书消息给 ${r.toName}（${r.toKind === 'user' ? '私聊' : '群'} ${r.to}）：\n${r.text.slice(0, 500)}${r.text.length > 500 ? ' …' : ''}`;
      case 'plugin.action': {
        const body = previewPluginParams(r.params, 'zh');
        const sep = body.includes('\n') ? '\n' : '';
        return `用插件 ${r.plugin} 做 ${r.op}${r.about ? `（${r.about}）` : ''}：${sep}${body}${r.effect === 'send' && !r.reversible ? '\n发出去收不回，没有撤销' : r.reversible ? '\n可撤销' : ''}`;
      }
      case 'agent': return `在 ${r.appName}（${r.app}）里经辅助功能做：${r.task}\n后置条件：界面上出现${r.expectRole ? ` ${r.expectRole}` : ''}含「${r.expect}」的元素；最多 ${r.maxSteps} 步、${r.timeoutSec} 秒；无撤销`;
      case 'goal.patch': return `改目标 ${r.goalId}：${JSON.stringify(r.patch)}`;
      case 'guard.set': return `改守卫 ${r.key} = ${JSON.stringify(r.value)}`;
      case 'workspace.add': return `把 ${r.dir} 加进工作区：心智能读里面的文档、派手进去干活，文件变动会进摘要；去掉在 设置 → 工作区 里删`;
      case 'hand.grant': return `放行手 ${r.handId} 这一次任务的权限：${describeGrants(r.grants, 'zh')}${r.credential ? '\n碰到凭据目录，按 R3：要你单独 confirm' : ''}；只对这只手生效，它处置掉就没了`;
    }
  }
  switch (r.kind) {
    case 'git.merge': return `Fast-forward merge: ${r.branch} → ${r.into} (${r.repo})`;
    case 'git.branch.delete': return `Delete branch ${r.branch} (${r.repo}, at ${r.sha.slice(0, 7)})`;
    case 'git.push': return `Push: ${r.branch} (${r.localSha.slice(0, 7)}) → ${r.remote}/${r.branch} (remote ${r.remoteSha ? `at ${r.remoteSha.slice(0, 7)}` : 'has no such branch yet'})${r.shared ? '; shared branch, irreversible' : ''}`;
    case 'shell': return `Run in ${r.cwd}: ${r.cmd}${r.undoCmd ? `\nUndo command: ${r.undoCmd}` : '\nNo undo command'}${r.network ? ' (network on)' : ' (network off)'}`;
    case 'http': return `${r.method} ${r.url}${r.body ? `\nBody: ${r.body.slice(0, 500)}` : ''}; irreversible`;
    case 'fs.apply': {
      const total = r.modified.length + r.created.length + r.deleted.length;
      const list = [...r.modified, ...r.created, ...r.deleted].slice(0, 8).join(', ');
      return `Apply copy changes to ${r.to}: ${r.modified.length} modified, ${r.created.length} created, ${r.deleted.length} deleted (${list}${total > 8 ? ' …' : ''})`;
    }
    case 'lark.send': return `Send Lark message as bot to ${r.toName} (${r.toKind === 'user' ? 'DM' : 'chat'} ${r.to}):\n${r.text.slice(0, 500)}${r.text.length > 500 ? ' …' : ''}`;
    case 'plugin.action': {
      const body = previewPluginParams(r.params, 'en');
      const sep = body.includes('\n') ? '\n' : ' ';
      return `Run plugin ${r.plugin}.${r.op}${r.about ? ` (${r.about})` : ''}:${sep}${body}${r.effect === 'send' && !r.reversible ? '\nIrreversible once sent' : r.reversible ? '\nReversible' : ''}`;
    }
    case 'agent': return `In ${r.appName} (${r.app}) via Accessibility: ${r.task}\nPostcondition: ${r.expectRole ? `${r.expectRole} ` : ''}element containing "${r.expect}"; max ${r.maxSteps} steps, ${r.timeoutSec}s; irreversible`;
    case 'goal.patch': return `Update goal ${r.goalId}: ${JSON.stringify(r.patch)}`;
    case 'guard.set': return `Update guardrail ${r.key} = ${JSON.stringify(r.value)}`;
    case 'workspace.add': return `Add ${r.dir} to workspaces: allows reading docs, dispatching workers, and tracking file changes (remove in Settings → Workspaces)`;
    case 'hand.grant': return `Grant one-time permissions to worker ${r.handId}: ${describeGrants(r.grants, 'en')}${r.credential ? '\nTouches credential path (R3: requires separate confirmation)' : ''}; applies only to this worker`;
  }
}

export function describeUndo(u: Undo | null, lang: Lang = 'en'): string {
  if (!u) return lang === 'zh' ? '无撤销' : 'No undo';
  if (lang === 'zh') {
    switch (u.kind) {
      case 'git.reset': return `${u.branch} 拨回 ${u.to.slice(0, 7)}`;
      case 'git.branch.restore': return `重建分支 ${u.branch} 于 ${u.sha.slice(0, 7)}`;
      case 'git.remote.reset': return u.to ? `${u.remote}/${u.branch} 拨回 ${u.to.slice(0, 7)}` : `删掉 ${u.remote}/${u.branch}`;
      case 'shell.undo': return `在 ${u.cwd} 执行：${u.cmd}`;
      case 'fs.restore': return `${u.dir} 还原 ${u.files.length} 个文件`;
      case 'lark.recall': return `撤回发给 ${u.toName} 的消息（24 小时内）`;
    }
  }
  switch (u.kind) {
    case 'git.reset': return `Reset ${u.branch} to ${u.to.slice(0, 7)}`;
    case 'git.branch.restore': return `Restore branch ${u.branch} at ${u.sha.slice(0, 7)}`;
    case 'git.remote.reset': return u.to ? `Reset ${u.remote}/${u.branch} to ${u.to.slice(0, 7)}` : `Delete ${u.remote}/${u.branch}`;
    case 'shell.undo': return `Run in ${u.cwd}: ${u.cmd}`;
    case 'fs.restore': return `Restore ${u.files.length} files in ${u.dir}`;
    case 'lark.recall': return `Recall message sent to ${u.toName} (within 24h)`;
  }
}

export function parseRecipe(raw: string | null | undefined): Recipe | null {
  if (!raw) return null;
  let r: Partial<Record<string, unknown>>;
  try { r = JSON.parse(raw) as Partial<Record<string, unknown>>; } catch { return null; }
  const s = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : null);
  switch (r.kind) {
    case 'git.merge': return s('repo') && s('worktree') && s('branch') && s('into') ? { kind: 'git.merge', repo: s('repo')!, worktree: s('worktree')!, branch: s('branch')!, into: s('into')! } : null;
    case 'git.branch.delete': return s('repo') && s('branch') && s('sha') ? { kind: 'git.branch.delete', repo: s('repo')!, branch: s('branch')!, sha: s('sha')! } : null;
    case 'git.push': return s('repo') && s('remote') && s('branch') && s('localSha') ? { kind: 'git.push', repo: s('repo')!, remote: s('remote')!, branch: s('branch')!, localSha: s('localSha')!, remoteSha: s('remoteSha'), shared: !!r.shared } : null;
    case 'shell': return s('cwd') && s('cmd') ? { kind: 'shell', cwd: s('cwd')!, cmd: s('cmd')!, undoCmd: s('undoCmd'), network: !!r.network, expect: s('expect') } : null;
    case 'http': return s('method') && s('url') ? { kind: 'http', method: s('method')!, url: s('url')!, body: s('body'), expectStatus: typeof r.expectStatus === 'number' ? r.expectStatus : null } : null;
    case 'fs.apply': {
      const strs = (k: string) => (Array.isArray(r[k]) ? (r[k] as unknown[]).filter((x): x is string => typeof x === 'string') : null);
      return s('from') && s('to') && s('snapshotDir') && strs('modified') && strs('created') && strs('deleted') && r.base && typeof r.base === 'object'
        ? { kind: 'fs.apply', from: s('from')!, to: s('to')!, modified: strs('modified')!, created: strs('created')!, deleted: strs('deleted')!, base: r.base as Record<string, string>, snapshotDir: s('snapshotDir')! } : null;
    }
    case 'lark.send': return s('to') && s('toName') && s('text') && (r.toKind === 'chat' || r.toKind === 'user') ? { kind: 'lark.send', to: s('to')!, toName: s('toName')!, toKind: r.toKind, text: s('text')! } : null;
    case 'plugin.action': {
      const params = r.params && typeof r.params === 'object' && !Array.isArray(r.params) ? r.params as Record<string, unknown> : null;
      if (!s('plugin') || !s('op') || !params) return null;
      // 缺 effect 按最严算：不认识的写法不该被当成 R1
      const effect: PluginActionRecipe['effect'] = r.effect === 'draft' ? 'draft' : r.effect === 'other' ? 'other' : 'send';
      return { kind: 'plugin.action', plugin: s('plugin')!, op: s('op')!, about: s('about') ?? '', effect, reversible: r.reversible === true, params };
    }
    case 'agent': return s('app') && s('task') && s('expect') ? { kind: 'agent', app: s('app')!, appName: s('appName') ?? s('app')!, task: s('task')!, expect: s('expect')!, expectRole: s('expectRole'), maxSteps: typeof r.maxSteps === 'number' ? r.maxSteps : 40, timeoutSec: typeof r.timeoutSec === 'number' ? r.timeoutSec : 300 } : null;
    case 'goal.patch': return s('goalId') && r.patch && typeof r.patch === 'object' ? { kind: 'goal.patch', goalId: s('goalId')!, patch: r.patch as Record<string, unknown> } : null;
    case 'guard.set': return s('key') ? { kind: 'guard.set', key: s('key')!, value: r.value } : null;
    case 'workspace.add': return s('dir') ? { kind: 'workspace.add', dir: s('dir')! } : null;
    case 'hand.grant': {
      const gs: HandGrant[] = [];
      for (const g of Array.isArray(r.grants) ? (r.grants as Array<{ mode?: unknown; path?: unknown } | null>) : []) {
        const mode = g?.mode, path = g?.path;
        if (mode === 'network') gs.push({ mode: 'network' });
        else if ((mode === 'write' || mode === 'unlock') && typeof path === 'string') gs.push({ mode, path });
      }
      // 缺 credential 按最严算：不认识的写法不该被当成 R1
      return s('handId') && gs.length ? { kind: 'hand.grant', handId: s('handId')!, grants: gs, credential: r.credential !== false } : null;
    }
    default: return null;
  }
}

export function parseUndo(raw: string | null | undefined): Undo | null {
  if (!raw) return null;
  let u: Partial<Record<string, unknown>>;
  try { u = JSON.parse(raw) as Partial<Record<string, unknown>>; } catch { return null; }
  const s = (k: string) => (typeof u[k] === 'string' ? (u[k] as string) : null);
  switch (u.kind) {
    case 'git.reset': return s('repo') && s('branch') && s('to') && s('from') ? { kind: 'git.reset', repo: s('repo')!, branch: s('branch')!, to: s('to')!, from: s('from')!, workBranch: s('workBranch') } : null;
    case 'git.branch.restore': return s('repo') && s('branch') && s('sha') ? { kind: 'git.branch.restore', repo: s('repo')!, branch: s('branch')!, sha: s('sha')! } : null;
    case 'git.remote.reset': return s('repo') && s('remote') && s('branch') && s('from') ? { kind: 'git.remote.reset', repo: s('repo')!, remote: s('remote')!, branch: s('branch')!, to: s('to'), from: s('from')! } : null;
    case 'shell.undo': return s('cwd') && s('cmd') ? { kind: 'shell.undo', cwd: s('cwd')!, cmd: s('cmd')!, network: !!u.network } : null;
    case 'fs.restore': return s('dir') && s('snapshotDir') && Array.isArray(u.files) ? { kind: 'fs.restore', dir: s('dir')!, snapshotDir: s('snapshotDir')!, files: (u.files as FsRestoreUndo['files']).filter((f) => f && typeof f.path === 'string' && (f.was === 'present' || f.was === 'absent')) } : null;
    case 'lark.recall': return s('messageId') && s('to') && s('toName') && s('sentAt') ? { kind: 'lark.recall', messageId: s('messageId')!, to: s('to')!, toName: s('toName')!, sentAt: s('sentAt')! } : null;
    default: return null;
  }
}
