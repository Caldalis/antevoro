import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { localClock } from '../shared/time.ts';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { AppServer } from '../codex/appserver.ts';
import type { DynamicToolCallParams } from '../codex/types.ts';
import type { Store } from '../store/repo.ts';
import type { Memory, MemoryIndex } from './memory.ts';
import { WakeTranscript } from './transcript.ts';
import type { Guard, GuardContext } from './guard.ts';
import { modelReady, type AntevoroConfig } from '../shared/config.ts';
import type { Attention } from '../shared/types.ts';
import { CHIEF_TOOL_SPECS, chiefToolsHash, dispatchToolCall } from './tools/index.ts';
import type { ToolContext, HandsPort, InboxPort, WakesPort } from './tools/types.ts';
import { renderDigest, type WakeFlags } from './digest.ts';
import type { MemoryReview } from './memory-review.ts';
import type { Introspection } from './introspection.ts';
import type { RepoSnapshot } from './sources/workspace.ts';
import type { DocScan } from './sources/docs.ts';
import type { GoalReview } from './goals-review.ts';
import type { ActivitySummary, PerceptionSnapshot } from './perception.ts';
import type { Workspace } from './workspace.ts';
import { TokenMeter } from './tokens.ts';
import { readOnlyThread } from './worktree.ts';
import type { WebPort } from './web/index.ts';
import type { LookPort } from './look.ts';
import type { ObservePort } from './observe.ts';
import type { DocsPort, PluginsPort } from './tools/types.ts';
import type { Lang } from '../shared/lang.ts';
import { readLanguage } from '../shared/locale.ts';
import { charterSource, isBundledChiefCharter, languageDirective } from './init.ts';

// 心智（architecture-v3 §5）：一条持久的 app-server 线程，带一套工具（tools/index.ts）。一次唤醒就是一个 turn。
// 醒着时新消息直接递进去；每日整理后换新线程（D51）；线程只是缓存，真相在库里。

export interface ChiefDeps {
  store: Store;
  memory: Memory;
  guard: Guard;
  appServer: AppServer;
  config: AntevoroConfig;
  charterPath: string;
  memoryDir: string;
  workspace: Workspace;
  wakesDir: string;
  hands: HandsPort;
  inbox: InboxPort;
  wakes: WakesPort;
  web?: WebPort;
  look?: LookPort;
  observe?: ObservePort;
  docs?: DocsPort;
  plugins?: PluginsPort;
  log: (line: string) => void;
}

interface ActiveWake {
  wakeId: string;
  turnId: string | null;
  turnOrigins: Map<string, 'user' | 'self'>;   // 每个 turn 是谁驱动的：唤醒本身按 flags 算，醒着时递进来的按那批原因算
  ctx: ToolContext;
  startedAt: number;
  flags: WakeFlags;
  tokens: number;
  lastMessage: string | null;
  sleepUntil: string | null;
  sleepWhy: string | null;
  lastActivityAt: number;           // 最近一次工具调用、token 通知或条目完成，判断卡死用
  lastError: string | null;
  reconnects: number;               // 引擎自上次有进展以来报了几次"连不上、在重试"
  commands: CommandRun[];           // 心智在只读沙箱里自己跑的命令（git log 之类）：回放时对照用
  transcript: WakeTranscript | null;   // 第 0 层：这次唤醒的可核转录（wakes/<id>/transcript.jsonl）
}

export interface CommandRun { command: string; cwd: string; exitCode: number | null; output: string | null }
export const commandRun = (item: Record<string, unknown>): CommandRun => ({ command: String(item.command ?? ''), cwd: String(item.cwd ?? ''), exitCode: (item.exitCode as number | null) ?? null, output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(0, 4000) : null });

export class Chief extends EventEmitter {
  private d: ChiefDeps;
  threadId: string | null = null;
  private lostThreadId: string | null = null;   // systemError 之后那条线程：它后面的错误消息还要记下来
  private active: ActiveWake | null = null;
  private pendingRebuilt = false;
  private lastWakeLang: Lang | null = null;
  private meter = new TokenMeter();

  constructor(deps: ChiefDeps) {
    super();
    this.d = deps;
  }

  get awake(): boolean { return this.active !== null; }

  // 引擎崩了重拉之后换上新的引擎与手：正在进行的那次唤醒的工具上下文也要换，不然它派的手还在找死掉的那个进程
  // （第六轮模拟：杀掉引擎后那次唤醒续上了，它派的手却报 app-server not running，白费一次唤醒重派）
  swap(appServer: AppServer, hands: HandsPort): void {
    this.d.appServer = appServer;
    this.d.hands = hands;
    if (this.active) this.active.ctx.hands = hands;
    this.threadId = null;
  }
  get activeWakeId(): string | null { return this.active?.wakeId ?? null; }

  private lang(): Lang { return readLanguage(this.d.config.home); }

  private charter(lang = this.lang()): string {
    if (existsSync(this.d.charterPath)) {
      const raw = readFileSync(this.d.charterPath, 'utf8');
      if (!isBundledChiefCharter(raw)) return raw + languageDirective(lang);
    }
    return readFileSync(charterSource('chief', lang), 'utf8') + languageDirective(lang);
  }
  private toolsHash(): string { return chiefToolsHash(); }

  private requireModel(): void {
    if (modelReady(this.d.config.models.chief)) return;
    const msg = this.lang() === 'zh'
      ? `模型还没配置：在 设置 → 模型 里填 chief 的模型名和提供方（或写 ${this.d.config.home}/config.toml 的 [models.chief]；提供方在 codex/config.toml 里定义）`
      : `Model not configured: set the chief model and provider in Settings -> Models (or [models.chief] in ${this.d.config.home}/config.toml; define providers in codex/config.toml)`;
    throw new Error(msg);
  }

  // 启动或恢复线程。工具清单变了就换新线程：工具随线程持久化，旧线程不知道新工具。
  async ensureThread(): Promise<void> {
    this.requireModel();
    const lang = this.lang();
    const saved = this.d.store.getChief('thread_id');
    const savedTools = this.d.store.getChief('tools_hash');
    const lost = this.d.store.getChief('thread_lost');
    if (saved && savedTools === this.toolsHash()) {
      try {
        await this.d.appServer.threadResume({ threadId: saved, excludeTurns: true, developerInstructions: this.charter(lang), ...this.perms() });
        this.threadId = saved;
        this.lastWakeLang = lang;
        this.d.log(`[chief] resumed thread ${saved}`);
        return;
      } catch (e) {
        this.d.log(`[chief] resume failed, starting fresh: ${e instanceof Error ? e.message : e}`);
      }
    } else if (saved) {
      this.d.log('[chief] tools changed since the thread was started; rotating');
    }
    await this.startFresh(saved ? 'resume failed or tools changed' : lost ? `thread systemError：${lost.slice(0, 160)}` : this.d.store.lastWakeTs() ? 'thread record missing' : 'first start');
  }

  // 只读沙箱加凭据禁读：心智自己跑 shell 时也读不到 ~/.ssh、各家 CLI 的令牌、secrets/
  private perms() { return readOnlyThread('chief', this.d.workspace.repos().map((r) => r.path)); }

  private async startFresh(why: string): Promise<void> {
    const lang = this.lang();
    const r = await this.d.appServer.threadStart({
      model: this.d.config.models.chief.model, modelProvider: this.d.config.models.chief.provider,
      cwd: this.d.memoryDir, approvalPolicy: 'never', ephemeral: false, ...this.perms(),
      developerInstructions: this.charter(lang), dynamicTools: CHIEF_TOOL_SPECS,
    });
    const previous = this.threadId ?? this.d.store.getChief('thread_lost');
    this.threadId = r.thread.id;
    this.lastWakeLang = lang;
    this.lostThreadId = null;
    this.d.store.setChief('thread_id', r.thread.id);
    this.d.store.setChief('thread_lost', null);
    this.d.store.setChief('tools_hash', this.toolsHash());
    this.d.store.setChief('thread_started_at', new Date().toISOString());
    this.d.store.setChief('rotations', String(Number(this.d.store.getChief('rotations') ?? 0) + (previous ? 1 : 0)));
    this.pendingRebuilt = !!previous || why !== 'first start';
    this.d.store.appendEpisode({ ts: new Date().toISOString(), kind: 'system', refId: r.thread.id, text: `心智线程${previous ? '换新' : '启动'}：${why}`, meta: { previous } });
    this.d.log(`[chief] started thread ${r.thread.id} (${why})`);
  }

  // 一次唤醒。心智醒着就把原因递进当前 turn；否则起新 turn。
  async wake(input: { reasons: string[]; flags: WakeFlags; attention: { state: Attention; idleMinutes: number | null }; guardCtx: GuardContext; terminalAttached: boolean; repos?: RepoSnapshot[]; goalReview?: GoalReview; activity?: ActivitySummary | null; perception?: PerceptionSnapshot | null; memoryReview?: MemoryReview | null; introspection?: Introspection | null; memoryIndex?: MemoryIndex | null; docs?: DocScan | null; pluginLines?: string[]; framing?: string[] }): Promise<string> {
    this.requireModel();
    if (!this.threadId) await this.ensureThread();
    const now = new Date();
    const lang = this.lang();
    const langNotice = this.lastWakeLang && this.lastWakeLang !== lang
      ? (lang === 'zh'
        ? '[用户已将界面语言切换为简体中文，请使用简体中文撰写所有面向用户的内容。]\n\n'
        : '[The user switched the interface language to English. Write all user-facing text in English.]\n\n')
      : '';
    this.lastWakeLang = lang;
    if (this.active) {
      // 醒着时递进来的是用户的话：只有这一轮（这个 turn）算用户主动，同一次唤醒里别的 turn 各按各的来源
      this.active.transcript?.input(input.reasons);
      const hint = input.flags.userInitiated && this.d.guard.values().userTaskAccess === 'open' ? '\n\n用户任务不设限已开：上面有用户主动说的话，这一轮算用户主动，你可以自己判断要不要派不设限的手（dispatch_hand 的 access=open）。只在默认档做不到、而他要的事确实需要时才用。' : '';
      const text = `${langNotice}## 新消息（你醒着时到的，${localClock(now)}）\n${input.reasons.map((r) => `- ${r}`).join('\n')}${input.framing?.length ? `\n\n## 醒来的现场\n${input.framing.join('\n')}` : ''}`;
      const r = await this.d.appServer.turnStart({ threadId: this.threadId!, input: [{ type: 'text', text: text + hint, text_elements: [] }] });
      if (this.active) {
        if (r.turn.id !== this.active.turnId) this.active.turnId = r.turn.id;
        this.active.turnOrigins.set(r.turn.id, input.flags.userInitiated ? 'user' : 'self');
      }
      this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: this.active?.wakeId ?? null, text: `心智醒着时递进去：${input.reasons.join('；')}`, meta: {} });
      return this.active?.wakeId ?? '';
    }
    const wakeId = `wake-${now.getTime().toString(36)}`;
    const flags: WakeFlags = { ...input.flags, rebuilt: this.pendingRebuilt || input.flags.rebuilt };
    this.pendingRebuilt = false;
    const guard = this.d.guard.values();
    this.d.store.insertWake({ id: wakeId, ts: now.toISOString(), reason: input.reasons, urgent: !!flags.urgent, digestHash: '', flags });
    const ctx: ToolContext = {
      store: this.d.store, memory: this.d.memory, guard, wakeId, now: () => new Date(), workspace: this.d.workspace, home: this.d.config.home,
      terminalAttached: input.terminalAttached, vision: this.d.config.models.chief.vision === true, hands: this.d.hands, inbox: this.d.inbox, wakes: this.d.wakes, web: this.d.web, look: this.d.look, observe: this.d.observe, docs: this.d.docs, plugins: this.d.plugins,
      endWake: (until, why) => { if (this.active?.wakeId === wakeId) { this.active.sleepUntil = until; this.active.sleepWhy = why; } },
      toolCallCount: 0, asleep: false,
    };
    // 预取只按醒来的原因里的标签和英文标识符匹配，故意保守：相关记忆对，比多给几条更重要
    const related = input.reasons.length ? this.d.memory.prefetch(input.reasons, 5) : [];
    const digest = renderDigest(this.d.store, { wakeId, now, reasons: input.reasons, flags, attention: input.attention, guardCtx: input.guardCtx, guard, terminalAttached: input.terminalAttached, workspace: this.d.workspace, repos: input.repos, docs: input.docs ?? null, goalReview: input.goalReview, activity: input.activity ?? null, perception: input.perception ?? null, memoryReview: input.memoryReview ?? null, introspection: input.introspection ?? null, memoryIndex: input.memoryIndex ?? null, relatedMemory: related.length ? related : null, plugins: input.pluginLines ?? [], web: this.d.web ? { enabled: this.d.web.config.enabled, used: this.d.web.usedToday(now), cap: this.d.web.config.maxCallsPerDay } : null, look: this.d.look ? this.d.look.enabledKinds() : null, framing: input.framing ?? null });
    const dir = join(this.d.wakesDir, wakeId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'digest.md'), digest);
    const transcript = new WakeTranscript(this.d.wakesDir, wakeId);
    transcript.start({ reasons: input.reasons, flags: flags as unknown as Record<string, unknown> });
    this.active = { wakeId, turnId: null, turnOrigins: new Map(), ctx, startedAt: now.getTime(), flags, tokens: 0, lastMessage: null, sleepUntil: null, sleepWhy: null, lastActivityAt: now.getTime(), lastError: null, reconnects: 0, commands: [], transcript };
    try {
      const r = await this.d.appServer.turnStart({ threadId: this.threadId!, input: [{ type: 'text', text: langNotice + digest, text_elements: [] }], ...(this.d.config.models.chief.effort ? { effort: this.d.config.models.chief.effort } : {}) });
      this.active.turnId = r.turn.id;
      this.active.turnOrigins.set(r.turn.id, flags.userInitiated ? 'user' : 'self');
      this.d.store.setWakeTurn(wakeId, this.threadId!, r.turn.id, this.toolsHash());
      this.d.log(`[chief] wake ${wakeId} turn ${r.turn.id}: ${input.reasons.join('；').slice(0, 120)}`);
      this.emit('started', { wakeId, reasons: input.reasons, flags });
    } catch (e) {
      this.finish('error', `turn/start 失败：${e instanceof Error ? e.message : e}`);
      throw e;
    }
    return wakeId;
  }

  // ---- app-server 事件 ----

  async onToolCall(params: DynamicToolCallParams) {
    if (params.threadId !== this.threadId) return null;
    if (!this.active) {
      return { contentItems: [{ type: 'inputText' as const, text: JSON.stringify({ ok: false, rejected: '没有进行中的唤醒' }) }], success: true };
    }
    this.active.lastActivityAt = Date.now();
    // 这个工具调用跑在哪个 turn 上由引擎给：唤醒里的 turn 各算各的来源，工具自己声明不了
    this.active.ctx.turnId = params.turnId;
    this.active.ctx.turnOrigin = this.active.turnOrigins.get(params.turnId) ?? 'self';
    const response = await dispatchToolCall(params, this.active.ctx);
    try {
      const item = response.contentItems.find((x) => x.type === 'inputText');
      const text = item && item.type === 'inputText' ? item.text : '';
      let outcome = 'accepted';
      try { const parsed = JSON.parse(text) as { ok?: boolean }; if (parsed.ok === false) outcome = 'rejected'; } catch { /* 非 JSON 就按 accepted */ }
      this.active.transcript?.tool(params.tool, params.arguments ?? null, outcome, text);
    } catch { /* 转录不能影响唤醒 */ }
    return response;
  }

  onNotification(method: string, params: any): void {
    if (this.lostThreadId && params?.threadId === this.lostThreadId) {
      const msg = params?.error?.message ?? params?.turn?.error?.message;
      if (msg) { this.d.log(`[chief] lost thread ${method}: ${String(msg).slice(0, 300)}`); this.d.store.setChief('thread_lost', `${new Date().toISOString()} ${String(msg)}`.slice(0, 400)); }
      return;
    }
    if (!this.threadId || params?.threadId !== this.threadId) return;
    if (this.active && (method === 'item/completed' || method === 'item/started' || method === 'thread/tokenUsage/updated')) { this.active.lastActivityAt = Date.now(); this.active.reconnects = 0; }
    if (method === 'error' || method === 'warning') {
      const msg = params?.error?.message ?? params?.message ?? JSON.stringify(params).slice(0, 200);
      this.d.log(`[chief] ${method}: ${msg}${params?.willRetry ? '（codex 会重试）' : ''}`);
      if (method === 'error' && this.active) this.active.lastError = String(msg).slice(0, 300);
      // 引擎连不上模型、自己在重试：第一次告诉等着的人，连着几次由身体判断要不要提前打断
      if (method === 'error' && params?.willRetry && this.active && ++this.active.reconnects === 1) this.emit('trouble', { wakeId: this.active.wakeId, message: String(msg).slice(0, 200) });
    }
    if (method === 'item/completed' && params.item?.type === 'agentMessage' && this.active) {
      this.active.lastMessage = params.item.text;
      if (typeof params.item.text === 'string' && params.item.text.trim()) this.active.transcript?.assistant(params.item.text);
    }
    if (method === 'item/completed' && params.item?.type === 'commandExecution' && this.active) {
      const run = commandRun(params.item);
      this.active.commands.push(run);
      this.active.transcript?.command(run);
    }
    if (method === 'thread/tokenUsage/updated') {
      const n = this.meter.delta(params);
      if (n > 0) {
        this.d.store.insertLedgerEntry(new Date().toISOString(), 'tokens', null, n, `chief:${params.turnId}`);
        if (this.active) this.active.tokens += n;
      }
    }
    if (method === 'turn/completed') {
      const status = params.turn?.status;
      const err = params.turn?.error?.message;
      if (status === 'completed') this.finish(this.active?.ctx.asleep ? 'sleep' : 'no_sleep', this.active?.ctx.asleep ? `sleep：${this.active.sleepWhy ?? ''}` : '没调 sleep 就结束了');
      else this.finish('error', `turn ${status}${err ? `：${err}` : ''}${this.active?.lastError ? `；最后的错误：${this.active.lastError}` : ''}`);
    }
    // 线程坏了（2026-10-30 实测：网关把自己返回过的 content:null 的 reasoning 条目当非法输入，整条线程从此每次 400）：
    // 线程只是缓存，真相在库里。立刻换新线程，摘要标 rebuilt；这次唤醒按出错收尾，它带着的原因由身体放回队里几秒后补（D74）
    if (method === 'thread/status/changed' && params.status?.type === 'systemError') {
      const a = this.active;
      this.d.log(`[chief] thread systemError; rebuilding${a?.lastError ? `: ${a.lastError.slice(0, 160)}` : ''}`);
      this.lostThreadId = this.threadId;
      this.threadId = null;
      this.pendingRebuilt = true;
      this.d.store.setChief('thread_id', null);
      this.d.store.setChief('thread_lost', `${new Date().toISOString()} ${a?.lastError ?? 'systemError'}`.slice(0, 400));
      if (a) this.finish('error', `线程 systemError${a.lastError ? `：${a.lastError.slice(0, 200)}` : ''}`);
    }
  }

  private finish(endedWith: 'sleep' | 'no_sleep' | 'error', outcome: string): void {
    const a = this.active;
    if (!a) return;
    this.active = null;
    const now = new Date();
    a.transcript?.end(endedWith, outcome);
    this.d.store.finishWake(a.wakeId, {
      selfNote: a.lastMessage?.slice(0, 2000) ?? null, tokens: a.tokens, durationMs: now.getTime() - a.startedAt, outcome,
      toolCallCount: a.ctx.toolCallCount, endedWith, sleepUntil: a.sleepUntil,
    });
    this.d.store.insertLedgerEntry(now.toISOString(), 'wake', null, 1, a.wakeId);
    const calls = this.d.store.listToolCalls(a.wakeId);
    this.d.store.appendEpisode({
      ts: now.toISOString(), kind: 'wake', refId: a.wakeId,
      text: `唤醒 ${a.wakeId}（${Object.entries(a.flags).filter(([, v]) => v).map(([k]) => k).join(',') || '常规'}）：${calls.map((c) => c.tool).join('、') || '没调工具'}；${outcome}${a.lastMessage ? `。留言：${a.lastMessage.slice(0, 300)}` : ''}`,
      meta: { endedWith, toolCallCount: calls.length, tokens: a.tokens },
    });
    try {
      writeFileSync(join(this.d.wakesDir, a.wakeId, 'tool-calls.jsonl'), calls.map((c) => JSON.stringify(c)).join('\n') + '\n');
      if (a.commands.length) writeFileSync(join(this.d.wakesDir, a.wakeId, 'commands.jsonl'), a.commands.map((c) => JSON.stringify(c)).join('\n') + '\n');
    } catch { /* 目录可能没建 */ }
    if (a.sleepUntil && a.sleepWhy) {
      // 这次唤醒里已经约过同一时刻（前后一分钟内）就不再写一条
      const untilMs = new Date(a.sleepUntil).getTime();
      const dup = this.d.store.listTriggers({ state: 'active' }).some((t) => t.by === 'chief' && 'at' in t.when && Math.abs(new Date(t.when.at).getTime() - untilMs) < 60_000);
      if (!dup) {
        const r = this.d.wakes.schedule({ when: { at: a.sleepUntil }, why: `sleep until：${a.sleepWhy}`, goalId: null, expiresAt: null, maxFires: 1, cooldownMs: null });
        if (!r.ok) this.d.log(`[chief] sleep until 没写成触发器：${r.rejected}`);
      }
    }
    this.d.memory.ackUserEdits();
    this.d.memory.renderViews(now);
    this.d.log(`[chief] wake ${a.wakeId} finished: ${endedWith}, ${calls.length} tool calls, ${a.tokens} tokens, ${Math.round((now.getTime() - a.startedAt) / 1000)}s`);
    this.emit('finished', { wakeId: a.wakeId, flags: a.flags, endedWith });
    if (a.flags.consolidation && this.d.config.chief.rotate === 'daily' && endedWith !== 'error') {
      void this.rotate('每日整理后换新（D51）');
    }
  }

  async rotate(why: string): Promise<void> {
    if (this.active) { this.d.log('[chief] rotate skipped: awake'); return; }
    try { await this.startFresh(why); } catch (e) { this.d.log(`[chief] rotate failed: ${e instanceof Error ? e.message : e}`); }
  }

  async interrupt(why: string): Promise<void> {
    if (!this.active?.turnId || !this.threadId) return;
    this.d.log(`[chief] interrupting wake ${this.active.wakeId}: ${why}`);
    this.active.lastError = `被打断：${why}`;
    try { await this.d.appServer.turnInterrupt(this.threadId, this.active.turnId); } catch { /* 可能已结束 */ }
  }

  // 机器睡了一觉：睡着的时间不算心智的超时与卡死（2026-10-31 实测：整理在 03:39 起跑，Mac 22:53 就睡了，7 次都被看门狗按"8 分钟没进展"打断）
  excuseSleep(asleepMs: number): void {
    if (!this.active || asleepMs <= 0) return;
    this.active.startedAt += asleepMs;
    this.active.lastActivityAt = Date.now();
  }

  // 引擎此刻是不是在重连模型（有的话是它最后报的那句），连着报了几次
  get trouble(): string | null { return this.active && this.active.reconnects > 0 ? this.active.lastError : null; }
  get reconnects(): number { return this.active?.reconnects ?? 0; }

  // 唤醒跑太久、或太久没有任何进展（模型没响应、网关挂了），都由 tick 打断
  overrunMs(): number | null { return this.active ? Date.now() - this.active.startedAt : null; }
  stalledMs(): number | null { return this.active ? Date.now() - this.active.lastActivityAt : null; }
  // 卡死上限按唤醒类型：整理要 recall 全量记忆，预填充长且安静；冷启动要读完工作区
  stallLimitMs(base: number, consolidation: number): number {
    if (!this.active) return base;
    if (this.active.flags.consolidation) return consolidation;
    if (this.active.flags.bootstrap) return Math.round((base + consolidation) / 2);
    return base;
  }

  static charterExists(path: string): boolean { return existsSync(path); }
}
