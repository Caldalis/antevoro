import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppServer } from '../../codex/appserver.ts';
import type { DynamicToolCallParams } from '../../codex/types.ts';
import type { Store } from '../../store/repo.ts';
import type { Memory } from '../memory.ts';
import type { Guard } from '../guard.ts';
import type { AntevoroConfig } from '../../shared/config.ts';
import type { ToolCallRecord } from '../../shared/types.ts';
import { commandRun, type CommandRun } from '../chief.ts';
import { CHIEF_TOOL_SPECS, chiefToolsHash, gateToolCall, normalizeToolArgs, validateToolArgs, countsTowardCap } from '../tools/index.ts';
import { TokenMeter } from '../tokens.ts';
import { readOnlyThread } from '../worktree.ts';
import { DryRun, type AnswerFrom } from './dryrun.ts';
import { compareCalls, asCallLike, type CallLike, type Comparison } from './compare.ts';
import { renderReplay } from './report.ts';

export { renderReplay, listReplays } from './report.ts';

// 回放（architecture-v3 §11）：同一份态势摘要、同一套工具、一条临时线程重跑心智；工具不执行，daemon 从记录应答。
// 临时线程默认从原线程在那次唤醒的 turn 之前分叉（thread/fork）：前文一致，工具跟着线程走，章程可换。记不到 turn 的旧唤醒、或要 --fresh，才起新线程。
// 用来调章程（换一份章程再跑）、换模型、查漂移（同一份摘要隔些日子再跑，看它还会不会做同样的决定）。
// 回放不进 wakes 表、不进经历：心智不该知道自己被回放过。token 记在账本上（ref replay:），那是真花的钱。
// 心智的工作目录是记忆目录，它会自己 cat world.md、known.md：回放给它一份按原唤醒那一刻渲染的视图（wakes/<wakeId>/memory-asof/），不是现在的。

export interface ReplayDeps {
  appServer: Pick<AppServer, 'threadStart' | 'threadFork' | 'turnStart' | 'turnInterrupt'>;
  store: Store;
  memory: Memory;
  guard: Guard;
  config: AntevoroConfig;
  charterPath: string;
  memoryDir: string;
  wakesDir: string;
  log: (line: string) => void;
  repos?: () => string[];
}

export type ReplaySeed = 'fork' | 'fresh';
export interface ReplayInput { wakeId: string; charterPath?: string | null; model?: string | null; seed?: ReplaySeed | null }

export interface ReplayCall extends CallLike { ts: string; from: AnswerFrom | 'gate'; result: unknown }
export interface ReplayReport {
  wakeId: string;
  ts: string;
  model: string;
  charter: string;            // 用的哪份章程
  threadId: string;
  seed: ReplaySeed;           // fork：从原线程在这次唤醒之前分叉；fresh：新线程
  seedNote: string | null;    // 想分叉但没成的原因
  durationMs: number;
  tokens: number;
  endedWith: 'sleep' | 'no_sleep' | 'error';
  outcome: string;
  lastMessage: string | null;
  context: { priorWakesInThread: number | null; midWakeMessages: number };   // 原唤醒有而回放没有的上下文
  commands: { original: CommandRun[] | null; replay: CommandRun[] };         // 心智在只读沙箱里自己跑的命令：回放看到的是现在的仓库，不是当时的
  answers: Record<AnswerFrom, number>;
  original: CallLike[];
  calls: ReplayCall[];
  comparison: Comparison;
}
export type ReplayResult = { ok: true; report: ReplayReport; path: string } | { ok: false; why: string };

const TIMEOUT_MS = 20 * 60_000;

interface Active {
  threadId: string;
  turnId: string | null;
  wakeId: string;
  dry: DryRun;
  ctx: { asleep: boolean; toolCallCount: number; guard: { maxToolCallsPerWake: number } };
  calls: ReplayCall[];
  commands: CommandRun[];
  tokens: number;
  lastMessage: string | null;
  lastError: string | null;
  done: (r: { endedWith: ReplayReport['endedWith']; outcome: string }) => void;
}

export class Replay {
  private d: ReplayDeps;
  private running: string | null = null;   // 从受理到收尾都占着：起线程要等，等的时候不能再放一个进来
  private active: Active | null = null;
  private meter = new TokenMeter();

  constructor(deps: ReplayDeps) { this.d = deps; }

  swap(appServer: ReplayDeps['appServer']): void {
    this.d.appServer = appServer;
    // 引擎重启后旧临时回放线程已消失，立刻中止活跃回放避免锁死 20 分钟
    if (this.active) {
      this.meter.forget(this.active.threadId);
      this.active.done({ endedWith: 'error', outcome: 'app-server 重启，回放中断' });
    }
  }
  get busy(): boolean { return this.running !== null; }

  async run(input: ReplayInput): Promise<ReplayResult> {
    if (this.running) return { ok: false, why: `正在回放 ${this.running}，一次只跑一个` };
    this.running = input.wakeId;
    try { return await this.replayWake(input); } finally { this.running = null; this.active = null; }
  }

  private async replayWake(input: ReplayInput): Promise<ReplayResult> {
    const wake = this.d.store.getWake(input.wakeId);
    if (!wake) return { ok: false, why: `没有唤醒 ${input.wakeId}` };
    const digestPath = join(this.d.wakesDir, wake.id, 'digest.md');
    if (!existsSync(digestPath)) return { ok: false, why: `${wake.id} 没有留下态势摘要（${digestPath}），回放不了` };
    const charterPath = input.charterPath || this.d.charterPath;
    if (!existsSync(charterPath)) return { ok: false, why: `章程 ${charterPath} 不存在` };
    const recorded = this.d.store.listToolCalls(wake.id);
    const digest = readFileSync(digestPath, 'utf8');
    const model = input.model || this.d.config.models.chief.model;
    const charter = readFileSync(charterPath, 'utf8');
    const t0 = Date.now();
    const cwd = this.asOfMemoryDir(wake, charter);
    const guard = this.d.guard.values(), repos = this.d.repos?.() ?? [];
    const common = { model, modelProvider: this.d.config.models.chief.provider, cwd, approvalPolicy: 'never' as const, ephemeral: true, developerInstructions: charter, ...readOnlyThread('replay', repos) };
    let threadId: string | null = null;
    let seed: ReplaySeed = 'fresh';
    let seedNote: string | null = null;
    if (input.seed !== 'fresh') {
      if (!wake.threadId || !wake.turnId) seedNote = '这次唤醒没记下 turn（旧库），只能起新线程';
      else {
        if (wake.toolsHash && wake.toolsHash !== chiefToolsHash()) seedNote = '分叉带的是那次唤醒时的工具清单，和现在不同：之后加的工具它没有';
        else if (!wake.toolsHash) seedNote = '那次唤醒没记工具清单（旧库）；分叉带的是当时的';
        try {
          const t = await this.d.appServer.threadFork({ ...common, threadId: wake.threadId, beforeTurnId: wake.turnId, excludeTurns: true });
          threadId = t.thread.id; seed = 'fork';
        } catch (e) {
          seedNote = `分叉失败，改用新线程：${e instanceof Error ? e.message : String(e)}`;
        }
      }
    }
    if (!threadId) {
      try {
        const t = await this.d.appServer.threadStart({ ...common, dynamicTools: CHIEF_TOOL_SPECS });
        threadId = t.thread.id;
      } catch (e) {
        return { ok: false, why: `回放线程起不来：${e instanceof Error ? e.message : String(e)}` };
      }
    }
    const { promise: finished, resolve: done } = Promise.withResolvers<{ endedWith: ReplayReport['endedWith']; outcome: string }>();
    const a: Active = {
      threadId, turnId: null, wakeId: wake.id, dry: new DryRun(recorded, this.d.store, this.d.memory, wake, { guard, repos }),
      ctx: { asleep: false, toolCallCount: 0, guard }, calls: [], commands: [], tokens: 0, lastMessage: null, lastError: null, done,
    };
    this.active = a;
    const timer = setTimeout(() => {
      this.d.log(`[replay] ${wake.id} timed out after ${TIMEOUT_MS / 60_000} min; interrupting`);
      void this.d.appServer.turnInterrupt(a.threadId, a.turnId ?? '').catch(() => undefined);
      done({ endedWith: 'error', outcome: `回放 ${TIMEOUT_MS / 60_000} 分钟没结束，打断了` });
    }, TIMEOUT_MS);
    try {
      const r = await this.d.appServer.turnStart({ threadId, input: [{ type: 'text', text: digest, text_elements: [] }], ...(this.d.config.models.chief.effort ? { effort: this.d.config.models.chief.effort } : {}) });
      a.turnId = r.turn.id;
    } catch (e) {
      clearTimeout(timer);
      return { ok: false, why: `回放 turn 起不来：${e instanceof Error ? e.message : String(e)}` };
    }
    this.d.log(`[replay] ${wake.id} on ${seed === 'fork' ? 'forked' : 'fresh'} thread ${threadId}, model ${model}, charter ${charterPath}${seedNote ? `; ${seedNote}` : ''}`);
    const end = await finished;
    clearTimeout(timer);
    this.meter.forget(threadId);
    const now = new Date();
    if (a.tokens > 0) this.d.store.insertLedgerEntry(now.toISOString(), 'tokens', null, a.tokens, `replay:${wake.id}`);
    const report: ReplayReport = {
      wakeId: wake.id, ts: now.toISOString(), model, charter: charterPath, threadId, seed, seedNote, durationMs: now.getTime() - t0, tokens: a.tokens,
      endedWith: end.endedWith, outcome: end.outcome, lastMessage: a.lastMessage?.slice(0, 2000) ?? null,
      context: this.contextOf(wake), commands: { original: readCommands(join(this.d.wakesDir, wake.id, 'commands.jsonl')), replay: a.commands }, answers: { ...a.dry.counts },
      original: recorded.map(asCallLike), calls: a.calls, comparison: compareCalls(recorded.map(asCallLike), a.calls),
    };
    const path = this.save(report);
    this.d.log(`[replay] ${wake.id} ${end.endedWith}: ${report.comparison.verdict}；${a.calls.length} 次调用（记录 ${report.answers.record}、现读 ${report.answers.live}、合成 ${report.answers.synth}），${a.tokens} token，${Math.round(report.durationMs / 1000)}s`);
    return { ok: true, report, path };
  }

  // 当时的记忆视图：world.md、known.md 按原唤醒那一刻渲染，章程是这次用的那份
  private asOfMemoryDir(wake: { id: string; ts: string }, charter: string): string {
    const dir = join(this.d.wakesDir, wake.id, 'memory-asof');
    mkdirSync(dir, { recursive: true });
    const views = this.d.memory.renderViewsAsOf(new Date(wake.ts));
    for (const [f, text] of Object.entries(views)) {
      const p = join(dir, f);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
    writeFileSync(join(dir, 'charter.md'), charter);
    return dir;
  }

  // 原唤醒在持久线程里有多少前文，是回放的新线程没有的；醒着时递进去的消息也只有原唤醒收到了
  private contextOf(wake: { id: string; ts: string; threadId: string | null }): ReplayReport['context'] {
    let priorWakesInThread: number | null = null;
    if (wake.threadId) priorWakesInThread = this.d.store.listWakes(100_000).filter((w) => w.threadId === wake.threadId && w.ts < wake.ts).length;
    else {
      const rotation = this.d.store.listEpisodes({ until: wake.ts, kinds: ['system'], limit: 5000 }).find((e) => /^心智线程(换新|启动)/.test(e.text)) ?? null;
      priorWakesInThread = rotation ? this.d.store.listWakes(100_000).filter((w) => w.ts >= rotation.ts && w.ts < wake.ts).length : null;
    }
    const midWakeMessages = this.d.store.listEpisodes({ since: wake.ts, kinds: ['system'], limit: 5000 }).filter((e) => e.refId === wake.id && e.text.startsWith('心智醒着时递进去')).length;
    return { priorWakesInThread, midWakeMessages };
  }

  // ---- app-server 事件 ----

  onToolCall(p: DynamicToolCallParams): { contentItems: Array<{ type: 'inputText'; text: string }>; success: boolean } | null {
    const a = this.active;
    if (!a || p.threadId !== a.threadId) return null;
    const args = normalizeToolArgs(p.tool, (p.arguments ?? {}) as Record<string, unknown>);
    const gated = gateToolCall(p.tool, a.ctx) ?? validateToolArgs(p.tool, args);
    let result: unknown, from: ReplayCall['from'];
    if (gated) { result = { ok: false, rejected: gated }; from = 'gate'; }
    else {
      const ans = a.dry.answer(p.tool, args);
      result = ans.result; from = ans.from;
      if (p.tool === 'sleep' && (ans.result as { ok: boolean }).ok) a.ctx.asleep = true;
    }
    if (countsTowardCap(p.tool)) a.ctx.toolCallCount++;
    const ok = (result as { ok?: boolean }).ok !== false;
    a.calls.push({ ts: new Date().toISOString(), tool: p.tool, args, outcome: ok ? 'accepted' : 'rejected', from, result });
    return { contentItems: [{ type: 'inputText', text: JSON.stringify(result) }], success: true };
  }

  onNotification(method: string, params: any): void {
    const a = this.active;
    if (!a || params?.threadId !== a.threadId) return;
    if (method === 'item/completed' && params.item?.type === 'agentMessage') a.lastMessage = params.item.text;
    if (method === 'item/completed' && params.item?.type === 'commandExecution') a.commands.push(commandRun(params.item));
    if (method === 'error') a.lastError = String(params?.error?.message ?? params?.message ?? '').slice(0, 300);
    if (method === 'thread/tokenUsage/updated') a.tokens += this.meter.delta(params);
    if (method === 'turn/completed') {
      const status = params.turn?.status;
      if (status === 'completed') a.done(a.ctx.asleep ? { endedWith: 'sleep', outcome: 'sleep' } : { endedWith: 'no_sleep', outcome: '没调 sleep 就结束了' });
      else a.done({ endedWith: 'error', outcome: `turn ${status}${params.turn?.error?.message ? `：${params.turn.error.message}` : ''}${a.lastError ? `；最后的错误：${a.lastError}` : ''}` });
      this.meter.forget(a.threadId);
    }
    if (method === 'thread/status/changed' && params.status?.type === 'systemError') a.done({ endedWith: 'error', outcome: '线程 systemError' });
  }

  private save(r: ReplayReport): string {
    const dir = join(this.d.wakesDir, r.wakeId);
    mkdirSync(dir, { recursive: true });
    const stem = `replay-${r.ts.replace(/[-:.Z]/g, '')}`;
    writeFileSync(join(dir, `${stem}.json`), JSON.stringify(r, null, 2));
    writeFileSync(join(dir, `${stem}.md`), renderReplay(r));
    return join(dir, `${stem}.md`);
  }
}

function readCommands(path: string): CommandRun[] | null {
  if (!existsSync(path)) return null;
  const out: CommandRun[] = [];
  for (const l of readFileSync(path, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l) as CommandRun); } catch { /* 忽略损坏行 */ }
  }
  return out;
}
