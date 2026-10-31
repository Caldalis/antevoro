import { execFileSync } from 'node:child_process';
import type { AgentRecipe, LandResult } from './types.ts';

// agent 配方（product-design §8 阶段 V、architecture §1 desktop-helper）：daemon 起一条 GUI 执行线程，经感知助手的 --desktop 模式
// 在一个应用的辅助功能树里按按钮、打字，直到后置条件（界面上出现某段文字）成立。R3、无撤销、desktop_gui。
// 准备时核三件：应用在用户的 allowed_apps 里；感知助手有辅助功能权限；task 与 expect 都有。执行由 daemon/desktop.ts 的 GuiAgent 做。

const MAX_STEPS = 80;
const DEFAULT_STEPS = 40;
const DEFAULT_TIMEOUT_SEC = 300;

export type AgentRunner = (recipe: AgentRecipe, ref: string) => Promise<LandResult>;

export function validateAgent(allowedApps: string[], accessibility: boolean | null, a: { app?: string | null; task?: string | null; expect?: string | null; expect_role?: string | null; max_steps?: number | null }, resolve: (nameOrBundle: string) => { bundle: string; name: string } | null = resolveApp): { ok: true; recipe: AgentRecipe } | { ok: false; why: string } {
  const task = (a.task ?? '').trim();
  const expect = (a.expect ?? '').trim();
  if (!a.app?.trim()) return { ok: false, why: 'agent 要给 app：bundle id 或应用名' };
  if (!task) return { ok: false, why: 'agent 要给 task：在这个应用里做什么' };
  if (task.length > 1500) return { ok: false, why: 'task 超过 1500 字：一件事而已' };
  if (!expect) return { ok: false, why: 'agent 要给 expect：做成之后界面上会出现的一段文字，daemon 据此判后置条件' };
  if (!allowedApps.length) return { ok: false, why: '用户还没允许 agent 操作任何应用（config.toml 的 [landing] allowed_apps 为空）；要用户先加 bundle id' };
  const app = resolve(a.app.trim());
  if (!app) return { ok: false, why: `找不到应用 ${a.app}：给 bundle id（如 com.apple.calculator）或装了的应用名` };
  if (!allowedApps.some((x) => x.toLowerCase() === app.bundle.toLowerCase())) return { ok: false, why: `${app.name}（${app.bundle}）不在允许的应用名单里（[landing] allowed_apps：${allowedApps.join('、')}）；要用户先加` };
  if (accessibility !== true) return { ok: false, why: `感知助手没有辅助功能权限，操作不了界面：用户要跑一次 antevoro perception grant-accessibility${accessibility === null ? '（助手还没报告权限状态）' : ''}` };
  const maxSteps = Math.max(3, Math.min(MAX_STEPS, Math.round(a.max_steps ?? DEFAULT_STEPS)));
  return { ok: true, recipe: { kind: 'agent', app: app.bundle, appName: app.name, task, expect: expect.slice(0, 200), expectRole: a.expect_role?.trim() || null, maxSteps, timeoutSec: DEFAULT_TIMEOUT_SEC } };
}

// 应用名 → bundle id：含点的当 bundle id；否则问 Launch Services（osascript 的 id of app，不要任何权限）
export function resolveApp(nameOrBundle: string): { bundle: string; name: string } | null {
  const s = nameOrBundle.trim();
  const esc = (x: string) => x.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  try {
    if (/^[\w-]+(\.[\w-]+)+$/.test(s)) {
      const name = execFileSync('osascript', ['-e', `name of application id "${esc(s)}"`], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return { bundle: s, name: name || s };
    }
    const bundle = execFileSync('osascript', ['-e', `id of application "${esc(s)}"`], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return bundle ? { bundle, name: s } : null;
  } catch { return null; }
}

export async function landAgent(r: AgentRecipe, run: AgentRunner | undefined, ref: string): Promise<LandResult> {
  if (!run) return { ok: false, why: 'GUI 执行器还没接上（感知助手不在或没有辅助功能权限）' };
  return run(r, ref);
}
