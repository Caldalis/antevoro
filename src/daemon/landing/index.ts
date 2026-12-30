import type { Recipe, Undo, LandResult, UndoResult } from './types.ts';
import { land, landBranchDelete, landPush, undoGit, discard } from './git.ts';
import { landShell, undoShell, type ShellRunner } from './shell.ts';
import { landHttp } from './http.ts';
import { landFsApply, undoFs } from './fs.ts';
import { landLarkSend, undoLark, larkCliRunner, type LarkRunner } from './lark.ts';
import { landAgent, type AgentRunner } from './agent.ts';

export * from './types.ts';
export { land, landBranchDelete, landPush, undoGit, validateBranchDelete, validatePush, pushPreview, discard, rebaseOnto, resetRebase, branchHead, type RebaseResult } from './git.ts';
export { validateShell, codexShellRunner, landShell, undoShell, shellPerms, type ShellRunner, type ShellRun } from './shell.ts';
export { validateHttp, hostAllowed, landHttp } from './http.ts';
export { landFsApply, undoFs } from './fs.ts';
export { validateLarkSend, landLarkSend, undoLark, larkCliRunner, RECALL_WINDOW_MS, type LarkRunner } from './lark.ts';
export { validateAgent, resolveApp, type AgentRunner } from './agent.ts';

// 落地与撤销的分发：会碰世界的配方都在这里过一遍；goal.patch 与 guard.set 改的是账本，由 reactions 自己处理。
// plugin：插件动作的执行口（宿主注入）；插件只执行别人过完校验、点头过的动作，自己发起不了
export type PluginInvoker = (name: string, op: string, params: Record<string, unknown>) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>;
export interface Executors { shell: ShellRunner; fetch?: typeof fetch; lark?: LarkRunner; agent?: AgentRunner; plugin?: PluginInvoker }

async function landPluginAction(r: Extract<Recipe, { kind: 'plugin.action' }>, invoke: PluginInvoker | undefined): Promise<LandResult> {
  if (!invoke) return { ok: false, why: `插件动作没接上（${r.plugin}.${r.op}）` };
  const res = await invoke(r.plugin, r.op, r.params);
  if (!res.ok) return { ok: false, why: `插件 ${r.plugin} 的 ${r.op} 失败：${res.error}` };
  return { ok: true, detail: `${r.plugin} 的 ${r.op} 完成：${JSON.stringify(res.data).slice(0, 300)}`, undo: null, postcondition: '插件确认执行成功' };
}

export async function executeRecipe(r: Recipe, ex: Executors, ref = ''): Promise<LandResult> {
  switch (r.kind) {
    case 'fs.apply': return landFsApply(r);
    case 'lark.send': return landLarkSend(r, ex.lark ?? larkCliRunner(), `antevoro-${ref || Date.now().toString(36)}`);
    case 'plugin.action': return landPluginAction(r, ex.plugin);
    case 'git.merge': return land(r);
    case 'git.branch.delete': return landBranchDelete(r);
    case 'git.push': return landPush(r);
    case 'shell': return landShell(r, ex.shell);
    case 'http': return landHttp(r, ex.fetch);
    case 'agent': return landAgent(r, ex.agent, ref);
    default: return { ok: false, why: `${r.kind} 不是会碰世界的配方` };
  }
}

export async function executeUndo(u: Undo, ex: Executors): Promise<UndoResult> {
  switch (u.kind) {
    case 'git.reset': case 'git.branch.restore': case 'git.remote.reset': return undoGit(u);
    case 'shell.undo': return undoShell(u, ex.shell);
    case 'fs.restore': return undoFs(u);
    case 'lark.recall': return undoLark(u, ex.lark ?? larkCliRunner());
  }
}

export { discard as discardWorktree };
