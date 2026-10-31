import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import type { AppServer } from '../codex/appserver.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import type { DynamicToolSpec, DynamicToolCallParams } from '../codex/types.ts';
import type { AgentRecipe, LandResult } from './landing/types.ts';
import type { Store } from '../store/repo.ts';
import { readOnlyThread } from './worktree.ts';
import { obj, str, num, arr, enumOf } from './tools/types.ts';

// GUI 执行器（agent 配方，architecture §1 desktop-helper）：一条临时的只读线程，带六个 gui_* 工具，
// 工具由 daemon 转给感知助手的 --desktop <bundle> 子进程（要辅助功能权限）。助手只伺候那一个应用：
// 别的应用的树读不到、键盘事件只投给它。步数、时间有上限；后置条件由 daemon 自己查（gui_check 心智看得到，但判定不信它说的）。
// 紧急停止会打断线程并杀掉助手。无撤销：点过的东西收不回，所以是 R3。

export interface DesktopDeps { appServer: AppServer; config: AntevoroConfig; store: Store; charterPath: string; helperPath: () => string | null; repos: () => string[]; halted: () => boolean; log: (l: string) => void }

type HelperReply = Record<string, unknown> & { ok?: boolean; error?: string };

// 一个应用的助手子进程：一行请求一行应答
export class DesktopHelper {
  private proc: ChildProcess;
  private pending = new Map<number, (r: HelperReply) => void>();
  private seq = 0;
  readonly hello: Promise<HelperReply>;
  constructor(bin: string, bundle: string) {
    this.proc = spawn(bin, ['--desktop', bundle], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '' } });
    let sayHello: (r: HelperReply) => void = () => {};
    this.hello = new Promise((res) => { sayHello = res; });
    createInterface({ input: this.proc.stdout! }).on('line', (line) => {
      let r: HelperReply;
      try { r = JSON.parse(line) as HelperReply; } catch { return; }
      if (r.id === 'hello') { sayHello(r); return; }
      const w = this.pending.get(Number(r.id));
      if (w) { this.pending.delete(Number(r.id)); w(r); }
    });
    this.proc.on('exit', () => { for (const w of this.pending.values()) w({ ok: false, error: '助手退出了' }); this.pending.clear(); });
  }
  call(op: string, fields: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<HelperReply> {
    const id = ++this.seq;
    return new Promise((res) => {
      const t = setTimeout(() => { if (this.pending.delete(id)) res({ ok: false, error: `助手 ${timeoutMs / 1000} 秒没应答` }); }, timeoutMs);
      this.pending.set(id, (r) => { clearTimeout(t); res(r); });
      if (!this.proc.stdin?.writable) { this.pending.delete(id); clearTimeout(t); res({ ok: false, error: '助手已关' }); return; }
      this.proc.stdin.write(JSON.stringify({ id, op, ...fields }) + '\n');
    });
  }
  close(): void { try { this.proc.stdin?.end(); } catch { /* 忽略 */ } setTimeout(() => { if (this.proc.exitCode === null) this.proc.kill('SIGTERM'); }, 1500); }
}

export const GUI_TOOLS: DynamicToolSpec[] = [
  { type: 'function', name: 'gui_tree', description: '读这个应用当前的辅助功能树：每行 [ref] 角色 "标签" = "值" @x,y。只看得到被允许的那一个应用。界面变了就重新读。', inputSchema: obj({ depth: num('最深几层，默认 8'), max: num('最多几个节点，默认 400') }) },
  { type: 'function', name: 'gui_act', description: '对一个元素做动作：press 按、focus 聚焦、setValue 设值（文本框）。用 label 按标签找（稳），或用 gui_tree 里的 ref（树一变就失效）。', inputSchema: obj({ action: enumOf(['press', 'focus', 'setValue'], ''), label: str('元素的标签文字，精确优先、包含次之'), role: str('限定角色，如 AXButton、AXTextField'), ref: str('gui_tree 里的 [ref]'), value: str('setValue 的值') }, ['action']) },
  { type: 'function', name: 'gui_type', description: '往当前焦点打一段文字（键盘事件只投给这个应用）。先 gui_act focus 一个文本框。', inputSchema: obj({ text: str('') }, ['text']) },
  { type: 'function', name: 'gui_key', description: '按一个键：return、tab、escape、delete、方向键、字母；modifiers 可带 cmd、shift、alt、ctrl。', inputSchema: obj({ key: str(''), modifiers: arr(str(''), '') }, ['key']) },
  { type: 'function', name: 'gui_check', description: '界面上有没有一个元素的标签或值含这段文字（等最多 3 秒）。做完一步用它核对，但最终的后置条件由 daemon 自己判。', inputSchema: obj({ contains: str(''), role: str('限定角色') }, ['contains']) },
  { type: 'function', name: 'done', description: '做完了，或做不下去了。daemon 会自己核对后置条件，不信你说的。', inputSchema: obj({ outcome: enumOf(['done', 'failed'], ''), summary: str('做了什么、看到了什么') }, ['outcome', 'summary']) },
];

interface Run { threadId: string; helper: DesktopHelper; recipe: AgentRecipe; steps: number; log: string[]; resolve: (r: { outcome: 'done' | 'failed'; summary: string }) => void; startedAt: number }

export class GuiAgent {
  private d: DesktopDeps;
  private runs = new Map<string, Run>();
  constructor(deps: DesktopDeps) { this.d = deps; }
  swap(appServer: AppServer): void { this.d.appServer = appServer; }
  get busy(): boolean { return this.runs.size > 0; }

  // app-server 的 item/tool/call 路由到这里：只认自己线程的工具
  async onToolCall(p: DynamicToolCallParams): Promise<{ contentItems: Array<{ type: 'inputText'; text: string }>; success: boolean } | null> {
    const run = this.runs.get(p.threadId);
    if (!run) return null;
    const a = (p.arguments ?? {}) as Record<string, unknown>;
    const reply = (r: unknown) => ({ contentItems: [{ type: 'inputText' as const, text: JSON.stringify(r) }], success: true });
    if (this.d.halted()) return reply({ ok: false, rejected: '用户紧急停止：停手，调 done(failed)' });
    if (p.tool === 'done') {
      run.resolve({ outcome: a.outcome === 'done' ? 'done' : 'failed', summary: String(a.summary ?? '').slice(0, 1000) });
      return reply({ ok: true, note: '收到，可以结束' });
    }
    run.steps++;
    if (run.steps > run.recipe.maxSteps) { run.resolve({ outcome: 'failed', summary: `超过 ${run.recipe.maxSteps} 步` }); return reply({ ok: false, rejected: `已到 ${run.recipe.maxSteps} 步上限，调 done(failed)` }); }
    let r: HelperReply;
    switch (p.tool) {
      case 'gui_tree': r = await run.helper.call('tree', { depth: Number(a.depth) || 8, max: Number(a.max) || 400 }); break;
      case 'gui_act': r = await run.helper.call('act', { action: a.action, label: a.label ?? undefined, role: a.role ?? undefined, ref: a.ref ?? '', value: a.value ?? undefined }); break;
      case 'gui_type': r = await run.helper.call('type', { text: String(a.text ?? '').slice(0, 2000) }); break;
      case 'gui_key': r = await run.helper.call('key', { key: String(a.key ?? ''), modifiers: Array.isArray(a.modifiers) ? a.modifiers : [] }); break;
      case 'gui_check': r = await run.helper.call('check', { contains: String(a.contains ?? ''), role: a.role ?? undefined }); break;
      default: return reply({ ok: false, rejected: `没有叫 ${p.tool} 的工具` });
    }
    run.log.push(`${run.steps}. ${p.tool} ${JSON.stringify(a).slice(0, 160)} → ${r.ok ? 'ok' : `失败：${String(r.error ?? r.detail ?? '')}`}`);
    const { id: _id, ...rest } = r;
    return reply(r.ok ? { ok: true, ...rest } : { ok: false, rejected: String(r.error ?? r.detail ?? '失败') });
  }

  // 落地：起助手、起线程、等它调 done 或超时，再由 daemon 自己查后置条件
  async run(recipe: AgentRecipe, ref: string): Promise<LandResult> {
    const bin = this.d.helperPath();
    if (!bin) return { ok: false, why: '感知助手没编译好，GUI 执行器起不来' };
    if (this.busy) return { ok: false, why: '已有一个 GUI 任务在跑，一次只做一件' };
    const helper = new DesktopHelper(bin, recipe.app);
    const hello = await Promise.race([helper.hello, new Promise<HelperReply>((res) => setTimeout(() => res({ ok: false, error: '助手没起来' }), 10_000))]);
    if (!hello.ok || hello.ax !== true) { helper.close(); return { ok: false, why: hello.ax === false ? '感知助手没有辅助功能权限（antevoro perception grant-accessibility）' : `桌面助手起不来：${String(hello.error ?? '')}` }; }
    const launch = await helper.call('launch', {}, 30_000);
    if (!launch.ok) { helper.close(); return { ok: false, why: `打不开 ${recipe.appName}：${String(launch.error ?? '')}` }; }
    await helper.call('activate');
    const model = this.d.config.models.hand;
    let threadId: string;
    try {
      const t = await this.d.appServer.threadStart({
        model: model.model, modelProvider: model.provider, approvalPolicy: 'never', ephemeral: true, ...readOnlyThread('desktop', this.d.repos()),
        developerInstructions: readFileSync(this.d.charterPath, 'utf8'), dynamicTools: GUI_TOOLS,
      });
      threadId = t.thread.id;
    } catch (e) { helper.close(); return { ok: false, why: `GUI 线程起不来：${e instanceof Error ? e.message : String(e)}` }; }
    const t0 = Date.now();
    const finished = new Promise<{ outcome: 'done' | 'failed'; summary: string }>((resolve) => {
      this.runs.set(threadId, { threadId, helper, recipe, steps: 0, log: [], resolve, startedAt: t0 });
      setTimeout(() => { const r = this.runs.get(threadId); if (r) r.resolve({ outcome: 'failed', summary: `超过 ${recipe.timeoutSec} 秒` }); }, recipe.timeoutSec * 1000);
    });
    const tree = await helper.call('tree', { depth: 8, max: 300 });
    let turnId: string | null = null;
    try {
      const r = await this.d.appServer.turnStart({ threadId, input: [{ type: 'text', text: renderTask(recipe, String(tree.tree ?? '')), text_elements: [] }] });
      turnId = r.turn.id;
    } catch (e) { this.runs.delete(threadId); helper.close(); return { ok: false, why: `GUI turn 起不来：${e instanceof Error ? e.message : String(e)}` }; }
    const outcome = await finished;
    const run = this.runs.get(threadId)!;
    this.runs.delete(threadId);
    if (turnId) { try { await this.d.appServer.turnInterrupt(threadId, turnId); } catch { /* 多半已结束 */ } }
    // 后置条件由 daemon 查，不信线程说的
    const check = await helper.call('check', { contains: recipe.expect, role: recipe.expectRole ?? undefined }, 15_000);
    helper.close();
    const secs = Math.round((Date.now() - t0) / 1000);
    const trail = run.log.slice(-12).join('\n');
    this.d.store.appendEpisode({ ts: new Date().toISOString(), kind: 'system', refId: ref, text: `GUI 任务（${recipe.appName}）${check.found ? '后置条件成立' : '后置条件不成立'}，${run.steps} 步 ${secs} 秒，线程说 ${outcome.outcome}：${outcome.summary.slice(0, 300)}`, meta: { app: recipe.app, steps: run.steps, found: !!check.found } });
    this.d.log(`[gui] ${recipe.appName}: ${check.found ? 'postcondition met' : 'postcondition NOT met'} after ${run.steps} steps, ${secs}s (thread said ${outcome.outcome})`);
    if (!check.found) return { ok: false, why: `界面上没出现「${recipe.expect}」（${run.steps} 步 ${secs} 秒；线程说：${outcome.outcome}，${outcome.summary.slice(0, 200)}）。步骤：\n${trail}` };
    return { ok: true, detail: `${recipe.appName} 里做完了：${outcome.summary.slice(0, 300)}（${run.steps} 步 ${secs} 秒）`, undo: null, postcondition: `界面上出现了「${recipe.expect}」（${String(check.role ?? '')} ${String(check.label ?? '')} = ${String(check.value ?? '')}）` };
  }

  // 紧急停止：打断线程、关助手
  async stopAll(): Promise<void> {
    for (const [threadId, run] of this.runs) { run.resolve({ outcome: 'failed', summary: '用户紧急停止' }); run.helper.close(); this.runs.delete(threadId); try { await this.d.appServer.turnInterrupt(threadId, ''); } catch { /* 忽略 */ } }
  }
}

function renderTask(r: AgentRecipe, tree: string): string {
  return [
    `# 在 ${r.appName} 里做一件事`, '', r.task, '',
    `做成的标志：界面上出现${r.expectRole ? ` ${r.expectRole}` : ''}含「${r.expect}」的元素。daemon 会自己核对，你只管做。`, '',
    `你只看得到、碰得到这一个应用（${r.app}）。工具：gui_tree 看界面，gui_act 按按钮或填字段（优先用 label），gui_type 打字，gui_key 按键，gui_check 核对。最多 ${r.maxSteps} 步、${r.timeoutSec} 秒。`,
    '做完或做不下去就调 done 并说清。不要做任务之外的事；拿不准按哪个就停下来 done(failed)，不要试。', '',
    '## 现在的界面', '```', tree.slice(0, 12_000), '```',
  ].join('\n');
}
