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
import type { Events } from './events.ts';
import { readLanguage } from '../shared/locale.ts';
import { DESKTOP_CHARTER_SOURCE, charterSource, languageDirective } from './init.ts';

// GUI 执行器（agent 配方，architecture §1 desktop-helper）：一条临时的只读线程，带六个 gui_* 工具，
// 工具由 daemon 转给感知助手的 --desktop <bundle> 子进程（要辅助功能权限）。助手只伺候那一个应用：
// 别的应用的树读不到、键盘事件只投给它。步数、时间有上限；后置条件由 daemon 自己查（gui_check 心智看得到，但判定不信它说的）。
// 紧急停止会打断线程并杀掉助手。无撤销：点过的东西收不回，所以是 R3。
// 闲时接管（2026-11-06）：用户离开时才跑，跑着的时候盯人。盯人在助手里做（guard）：只要有真实的键鼠事件，助手自己就不再碰界面，
// 打到一半的字也停；daemon 每秒问它一次，人回来了就收尾。我们投的合成按键不算人：系统"任意事件"的空闲会被它清零，逐类型的不会（实测）。

export interface DesktopDeps {
  appServer: AppServer; config: AntevoroConfig; store: Store; charterPath: string; helperPath: () => string | null; repos: () => string[]; halted: () => boolean; log: (l: string) => void;
  events?: Events;
  perception?: () => { locked: boolean; asleep: boolean } | null;          // 执行中锁屏了、机器睡了也停
}

const WATCH_MS = 1000;
export const USER_ACTIVE = 'user-active';   // 助手的 guard 说的：有真实键鼠事件，它不再碰界面

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => { const t = setTimeout(() => resolve(fallback), ms); void p.then((v) => { clearTimeout(t); resolve(v); }); });
}

type HelperReply = Record<string, unknown> & { ok?: boolean; error?: string };

// 一个应用的助手子进程：一行请求一行应答
export class DesktopHelper {
  private proc: ChildProcess;
  private pending = new Map<number, (r: HelperReply) => void>();
  private seq = 0;
  private closed = false;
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
    this.proc.on('exit', () => { this.closed = true; sayHello({ ok: false, error: '助手退出了' }); for (const w of this.pending.values()) w({ ok: false, error: '助手退出了' }); this.pending.clear(); });
    // 进程起不来、或被杀之后还往它的 stdin 写：都不能变成没接住的异常把 daemon 带走
    this.proc.on('error', (e) => { this.closed = true; sayHello({ ok: false, error: e.message }); for (const w of this.pending.values()) w({ ok: false, error: `助手起不来：${e.message}` }); this.pending.clear(); });
    this.proc.stdin?.on('error', () => { this.closed = true; });
  }
  call(op: string, fields: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<HelperReply> {
    const id = ++this.seq;
    return new Promise((res) => {
      const t = setTimeout(() => { if (this.pending.delete(id)) res({ ok: false, error: `助手 ${timeoutMs / 1000} 秒没应答` }); }, timeoutMs);
      this.pending.set(id, (r) => { clearTimeout(t); res(r); });
      if (this.closed || !this.proc.stdin?.writable) { this.pending.delete(id); clearTimeout(t); res({ ok: false, error: '助手已关' }); return; }
      try {
        this.proc.stdin.write(JSON.stringify({ id, op, ...fields }) + '\n');
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(t);
        this.closed = true;
        res({ ok: false, error: `写入助手失败：${e instanceof Error ? e.message : String(e)}` });
      }
    });
  }
  close(): void { this.closed = true; try { this.proc.stdin?.end(); } catch { /* 忽略 */ } setTimeout(() => { if (this.proc.exitCode === null) this.proc.kill('SIGTERM'); }, 1500).unref(); }
  kill(): void { this.closed = true; try { this.proc.kill('SIGKILL'); } catch { /* 忽略 */ } }
}

export const GUI_TOOLS: DynamicToolSpec[] = [
  { type: 'function', name: 'gui_tree', description: '读这个应用当前的辅助功能树：每行 [ref] 角色 "标签" = "值" @x,y。只看得到被允许的那一个应用。界面变了就重新读。', inputSchema: obj({ depth: num('最深几层，默认 8'), max: num('最多几个节点，默认 400') }) },
  { type: 'function', name: 'gui_act', description: '对一个元素做动作：press 按、focus 聚焦、setValue 设值（文本框）。用 label 按标签找（稳），或用 gui_tree 里的 ref（树一变就失效）。', inputSchema: obj({ action: enumOf(['press', 'focus', 'setValue'], ''), label: str('元素的标签文字，精确优先、包含次之'), role: str('限定角色，如 AXButton、AXTextField'), ref: str('gui_tree 里的 [ref]'), value: str('setValue 的值') }, ['action']) },
  { type: 'function', name: 'gui_type', description: '往当前焦点打一段文字（键盘事件只投给这个应用）。先 gui_act focus 一个文本框。', inputSchema: obj({ text: str('') }, ['text']) },
  { type: 'function', name: 'gui_key', description: '按一个键：return、tab、escape、delete、方向键、字母；modifiers 可带 cmd、shift、alt、ctrl。', inputSchema: obj({ key: str(''), modifiers: arr(str(''), '') }, ['key']) },
  { type: 'function', name: 'gui_check', description: '界面上有没有一个元素的标签或值含这段文字（等最多 3 秒）。做完一步用它核对，但最终的后置条件由 daemon 自己判。', inputSchema: obj({ contains: str(''), role: str('限定角色') }, ['contains']) },
  { type: 'function', name: 'done', description: '做完了，或做不下去了。daemon 会自己核对后置条件，不信你说的。', inputSchema: obj({ outcome: enumOf(['done', 'failed'], ''), summary: str('做了什么、看到了什么') }, ['outcome', 'summary']) },
];

type Outcome = { outcome: 'done' | 'failed' | 'aborted'; summary: string };
interface Run { threadId: string; helper: DesktopHelper; recipe: AgentRecipe; ref: string; steps: number; log: string[]; resolve: (r: Outcome) => void; startedAt: number; aborted: string | null; watch: boolean; polling: boolean }

export class GuiAgent {
  private d: DesktopDeps;
  private runs = new Map<string, Run>();
  private stopEpoch = 0;   // 起步阶段还没有线程，占位不是 Run：用代数让它自己收手
  private stopNote = '';
  private stopHard = false;
  constructor(deps: DesktopDeps) { this.d = deps; }
  swap(appServer: AppServer): void {
    this.d.appServer = appServer;
    for (const run of [...this.runs.values()]) {
      if (run) this.abort(run, '引擎重启');
    }
  }
  get busy(): boolean { return this.runs.size > 0; }

  onNotification(method: string, params: any): void {
    const threadId = typeof params?.threadId === 'string' ? params.threadId : null;
    if (!threadId) return;
    const run = this.runs.get(threadId);
    if (!run) return;
    if (method === 'turn/completed') {
      const status = params?.turn?.status;
      run.resolve({ outcome: 'failed', summary: status === 'completed' ? 'GUI 线程未调 done 即结束' : `GUI turn ${String(status ?? 'error')}` });
    } else if (method === 'thread/status/changed' && params?.status?.type === 'systemError') {
      run.resolve({ outcome: 'failed', summary: 'GUI 线程 systemError' });
    }
  }

  // 每秒问助手一次：它的 guard 看到真实键鼠事件就是人回来了（它自己已经停手）；锁屏、机器睡了也停
  private async watchUser(run: Run): Promise<void> {
    if (run.aborted || run.polling) return;
    run.polling = true;
    try {
      const r = await run.helper.call('idle', {}, 3_000);
      const p = this.d.perception?.();
      const why = r.user_active === true ? '用户回来了：键鼠动了' : p?.locked ? '屏幕锁了' : p?.asleep ? '机器睡了' : !r.ok && /退出|已关/.test(String(r.error ?? '')) ? '桌面助手退出了' : null;
      if (why) this.abort(run, why);
    } finally { run.polling = false; }
  }

  private abort(run: Run, why: string): void {
    if (run.aborted) return;
    run.aborted = why;
    this.d.log(`[gui] ${run.recipe.appName}: aborting after ${run.steps} steps: ${why}`);
    this.d.events?.emit('gui', { phase: 'aborted', ref: run.ref, app: run.recipe.appName, steps: run.steps, why });
    run.resolve({ outcome: 'aborted', summary: why });
  }

  // app-server 的 item/tool/call 路由到这里：只认自己线程的工具
  async onToolCall(p: DynamicToolCallParams): Promise<{ contentItems: Array<{ type: 'inputText'; text: string }>; success: boolean } | null> {
    const run = this.runs.get(p.threadId);
    if (!run) return null;
    const a = (p.arguments ?? {}) as Record<string, unknown>;
    const reply = (r: unknown) => ({ contentItems: [{ type: 'inputText' as const, text: JSON.stringify(r) }], success: true });
    if (this.d.halted()) return reply({ ok: false, rejected: '用户紧急停止：停手，调 done(failed)' });
    if (run.aborted) return reply({ ok: false, rejected: `已停手（${run.aborted}）：不要再动，调 done(failed)` });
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
    if (r.error === USER_ACTIVE) {
      run.log.push(`${run.steps}. ${p.tool} ${JSON.stringify(a).slice(0, 160)} → 没做：键鼠动了${typeof r.typed === 'number' ? `（已打 ${r.typed} 个字）` : ''}`);
      this.abort(run, '用户回来了：键鼠动了');
      return reply({ ok: false, rejected: `已停手（${run.aborted}）：不要再动，调 done(failed)` });
    }
    run.log.push(`${run.steps}. ${p.tool} ${JSON.stringify(a).slice(0, 160)} → ${r.ok ? 'ok' : `失败：${String(r.error ?? r.detail ?? '')}`}`);
    this.d.events?.emit('gui', { phase: 'step', ref: run.ref, app: run.recipe.appName, step: run.steps, tool: p.tool, ok: !!r.ok, detail: String(r.detail ?? r.error ?? '').slice(0, 120) });
    const { id: _id, ...rest } = r;
    return reply(r.ok ? { ok: true, ...rest } : { ok: false, rejected: String(r.error ?? r.detail ?? '失败') });
  }

  // 落地：起助手、起线程、等它调 done 或超时，再由 daemon 自己查后置条件。watchUser：用户离开时跑的，人一回来就停
  async run(recipe: AgentRecipe, ref: string, opts: { watchUser?: boolean } = {}): Promise<LandResult> {
    const bin = this.d.helperPath();
    if (!bin) return { ok: false, why: '感知助手没编译好，GUI 执行器起不来' };
    if (this.busy) return { ok: false, why: '已有一个 GUI 任务在跑，一次只做一件' };
    // 预留位置防竞态：后面 await 很多次，第二个 run 可能在第一个设 runs.set 之前进来
    const placeholder = `placeholder-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.runs.set(placeholder, null as never);
    let helper: DesktopHelper | null = null;
    let handedOff = false;
    try {
      helper = new DesktopHelper(bin, recipe.app);
      const epoch = this.stopEpoch;
      const stopped = (): LandResult | null => (this.stopEpoch === epoch ? null : { ok: false, why: `被打断：${this.stopNote || '已被停止'}，还没开始动手`, interrupted: true });
      const bail = (r: LandResult): LandResult => { this.runs.delete(placeholder); if (this.stopHard) helper!.kill(); else helper!.close(); return r; };
      const hello = await withTimeout<HelperReply>(helper.hello, 10_000, { ok: false, error: '助手没起来' });
      { const s = stopped(); if (s) return bail(s); }
      if (!hello.ok || hello.ax !== true) { this.runs.delete(placeholder); helper.close(); return { ok: false, why: hello.ax === false ? '感知助手没有辅助功能权限（antevoro perception grant-accessibility）' : `桌面助手起不来：${String(hello.error ?? '')}` }; }
      // 盯人从动手之前开始：打开应用、带到前台也算动手
      if (opts.watchUser) await helper.call('guard', { on: true });
      { const s = stopped(); if (s) return bail(s); }
      const launch = await helper.call('launch', {}, 30_000);
      { const s = stopped(); if (s) return bail(s); }
      if (!launch.ok) { this.runs.delete(placeholder); helper.close(); return launch.error === USER_ACTIVE ? { ok: false, why: '用户回来了：键鼠动了，还没开始动手', interrupted: true } : { ok: false, why: `打不开 ${recipe.appName}：${String(launch.error ?? '')}` }; }
      const front = await helper.call('activate');
      { const s = stopped(); if (s) return bail(s); }
      if (front.error === USER_ACTIVE) { this.runs.delete(placeholder); helper.close(); return { ok: false, why: '用户回来了：键鼠动了，还没开始动手', interrupted: true }; }
      const model = this.d.config.models.hand;
      let threadId: string;
      try {
        const lang = readLanguage(this.d.config.home);
        const path = this.d.charterPath === DESKTOP_CHARTER_SOURCE ? charterSource('desktop', lang) : this.d.charterPath;
        const t = await this.d.appServer.threadStart({
          model: model.model, modelProvider: model.provider, approvalPolicy: 'never', ephemeral: true, ...readOnlyThread('desktop', this.d.repos()),
          developerInstructions: readFileSync(path, 'utf8') + languageDirective(lang), dynamicTools: GUI_TOOLS,
        });
        threadId = t.thread.id;
      } catch (e) { this.runs.delete(placeholder); helper.close(); return { ok: false, why: `GUI 线程起不来：${e instanceof Error ? e.message : String(e)}` }; }
      { const s = stopped(); if (s) return bail(s); }
      const t0 = Date.now();
      let resolveRun: (r: Outcome) => void = () => {};
      const finished = new Promise<Outcome>((resolve) => { resolveRun = resolve; });
      const run: Run = { threadId, helper, recipe, ref, steps: 0, log: [], resolve: resolveRun, startedAt: t0, aborted: null, watch: !!opts.watchUser, polling: false };
      this.runs.delete(placeholder);
      this.runs.set(threadId, run);
      handedOff = true;
      const deadline = setTimeout(() => run.resolve({ outcome: 'failed', summary: `超过 ${recipe.timeoutSec} 秒` }), recipe.timeoutSec * 1000);
      const watcher = run.watch ? setInterval(() => { void this.watchUser(run); }, WATCH_MS) : null;
      const cleanup = () => { clearTimeout(deadline); if (watcher) clearInterval(watcher); this.runs.delete(threadId); };
      let outcome: Outcome;
      let check: HelperReply = { ok: false, found: false };
      try {
        this.d.events?.emit('gui', { phase: 'started', ref, app: recipe.appName, task: recipe.task.slice(0, 200), expect: recipe.expect, watchUser: !!opts.watchUser });
        const tree = await helper.call('tree', { depth: 8, max: 300 });
        if (tree.error === USER_ACTIVE) this.abort(run, '用户回来了：键鼠动了');
        let turnId: string | null = null;
        if (!run.aborted) {
          try {
            const r = await this.d.appServer.turnStart({ threadId, input: [{ type: 'text', text: renderTask(recipe, String(tree.tree ?? '')), text_elements: [] }] });
            turnId = r.turn.id;
          } catch (e) { return { ok: false, why: `GUI turn 起不来：${e instanceof Error ? e.message : String(e)}` }; }
        }
        outcome = await finished;
        if (turnId) { try { await this.d.appServer.turnInterrupt(threadId, turnId); } catch { /* 多半已结束 */ } }
        // 后置条件由 daemon 查，不信线程说的。被打断的也查：也许停手前已经做成了
        check = await helper.call('check', { contains: recipe.expect, role: recipe.expectRole ?? undefined }, 15_000);
      } finally {
        cleanup();
        helper.close();
      }
      const secs = Math.round((Date.now() - t0) / 1000);
      const trail = run.log.slice(-12).join('\n');
      const said = outcome.outcome === 'aborted' ? `被打断（${outcome.summary}）` : `线程说 ${outcome.outcome}：${outcome.summary.slice(0, 300)}`;
      this.d.store.appendEpisode({ ts: new Date().toISOString(), kind: 'system', refId: ref, text: `GUI 任务（${recipe.appName}）${check.found ? '后置条件成立' : '后置条件不成立'}，${run.steps} 步 ${secs} 秒，${said}`, meta: { app: recipe.app, steps: run.steps, found: !!check.found, aborted: outcome.outcome === 'aborted' } });
      this.d.log(`[gui] ${recipe.appName}: ${check.found ? 'postcondition met' : 'postcondition NOT met'} after ${run.steps} steps, ${secs}s (${outcome.outcome}: ${outcome.summary.slice(0, 80)})`);
      this.d.events?.emit('gui', { phase: 'result', ref, app: recipe.appName, steps: run.steps, secs, found: !!check.found, outcome: outcome.outcome, summary: outcome.summary.slice(0, 200) });
      if (!check.found) {
        const head = outcome.outcome === 'aborted' ? `${outcome.summary}，停在第 ${run.steps} 步，界面上没出现「${recipe.expect}」` : `界面上没出现「${recipe.expect}」（${run.steps} 步 ${secs} 秒；线程说：${outcome.outcome}，${outcome.summary.slice(0, 200)}）`;
        return { ok: false, why: `${head}${trail ? `。步骤：\n${trail}` : ''}`, ...(outcome.outcome === 'aborted' ? { interrupted: true } : {}) };
      }
      return { ok: true, detail: `${recipe.appName} 里做完了：${outcome.outcome === 'aborted' ? `${outcome.summary}，但停手前已做成` : outcome.summary.slice(0, 300)}（${run.steps} 步 ${secs} 秒）`, undo: null, postcondition: `界面上出现了「${recipe.expect}」（${String(check.role ?? '')} ${String(check.label ?? '')} = ${String(check.value ?? '')}）` };
    } finally {
      if (!handedOff) {
        this.runs.delete(placeholder);
        helper?.close();
      }
    }
  }

  // 停手。紧急停止：先关助手（之后什么都碰不到），不再查后置条件；其他原因（用户回来了、机器睡了）：run 收尾时照查一次再关
  async stopAll(why = '用户紧急停止', hard = why === '用户紧急停止'): Promise<void> {
    this.stopEpoch++;
    this.stopNote = why;
    this.stopHard = hard;
    for (const run of [...this.runs.values()]) {
      if (!run) continue;   // 起步阶段的占位：run() 自己看代数收手
      if (hard) run.helper.kill();
      this.abort(run, why);
    }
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
