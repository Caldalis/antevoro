import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { localTime, humanMs } from '../shared/time.ts';
import { join } from 'node:path';
import { Store } from '../store/repo.ts';
import { AppServer } from '../codex/appserver.ts';
import { SignalBus } from './bus.ts';
import { Guard, startOfLocalDay } from './guard.ts';
import { Memory } from './memory.ts';
import { Inbox } from './inbox.ts';
import { Chief } from './chief.ts';
import { HandManager } from './hands.ts';
import { WorktreeManager } from './worktree.ts';
import { CopyManager } from './copydir.ts';
import { matchTriggers, coalesce, TriggerPort, parseDuration, type TriggerMatch, type TriggerEvalCtx } from './triggers.ts';
import { runTriggerScript } from './trigger-script.ts';
import { matchBuiltinWakes, HEARTBEAT, isBuiltin } from './wakes.ts';
import { deriveAttention, hidIdleSeconds } from './attention.ts';
import { applyReactions, applyUndo, applyGoalPatch, applyGuardSet, applyConfirm, landItem, landConfirmed, addUserGoal } from './reactions.ts';
import { Events } from './events.ts';
import { Takeover } from './takeover.ts';
import { buildSnapshot } from './snapshot.ts';
import { codexShellRunner, larkCliRunner, type Executors } from './landing/index.ts';
import { Adversary } from './adversary.ts';
import { Replay } from './replay/index.ts';
import { Outage } from './outage.ts';
import { Perception } from './perception.ts';
import { SidecarManager } from './sidecar.ts';
import { Reachability, gatewayHostFrom } from './reachability.ts';
import { isDarkWake, displayHeldAwake } from './power.ts';
import { setHandNetworkPolicy } from '../codex/permissions.ts';
import { loadSecrets } from './secrets.ts';
import { SpoolSource, repliesDir, writeAtomic, parseRequest, parseSignal, type SpoolRequest, type SpoolSignal } from './sources/spool.ts';
import { SocketServer } from './socket.ts';
import { WorkspaceSources } from './sources/workspace.ts';
import { LarkSources } from './sources/lark.ts';
import { Workspace } from './workspace.ts';
import { NudgeDeliverer } from './nudge.ts';
import { reviewGoals } from './goals-review.ts';
import { reviewMemory } from './memory-review.ts';
import { readHalt, halt, resume, type HaltState } from './halt.ts';
import { introspect } from './introspection.ts';
import { ensureStoreDefaults, syncConsolidationTrigger, BOOTSTRAP_TRIGGER_ID, CONSOLIDATION_TRIGGER_ID, HAND_CHARTER_SOURCE, ADVERSARY_CHARTER_SOURCE, DESKTOP_CHARTER_SOURCE } from './init.ts';
import { GuiAgent } from './desktop.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import type { Signal, Attention } from '../shared/types.ts';

interface PendingBatch { deliver: string; triggers: string[]; reasons: string[]; urgent: boolean; alreadyFired?: boolean; why?: string }

// 时钟（architecture-v3 §4）：身体。心跳、信号、守卫、工具执行、持久化、落地、恢复。永不调模型。

const SPOOL_POLL_MS = 2000;
const TICK_MS = 30_000;
const CHIEF_OVERRUN_MS = 30 * 60_000;
const CHIEF_STALL_MS = 8 * 60_000;        // 这么久没有任何工具调用或 token 进账，当作模型没响应
const CHIEF_STALL_CONSOLIDATION_MS = 20 * 60_000;   // 整理要读全量记忆，预填充本身就可能七八分钟没有事件（11-14/15 六次被按 8 分钟打断）
const CONSOLIDATION_RETRY_MS = 10 * 60_000;
const RETURN_AFTER_MS = 10 * 60_000;      // 离开至少这么久再回来才算"回来了"（和 away 的判定一致）
const SLEEP_GAP_MS = 3 * 60_000;          // 两拍之间隔了这么久，中间就是睡着了（感知助手不报暗醒，sysctl 只记最后一段）
const DARK_WAKE_MAX_MS = 15 * 60_000;     // 维护醒最多几分钟；一直"暗"着多半是没接显示器的机器，照常跑
const BACKUP_KEEP = 14;

export interface DaemonOptions { config: AntevoroConfig; workspaceRoots: string[]; log?: (line: string) => void }

export class Daemon {
  private cfg: AntevoroConfig;
  private home: string;
  private workspace: Workspace;
  private log: (line: string) => void;
  private store: Store;
  private bus = new SignalBus();
  private guard: Guard;
  private memory: Memory;
  private inbox: Inbox;
  private worktrees: WorktreeManager;
  private copies: CopyManager;
  private sidecars: SidecarManager;
  private perception: Perception;
  private gateway: Reachability | null;
  private lastWakeFromSleep = 0;
  private lastTickAt = Date.now();                  // 上一拍真正跑过的时刻；暗醒的拍不算
  private darkSince = 0;                            // 这一段连续暗醒从何时起；中间睡过（拍间隔超过 3 分钟）就重新数
  private lastDarkAt = 0;
  private appServer!: AppServer;
  private chief!: Chief;
  private hands!: HandManager;
  private adversary!: Adversary;
  private replay!: Replay;
  private gui!: GuiAgent;
  private takeover!: Takeover;
  private guiWatchUser = false;                     // 这次 agent 落地是用户离开时跑的：盯人，回来就停
  private events = new Events();
  private lastInboxPush = '';
  private executors!: Executors;
  private triggers: TriggerPort;
  private spool: SpoolSource;
  private socket: SocketServer;
  private sources: WorkspaceSources;
  private lark: LarkSources;
  private tickTimer: NodeJS.Timeout | null = null;
  private spoolTimer: NodeJS.Timeout | null = null;
  private memWatcher: FSWatcher | null = null;
  private deferredUntil = 0;
  private deferred: PendingBatch[] = [];   // 被守卫推迟的唤醒原因，窗口过了合并成一次再试
  private restarting = false;
  private outage = new Outage();
  private stopped = false;
  private halt: HaltState | null = null;            // 紧急停止（antevoro stop）：库里的状态在内存里的缓存
  private awaySince: number | null = null;          // 注意状态进入 away 的时刻：回来时算离开了多久
  private haltNotedAt = 0;
  private triggerEdges = new Map<string, boolean>();     // state/script 触发器的上一次求值：边沿触发
  private scriptRuns = new Map<string, { at: number; result: { fire: boolean; salience: 0 | 1 | 2 | 3; note: string } | null }>();
  private scriptRunning = new Set<string>();
  private attentionCache: { state: Attention; idleMinutes: number | null } = { state: 'away', idleMinutes: null };

  constructor(opts: DaemonOptions) {
    this.cfg = opts.config;
    this.home = opts.config.home;
    this.workspace = new Workspace(opts.workspaceRoots);
    this.log = opts.log ?? ((l) => console.log(l));
    setHandNetworkPolicy({ proxy: this.cfg.hands.networkProxy, unixSockets: this.cfg.hands.allowUnixSockets });
    this.store = new Store(join(this.home, 'store.sqlite'));
    this.guard = new Guard(this.store, this.cfg.guard);
    this.memory = new Memory(this.store, join(this.home, 'memory'));
    this.worktrees = new WorktreeManager(join(this.home, 'worktrees'), () => this.workspace.repos().map((r) => r.path));
    this.copies = new CopyManager(join(this.home, 'copies'), () => this.workspace.repos().map((r) => r.path));
    this.sidecars = new SidecarManager(join(this.home, 'sidecars'), () => this.workspace.repos().map((r) => r.path));
    this.perception = new Perception({ home: this.home, config: this.cfg.perception, store: this.store, bus: this.bus, log: this.log, onWake: (ms) => this.onSystemWake(ms, '感知'), events: this.events });
    const host = gatewayHostFrom(join(this.home, 'codex', 'config.toml'));
    this.gateway = host ? new Reachability(host) : null;
    const nudger = new NudgeDeliverer({ store: this.store, config: this.cfg.nudge, log: this.log });
    this.executors = { shell: codexShellRunner(join(this.home, 'codex'), () => this.workspace.repos().map((r) => r.path)), lark: larkCliRunner() };
    this.inbox = new Inbox({
      store: this.store, guard: this.guard, attention: () => this.attentionCache.state, workspace: this.workspace, stateDir: join(this.home, 'state'), allowedHosts: this.cfg.landing.allowedHosts, log: this.log,
      snapshotRoot: join(this.home, 'snapshots'), lark: larkCliRunner(), discardHand: (id, why) => this.hands?.discard(id, why), nudger, adversary: null, autoLand: (item, now) => landItem(this.reactionDeps(), item, now),
      halted: () => this.halt !== null, allowedApps: this.cfg.landing.allowedApps, accessibility: () => this.perception.snapshot().accessibility,
      onChange: () => this.pushInbox(),
    });
    this.triggers = new TriggerPort(this.store, () => this.guard.values(), () => new Date(), this.home);
    this.spool = new SpoolSource(join(this.home, 'spool'), this.bus, (r) => { void this.handleRequest(r).then((reply) => writeAtomic(join(repliesDir(join(this.home, 'spool')), `${r.id}.json`), JSON.stringify(reply))); });
    this.socket = new SocketServer({ home: this.home, log: this.log, parseRequest, parseSignal, onRequest: (r) => this.handleRequest(r), onSignal: (s) => this.acceptSignal(s), events: this.events, status: () => this.snapshot() });
    this.sources = new WorkspaceSources(this.workspace, this.bus, this.log);
    this.lark = new LarkSources({ home: this.home, config: this.cfg.lark, store: this.store, bus: this.bus, log: this.log });
  }

  async start(): Promise<void> {
    this.log(`[daemon] starting; workspace ${this.workspace.describe()}; repos ${this.workspace.repos().map((r) => r.name).join(', ') || '(none)'}`);
    const { firstRun } = ensureStoreDefaults(this.store, this.guard, new Date());
    this.halt = readHalt(this.store);
    if (this.halt) this.log(`[daemon] HALTED since ${this.halt.at}: ${this.halt.why}（antevoro resume 解除）`);
    this.closeUnfinishedWakes();
    await this.startAppServer();
    this.chief = new Chief({
      store: this.store, memory: this.memory, guard: this.guard, appServer: this.appServer, config: this.cfg,
      charterPath: join(this.home, 'memory', 'charter.md'), memoryDir: join(this.home, 'memory'), workspace: this.workspace,
      wakesDir: join(this.home, 'wakes'), hands: this.hands, inbox: this.inbox, wakes: this.triggers, log: this.log,
    });
    this.chief.on('started', (e: { wakeId: string; reasons: string[]; flags: Record<string, boolean | undefined> }) => this.events.emit('wake', { phase: 'started', wakeId: e.wakeId, reasons: e.reasons, flags: e.flags }));
    this.chief.on('finished', (e: { wakeId: string; flags: { consolidation?: boolean }; endedWith: 'sleep' | 'no_sleep' | 'error' }) => {
      const w = this.store.getWake(e.wakeId);
      this.events.emit('wake', { phase: 'finished', wakeId: e.wakeId, endedWith: e.endedWith, outcome: w?.outcome?.slice(0, 300) ?? null, toolCalls: w?.toolCallCount ?? null, tokens: w?.tokens ?? null });
      const wait = this.outage.note(e.endedWith, w?.outcome ?? '', Date.now());
      if (wait) {
        this.log(`[daemon] wake errored ${this.outage.errors}× in a row; non-urgent wakes backed off ${wait / 60_000} min`);
        if (this.outage.shouldAnnounce()) this.announceOutage(new Date());
      } else if (e.endedWith !== 'error' && this.outage.errors === 0 && this.store.listItems({ status: ['published'] }).some((i) => i.type === 'status' && i.title.startsWith('心智连不上模型'))) {
        for (const i of this.store.listItems({ status: ['published'] })) if (i.type === 'status' && i.title.startsWith('心智连不上模型')) this.store.updateItem(i.id, { status: 'dropped' });
      }
      if (!e.flags.consolidation) return;
      if (e.endedWith === 'error') {
        // 整理没做成（多半是模型没响应）：把触发器的上次触发时间往前拨，冷却一过就自然再到期。写在库里，重启也不丢
        const t = this.store.listTriggers().find((x) => x.id === CONSOLIDATION_TRIGGER_ID);
        if (t) this.store.updateTrigger(t.id, { lastFiredAt: new Date(Date.now() - t.cooldownMs + CONSOLIDATION_RETRY_MS).toISOString() });
        this.log(`[daemon] consolidation failed; will retry in ${CONSOLIDATION_RETRY_MS / 60_000} min`);
        return;
      }
      this.backup();
    });
    this.chief.on('rebuild', (e: { reasons: string[]; flags: { bootstrap?: boolean; consolidation?: boolean; heartbeat?: boolean; urgent?: boolean } }) => {
      const triggers = [e.flags.bootstrap ? BOOTSTRAP_TRIGGER_ID : null, e.flags.consolidation ? CONSOLIDATION_TRIGGER_ID : null, e.flags.heartbeat ? HEARTBEAT.triggerId : null].filter((t): t is string => !!t);
      this.pushDeferred({ deliver: 'chief', triggers, reasons: e.reasons, urgent: !!e.flags.urgent }, '心智线程坏了，已换新线程补跑');
      this.deferredUntil = Date.now() + 5_000;
    });
    this.wireAppServer();
    await this.chief.ensureThread();
    await this.hands.reconcile(true);
    this.takeover.recover(new Date());
    this.ingestMemoryEdits();   // daemon 停着的时候用户改了 world.md / known.md：先收下，再渲染，不然会被覆盖掉
    this.memory.renderViews();
    this.inbox.renderBadge();
    this.watchMemory();
    this.sources.start();
    await this.perception.start();
    void this.lark.start().catch((e) => this.log(`[lark] start failed: ${e instanceof Error ? e.message : e}`));
    this.bus.emit({ id: `sys-${Date.now()}`, ts: new Date().toISOString(), source: 'system', type: 'system.started', summary: firstRun ? 'antevoro 第一次启动' : 'daemon 重启了', salience: 2 });
    this.pollSpool();
    this.spoolTimer = setInterval(() => this.pollSpool(), SPOOL_POLL_MS);
    this.socket.start();
    this.lastTickAt = Date.now();
    this.scheduleTick(1000);
  }

  private reactionDeps() { return { store: this.store, bus: this.bus, guard: this.guard, executors: this.executors, onLanded: (repo: string) => this.sources.noteLanded(repo), discardCopy: (p: string) => this.copies.cleanup({ path: p }), halted: () => this.halt !== null, takeover: this.takeover, attention: () => this.attentionNow() }; }

  // 给 socket 的 status / subscribe：壳一连上就能画
  private snapshot(): Record<string, unknown> {
    return buildSnapshot({
      store: this.store, guard: this.guard, now: new Date(), attention: this.attentionCache, halt: this.halt, chief: { threadId: this.chief?.threadId ?? null, awake: !!this.chief?.awake },
      perception: this.perception.snapshot(), lark: this.lark.snapshot(), badge: this.readBadge(), takeover: { queued: this.takeover?.queue().map((e) => e.itemId) ?? [], running: this.takeover?.current?.itemId ?? null }, darkWake: this.lastDarkAt > 0,
    });
  }

  private readBadge(): string { try { return readFileSync(join(this.home, 'state', 'badge.txt'), 'utf8').trim(); } catch { return ''; } }

  // 收件箱变了才推（renderBadge 每拍都会调）
  private pushInbox(): void {
    const items = this.store.listItems({ status: ['published', 'held'] });
    const key = items.map((i) => `${i.id}:${i.status}:${i.badges.join(',')}`).join('|');
    if (key === this.lastInboxPush) return;
    this.lastInboxPush = key;
    this.events.emit('inbox', { badge: this.readBadge(), items: items.slice(0, 50).map((i) => ({ id: i.id, type: i.type, status: i.status, title: i.title, badges: i.badges, rLevel: i.rLevel, nudge: i.nudge, goalId: i.goalId, whyNow: i.whyNow, publishedAt: i.publishedAt })) });
  }

  // confirm 的那一刻用户在不在：缓存最多旧一拍，刚回来就敲 confirm 的人会被当成还没回来。缓存说离开时现读一次键鼠空闲，一分钟内动过就算在
  private attentionNow(): Attention {
    if (this.attentionCache.state !== 'away') return this.attentionCache.state;
    const idle = hidIdleSeconds();
    return idle !== null && idle < 60 ? 'gap' : 'away';
  }

  private async startAppServer(): Promise<void> {
    // 密钥只进 app-server 的环境（provider 按 env_key 取），不进 daemon 自己的 process.env：手、验证、shell 配方从那里 spawn
    const secrets = loadSecrets(this.home);
    for (const w of secrets.warnings) this.log(`[secrets] ${w}`);
    const names = Object.keys(secrets.env);
    if (names.length) this.log(`[secrets] loaded ${names.join(', ')} from ${join(this.home, 'secrets')}`);
    this.appServer = new AppServer({ codexHome: join(this.home, 'codex'), env: { ...process.env, ...secrets.env }, log: (l) => { if (!l.startsWith('>>') && !l.startsWith('<<')) this.log(l); } });
    await this.appServer.start();
    if (this.adversary) this.adversary.swap(this.appServer);
    else this.adversary = new Adversary({ appServer: this.appServer, config: this.cfg, charterPath: ADVERSARY_CHARTER_SOURCE, log: this.log, repos: () => this.workspace.repos().map((r) => r.path) });
    (this.inbox as unknown as { d: { adversary: Adversary | null } }).d.adversary = this.adversary;
    if (this.gui) this.gui.swap(this.appServer);
    else this.gui = new GuiAgent({ appServer: this.appServer, config: this.cfg, store: this.store, charterPath: DESKTOP_CHARTER_SOURCE, helperPath: () => this.perception.helperPath(), repos: () => this.workspace.repos().map((r) => r.path), halted: () => this.halt !== null, log: this.log, events: this.events, perception: () => { const p = this.perception.snapshot(); return { locked: p.locked, asleep: p.asleep }; } });
    this.executors.agent = (recipe, ref) => this.gui.run(recipe, ref, { watchUser: this.guiWatchUser });
    if (!this.takeover) {
      this.takeover = new Takeover({
        store: this.store, bus: this.bus, log: this.log, events: this.events, attention: () => this.attentionCache.state, asleep: () => this.perception.snapshot().asleep, halted: () => this.halt !== null, gui: this.gui,
        inboxChanged: () => this.inbox.renderBadge(), afterMs: this.cfg.landing.takeoverAfterMin * 60_000,
        // 离开了也先别动：锁着屏的界面不碰；前台全屏、有应用在阻止屏幕休眠，多半是在看视频、开会、做演示，人没碰键鼠也不是不在
        blocked: () => { const p = this.perception.snapshot(); return !p.alive ? '感知助手没在跑' : p.locked ? '屏幕锁着' : p.front?.fullscreen ? `前台 ${p.front.app} 全屏` : displayHeldAwake() ? '有应用在阻止屏幕休眠' : null; },
        execute: async (item, watchUser) => { this.guiWatchUser = watchUser; try { return await landConfirmed(this.reactionDeps(), item, new Date().toISOString(), watchUser ? 'takeover' : 'now'); } finally { this.guiWatchUser = false; } },
      });
    }
    if (this.replay) this.replay.swap(this.appServer);
    else this.replay = new Replay({ appServer: this.appServer, store: this.store, memory: this.memory, guard: this.guard, config: this.cfg, charterPath: join(this.home, 'memory', 'charter.md'), memoryDir: join(this.home, 'memory'), wakesDir: join(this.home, 'wakes'), log: this.log, repos: () => this.workspace.repos().map((r) => r.path) });
    this.hands = new HandManager({
      store: this.store, appServer: this.appServer, config: this.cfg, worktrees: this.worktrees, copies: this.copies, sidecars: this.sidecars, workspace: this.workspace, codexHome: join(this.home, 'codex'),
      charterPath: HAND_CHARTER_SOURCE, bus: this.bus, guard: this.guard, attention: () => this.attentionCache.state, halted: () => this.halt !== null, log: this.log, events: this.events,
    });
  }

  private wireAppServer(): void {
    this.appServer.onServerRequest('item/tool/call', async (p) => this.adversary.onToolCall(p) ?? this.replay.onToolCall(p) ?? (await this.gui.onToolCall(p)) ?? (await this.chief.onToolCall(p)) ?? { contentItems: [{ type: 'inputText', text: '{"ok":false,"rejected":"这条线程没有工具"}' }], success: true });
    this.appServer.onServerRequest('item/tool/requestUserInput', (p) => this.hands.onUserInputRequest(p));
    for (const m of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'applyPatchApproval', 'execCommandApproval']) {
      this.appServer.onServerRequest(m, () => ({ decision: 'decline' }));
    }
    this.appServer.onNotification((method, params) => {
      this.chief.onNotification(method, params);
      this.hands.onNotification(method, params);
      this.adversary.onNotification(method, params);
      this.replay.onNotification(method, params);
    });
    this.appServer.on('exit', () => { if (!this.stopped) void this.restartAppServer(); });
  }

  // app-server 崩了：重拉，心智与手逐个 resume（§10）
  private async restartAppServer(): Promise<void> {
    if (this.restarting) return;
    this.restarting = true;
    this.log('[daemon] app-server exited; restarting in 3s');
    await new Promise((r) => setTimeout(r, 3000));
    try {
      await this.startAppServer();
      (this.chief as unknown as { d: { appServer: AppServer; hands: HandManager } }).d.appServer = this.appServer;
      (this.chief as unknown as { d: { appServer: AppServer; hands: HandManager } }).d.hands = this.hands;
      this.wireAppServer();
      this.chief.threadId = null;
      await this.chief.ensureThread();
      await this.hands.reconcile(true);
      this.bus.emit({ id: `sys-${Date.now()}`, ts: new Date().toISOString(), source: 'system', type: 'system.started', summary: 'app-server 崩溃后重拉', salience: 2 });
    } catch (e) {
      this.log(`[daemon] restart failed: ${e instanceof Error ? e.message : e}`);
      setTimeout(() => { this.restarting = false; void this.restartAppServer(); }, 30_000);
      return;
    }
    this.restarting = false;
  }

  stop(): void {
    this.stopped = true;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    if (this.spoolTimer) clearInterval(this.spoolTimer);
    this.memWatcher?.close();
    this.socket.stop();
    this.perception.stop();
    this.sources.stop();
    this.appServer?.stop();
    this.store.close();
    this.log('[daemon] stopped');
  }

  // ---- 外部请求：反应、立目标 ----

  // CLI 经 socket 投的信号：和 spool 文件一样进总线，下一拍处理
  private acceptSignal(s: SpoolSignal): { ok: boolean; id: string } {
    const id = `sock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.bus.emit({ id, ts: new Date().toISOString(), source: s.source, type: s.type, ...(s.key ? { key: s.key } : {}), summary: s.summary.slice(0, 2000), salience: s.salience });
    if (s.salience >= 2) this.scheduleTick(200);
    return { ok: true, id };
  }

  // 请求的回执：socket 的调用方直接拿到；spool 的调用方由 SpoolSource 写回执文件
  private async handleRequest(req: SpoolRequest): Promise<unknown> {
    let reply: unknown;
    try {
      const deps = this.reactionDeps();
      if (req.kind === 'react') {
        const outcomes = await applyReactions(deps, req);
        for (const o of outcomes) this.log(`[react] ${o.reaction} ${o.itemId}: ${o.ok ? '✓' : '✗'} ${o.detail}`);
        this.inbox.renderBadge();
        syncConsolidationTrigger(this.store, this.guard, new Date());   // 用户可能 Y 了改 consolidationAt 的条目
        reply = outcomes;
      } else if (req.kind === 'confirm') {
        const o = await applyConfirm(deps, req);
        this.log(`[confirm] ${o.itemId}: ${o.ok ? '✓' : '✗'} ${o.detail}`);
        this.inbox.renderBadge();
        reply = o;
      } else if (req.kind === 'undo') {
        const o = await applyUndo(deps, req);
        this.log(`[undo] ${o.itemId ?? '-'}: ${o.ok ? '✓' : '✗'} ${o.detail}`);
        reply = o;
      } else if (req.kind === 'goal_patch') {
        const o = applyGoalPatch(deps, req);
        this.log(`[goal] ${req.goalId}: ${o.ok ? '✓' : '✗'} ${o.detail}`);
        reply = o;
      } else if (req.kind === 'guard_set') {
        const o = applyGuardSet(deps, req);
        this.log(`[guard] ${o.ok ? '✓' : '✗'} ${o.detail}`);
        if (o.ok) syncConsolidationTrigger(this.store, this.guard, new Date());
        reply = o;
      } else if (req.kind === 'perception_grant') {
        reply = req.what === 'accessibility' ? this.perception.requestAccessibilityGrant() : this.perception.requestBrowserGrant();
      } else if (req.kind === 'halt') {
        reply = await this.applyHalt(req.why);
      } else if (req.kind === 'resume') {
        reply = this.applyResume();
      } else if (req.kind === 'replay') {
        const r = await this.replay.run({ wakeId: req.wakeId, charterPath: req.charterPath, model: req.model, seed: req.seed });
        reply = r.ok ? { ok: true, path: r.path, verdict: r.report.comparison.verdict } : { ok: false, detail: r.why };
      } else {
        const g = addUserGoal(this.store, (req as { statement: string }).statement, new Date().toISOString());
        this.bus.emit({ id: `told-${req.id}`, ts: new Date().toISOString(), source: 'user', type: 'user.told', key: g.id, summary: `用户立了总目标 ${g.id}：${g.statement}`, salience: 3 });
        reply = { ok: true, goalId: g.id };
      }
    } catch (e) {
      reply = [{ itemId: '', title: '', reaction: '', ok: false, detail: `daemon 出错：${e instanceof Error ? e.message : String(e)}` }];
    }
    return reply;
  }

  private async applyHalt(why: string): Promise<{ ok: boolean; detail: string }> {
    await this.gui?.stopAll();
    const cleared = this.takeover?.clear('用户紧急停止') ?? [];
    const r = await halt({ store: this.store, bus: this.bus, log: this.log, chief: this.chief, hands: this.hands, current: this.halt }, why);
    this.halt = r.state;
    this.inbox.renderBadge();
    this.events.emit('halt', { halted: true, why, at: r.state?.at ?? null, clearedTakeover: cleared });
    return { ...r, detail: cleared.length ? `${r.detail}；取消了 ${cleared.length} 条排队的桌面操作` : r.detail };
  }

  private applyResume(): { ok: boolean; detail: string } {
    const r = resume({ store: this.store, bus: this.bus, log: this.log, chief: this.chief, hands: this.hands, current: this.halt });
    this.halt = null;
    this.inbox.renderBadge();
    this.events.emit('halt', { halted: false });
    return r;
  }

  // 用户回来了（product-design §3.2、architecture §4.6）：离开 → 在场。记一条注意（三分钟空档）、发一条低显著度信号；
  // 正在跑的旁路手停下：它看的是用户离开前的快照，用户回来要接着改，它的发现也不该在用户刚坐下时端出来
  private async onUserReturned(now: Date, awayMs: number): Promise<void> {
    this.store.insertAttention({ ts: now.toISOString(), state: 'gap', source: 'return', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
    const stopped = this.hands ? await this.hands.stopAll(`用户回来了（离开 ${humanMs(awayMs)}）`, (h) => h.isolation === 'sidecar', true) : [];
    this.bus.emit({ id: `return-${now.getTime()}`, ts: now.toISOString(), source: 'perception', type: 'user.returned', summary: `用户回来了，离开了 ${humanMs(awayMs)}${stopped.length ? `；停掉了 ${stopped.length} 只旁路手（${stopped.join('、')}）` : ''}`, salience: 1 });
    this.log(`[daemon] user returned after ${humanMs(awayMs)}${stopped.length ? `; stopped sidecar ${stopped.join(', ')}` : ''}`);
  }

  // 机器睡醒了：睡着的时间不算心智与手的超时，之前的出错不算断线，被推迟的唤醒立刻补（整理多半就在里面）。
  // 感知助手的 wake 事件和主循环的拍间隔都会报，谁先到算谁的，一分钟内的第二次不重复算
  private onSystemWake(asleepMs: number, via: string): void {
    if (Date.now() - this.lastWakeFromSleep < 60_000) return;
    this.lastWakeFromSleep = Date.now();
    this.chief?.excuseSleep(asleepMs);
    this.hands?.excuseSleep(asleepMs);
    this.log(`[daemon] woke from sleep (${Math.round(asleepMs / 60_000)} min, ${via})${this.outage.errors ? `; clearing ${this.outage.errors} outage errors` : ''}`);
    this.outage.reset();
    this.deferredUntil = 0;
    this.scheduleTick(500);
  }

  // 出过错或刚睡醒时，先问网关连不连得上（TCP 握手，不调模型）；连不上就再等 5 分钟，不让一次必败的唤醒把退避表从头走一遍
  private async gatewayHold(now: Date, urgent: boolean): Promise<{ until: Date; why: string } | null> {
    if (!this.gateway || urgent) return null;
    if (!this.outage.errors && now.getTime() - this.lastWakeFromSleep > 5 * 60_000) return null;
    if (await this.gateway.check(now.getTime())) return null;
    return { until: new Date(now.getTime() + 5 * 60_000), why: `模型网关 ${this.gateway.host}:443 连不上（VPN？）` };
  }

  private pollSpool(): void {
    try { this.spool.poll(); } catch (e) { this.log(`[daemon] spool error: ${e instanceof Error ? e.message : e}`); }
  }

  // 用户直接改了 world.md / known.md：差异进经历，发信号（§3.5）
  private ingestMemoryEdits(): void {
    for (const e of this.memory.detectUserEdits()) {
      this.log(`[memory] user edited ${e.file}`);
      this.bus.emit({ id: `edit-${e.episodeId}`, ts: new Date().toISOString(), source: 'fs', type: 'memory.edited', key: e.file, summary: `用户改了 ${e.file}：${e.diff.slice(0, 200)}`, salience: 2 });
    }
  }

  private watchMemory(): void {
    const dir = join(this.home, 'memory');
    let timer: NodeJS.Timeout | null = null;
    try {
      this.memWatcher = watch(dir, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => this.ingestMemoryEdits(), 2000);
      });
    } catch (e) {
      this.log(`[daemon] cannot watch memory dir: ${e instanceof Error ? e.message : e}`);
    }
  }

  private scheduleTick(ms: number): void {
    if (this.stopped) return;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => void this.tick(), ms);
  }

  // 今天的每日整理成功过没有（本地日界）：去重用，免得推迟队列和重启各补一次
  private consolidatedToday(now: Date): boolean {
    const dayStart = startOfLocalDay(now).getTime();
    return this.store.listWakes(200).some((w) => w.flags?.consolidation && w.endedWith === 'sleep' && new Date(w.ts).getTime() >= dayStart);
  }

  // ---- 主循环（§4.3）----

  private async tick(): Promise<void> {
    const now = new Date();
    // 暗醒（合盖后系统自己醒几秒做维护，没有屏幕、多半没有网）：这一拍什么都不做。
    // 2026-11-01 到 11-04 四夜：心跳在暗醒里起 turn 然后机器又睡了、被看门狗按 8 分钟没进展打断，29 次"用户回来了"是假的，飞书每夜失败 150 次
    if (isDarkWake(now.getTime())) {
      if (now.getTime() - this.lastDarkAt > SLEEP_GAP_MS) { this.darkSince = now.getTime(); this.log('[daemon] dark wake (no screen); holding'); }
      this.lastDarkAt = now.getTime();
      if (now.getTime() - this.darkSince < DARK_WAKE_MAX_MS) { this.scheduleTick(TICK_MS); return; }
    } else this.lastDarkAt = 0;
    const gap = now.getTime() - this.lastTickAt;
    this.lastTickAt = now.getTime();
    if (gap > SLEEP_GAP_MS) this.onSystemWake(gap - TICK_MS, '拍间隔');
    try {
      this.sources.poll();
      this.perception.poll(now);
      void this.lark.poll(now).catch((e) => this.log(`[lark] poll failed: ${e instanceof Error ? e.message : e}`));
      const signals = this.bus.drain();
      for (const s of signals) { this.ingest(s); if (s.type !== 'tick') this.events.emit('signal', { id: s.id, source: s.source, type: s.type, summary: s.summary.slice(0, 300), salience: s.salience }); }
      const before = this.attentionCache.state;
      this.attentionCache = deriveAttention(this.store, now, this.perception.snapshot(), this.lark.inMeeting());
      if (this.attentionCache.state !== before) this.events.emit('attention', { state: this.attentionCache.state, idleMinutes: this.attentionCache.idleMinutes, before });
      if (this.attentionCache.state === 'away') { if (this.awaySince === null) this.awaySince = now.getTime() - (this.attentionCache.idleMinutes ?? 0) * 60_000; }
      else if (before === 'away' && this.awaySince !== null) { const awayMs = now.getTime() - this.awaySince; this.awaySince = null; if (awayMs >= RETURN_AFTER_MS) await this.onUserReturned(now, awayMs); }
      this.takeover.tick(now);
      this.liftExpiredCeiling(now);
      if (signals.some((s) => s.type === 'inbox.read')) this.closeSeenStatusItems(now);
      // 用户刚说话、刚反应、刚看收件箱、刚开新 shell：都是空档（§4.6），记进注意力账本
      if (signals.some((s) => s.type === 'user.told' || s.type === 'user.reacted' || s.type === 'inbox.read' || s.type === 'shell.opened')) {
        const read = signals.some((s) => s.type === 'inbox.read');
        const source = read ? 'inbox' : signals.some((s) => s.type === 'shell.opened') ? 'shell.opened' : 'cli';
        this.store.insertAttention({ ts: now.toISOString(), state: 'gap', source, inboxReadAt: read ? now.toISOString() : null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
        if (this.attentionCache.state !== 'away' || process.env.ANTEVORO_ATTENTION_OVERRIDE) this.attentionCache = { state: process.env.ANTEVORO_ATTENTION_OVERRIDE ? this.attentionCache.state : 'gap', idleMinutes: this.attentionCache.idleMinutes };
      }

      const active = this.store.listTriggers({ state: 'active' });
      // state/script 触发器：边沿触发，状态记在进程内的 triggerEdges；脚本按 every 在后台跑，跑完下一拍参与求值
      this.kickScriptTriggers(active, now);
      const evalCtx: TriggerEvalCtx = { stateDir: join(this.home, 'state'), scripts: new Map([...this.scriptRuns].flatMap(([id, r]) => (r.result ? [[id, r.result] as const] : []))), edges: this.triggerEdges };
      const due: TriggerMatch[] = [...matchBuiltinWakes(signals), ...matchTriggers(active, now, signals, evalCtx)];
      if (!due.length && !this.deferred.length && !this.chief.awake && this.guard.heartbeatDue(now, this.store.lastWakeTs())) due.push(HEARTBEAT);

      const batches: PendingBatch[] = coalesce(due);
      if (this.deferred.length && now.getTime() >= this.deferredUntil && !this.chief.awake) {
        batches.unshift(this.takeDeferred());
      }
      for (const batch of batches) {
        if (batch.deliver !== 'chief') { this.log(`[daemon] deliver ${batch.deliver} not supported yet`); continue; }
        if (this.halt) {
          // 紧急停止中：什么都不唤醒，触发器也不算触发过（resume 后该响的立刻响）。信号本身已进库，resume 之后的那次唤醒在"其他信号"里看得到
          if (now.getTime() - this.haltNotedAt > 3_600_000) { this.haltNotedAt = now.getTime(); this.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `紧急停止中，挡下唤醒：${batch.reasons.join('；').slice(0, 200)}`, meta: {} }); }
          continue;
        }
        const guardCtx = this.guard.context(now, this.attentionCache.state);
        const held = this.outage.holds(now.getTime(), batch.urgent) ?? (await this.gatewayHold(now, batch.urgent));
        const verdict = this.chief.awake ? { kind: 'pass' as const }
          : now.getTime() < this.deferredUntil && !batch.urgent ? { kind: 'defer' as const, until: new Date(this.deferredUntil), why: '仍在推迟窗口内' }
          : held ? { kind: 'defer' as const, ...held }
          : this.guard.check(guardCtx, batch.urgent);
        if (!batch.alreadyFired) this.markFired(batch.triggers, now);
        if (verdict.kind === 'drop') {
          this.log(`[daemon] wake dropped: ${verdict.why}`);
          this.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `守卫挡下一次唤醒：${verdict.why}（${batch.reasons.join('；').slice(0, 200)}）`, meta: {} });
          if (/预算/.test(verdict.why)) this.announceBudgetStop(verdict.why, now);
          continue;
        }
        if (verdict.kind === 'defer') {
          this.deferredUntil = verdict.until.getTime();
          this.pushDeferred(batch);
          this.log(`[daemon] wake deferred to ${verdict.until.toISOString().slice(11, 16)}: ${verdict.why}`);
          continue;
        }
        const flags = {
          bootstrap: batch.triggers.includes(BOOTSTRAP_TRIGGER_ID),
          consolidation: batch.triggers.includes(CONSOLIDATION_TRIGGER_ID),
          heartbeat: batch.triggers.includes(HEARTBEAT.triggerId),
          urgent: batch.urgent,
        };
        // 整理去重：今天已经成功整理过一次，被推迟队列或重启再触发就不再跑（11-16 凌晨 2 分钟内整理了两次，第二次白烧 7 万 token）
        if (flags.consolidation && this.consolidatedToday(now)) {
          this.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `今天的每日整理已经成功过，这次触发跳过：${batch.reasons.join('；').slice(0, 200)}`, meta: {} });
          continue;
        }
        // 整理和冷启动是整轮的事，不能并入醒着的 turn：等这次唤醒结束再起
        if (this.chief.awake && (flags.consolidation || flags.bootstrap)) {
          this.pushDeferred(batch);
          this.deferredUntil = now.getTime() + 15_000;
          continue;
        }
        try {
          const review = reviewGoals(this.store, now, this.guard.values());
          const lastTs = this.store.lastWakeTs();
          // 整理时才算记忆的账与自省的账：平时心智要看就调 introspect
          const memoryReview = flags.consolidation ? reviewMemory(this.store, now, this.workspace.roots) : null;
          const introspection = flags.consolidation ? introspect(this.store, now, this.guard.values(), 7, this.home) : null;
          await this.chief.wake({ reasons: batch.reasons, flags, attention: this.attentionCache, guardCtx, terminalAttached: false, repos: this.sources.snapshot(lastTs), goalReview: review, activity: this.perception.activitySince(lastTs, now), perception: this.perception.snapshot(), lark: this.lark.snapshot(), memoryReview, introspection });
        } catch (e) {
          this.log(`[daemon] wake failed: ${e instanceof Error ? e.message : e}`);
        }
      }

      const overrun = this.chief.overrunMs();
      const stalled = this.chief.stalledMs();
      const limit = this.chief.stallLimitMs(CHIEF_STALL_MS, CHIEF_STALL_CONSOLIDATION_MS);
      const overrunLimit = CHIEF_OVERRUN_MS + (limit - CHIEF_STALL_MS);
      if (overrun !== null && overrun > overrunLimit) await this.chief.interrupt(`唤醒超过 ${Math.round(overrunLimit / 60_000)} 分钟`);
      else if (stalled !== null && stalled > limit) await this.chief.interrupt(`${Math.round(limit / 60_000)} 分钟没有任何进展，模型可能没响应`);
      await this.hands.reconcile();
      if (!this.chief.awake && this.memory.viewsDirty()) this.memory.renderViews(now);
      this.inbox.renderBadge();
    } catch (e) {
      this.log(`[daemon] tick error: ${e instanceof Error ? e.stack ?? e.message : e}`);
    }
    this.scheduleTick(this.bus.size() > 0 ? 500 : TICK_MS);
  }

  // 权威上限到期：守卫值清掉、留一条状态、发一条信号。判定本身按时刻（record.ceilingAt），daemon 停着也照样过期，这里只是把账记平
  private liftExpiredCeiling(now: Date): void {
    const v = this.guard.values();
    if (!v.authorityCeiling || this.guard.ceiling(now)) return;
    this.guard.set('authorityCeiling', '', 'system', `到期自动解除（原 ${v.authorityCeiling}，到 ${localTime(v.authorityCeilingUntil)}）`);
    this.guard.set('authorityCeilingUntil', '', 'system', '随上限一起清掉');
    this.store.insertItem({
      id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: null, reportId: null, handId: null, status: 'published',
      title: `权威上限 ${v.authorityCeiling} 已到期解除`, detail: `从现在起每个目标按自己的等级办事（antevoro goal 看）。要再压一段：antevoro guard ceiling ${v.authorityCeiling} 7d`, source: 'daemon', badges: [], rLevel: null, capability: null,
      options: null, whyNow: '阶段门是你设的，到期要让你知道', nudge: 1, landing: null, undo: null, createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
    });
    this.bus.emit({ id: `ceiling-${now.getTime()}`, ts: now.toISOString(), source: 'system', type: 'guard.ceiling_lifted', summary: `权威上限 ${v.authorityCeiling} 到期解除，目标各自的等级恢复生效`, salience: 2 });
    this.inbox.renderBadge();
  }

  // 状态类条目不用回应：用户看过一次收件箱就关掉，不然永远占着位置（product-design §6.2）
  private closeSeenStatusItems(now: Date): void {
    for (const i of this.store.listItems({ status: ['published'] })) {
      if (i.type === 'status') this.store.updateItem(i.id, { status: 'reacted', reaction: 'seen', reactedAt: now.toISOString() });
    }
  }

  // 模型连不上：身体自己放一条状态，每次断线一条，恢复后撤掉
  private announceOutage(now: Date): void {
    this.store.insertItem({
      id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: null, reportId: null, handId: null, status: 'published',
      title: `心智连不上模型：${(this.outage.lastError ?? '').slice(0, 60)}`, detail: `连续 ${this.outage.errors} 次唤醒出错。心跳、闹钟、整理这类唤醒按 10、20、40、80 分钟退避（封顶 2 小时）；你说话或反应仍会立刻尝试。恢复后这条自动撤掉。`, source: 'daemon', badges: [], rLevel: null, capability: null,
      options: null, whyNow: '身体替说不了话的心智说一声', nudge: 1, landing: null, undo: null, createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
    });
    this.inbox.renderBadge();
  }

  // 预算用完心智就不会再醒：身体自己放一条状态，每天一条，让用户知道为什么安静了
  private announceBudgetStop(why: string, now: Date): void {
    const title = `今日心智休眠：${why}`;
    const today = now.toISOString().slice(0, 10);
    if (this.store.listItems().some((i) => i.type === 'status' && i.title === title && i.createdAt.startsWith(today))) return;
    this.store.insertItem({
      id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: null, reportId: null, handId: null, status: 'published',
      title, detail: '守卫按 guard 表里的 dailyTokens / monthlyTokens 挡下了唤醒。要放宽：改 ~/.antevoro/config.toml 的 [guard]，或等心智经 request_guard_change 申请后你 Y。', source: 'daemon', badges: [], rLevel: null, capability: null,
      options: null, whyNow: '预算是硬约束，心智自己说不了话', nudge: 1, landing: null, undo: null, createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null,
    });
    this.inbox.renderBadge();
  }

  private pushDeferred(batch: PendingBatch, why = '守卫限流'): void {
    const seen = new Set(this.deferred.flatMap((b) => b.reasons));
    const reasons = batch.reasons.filter((r) => !seen.has(r));
    if (!reasons.length && this.deferred.some((b) => b.triggers.join() === batch.triggers.join())) return;
    this.deferred.push({ ...batch, reasons, alreadyFired: true, why });
  }

  private takeDeferred(): PendingBatch {
    const all = this.deferred;
    this.deferred = [];
    return {
      deliver: 'chief', alreadyFired: true,
      triggers: [...new Set(all.flatMap((b) => b.triggers))],
      reasons: [`以下是被推迟的唤醒原因（${[...new Set(all.map((b) => b.why ?? '守卫限流'))].join('；')}）：`, ...new Set(all.flatMap((b) => b.reasons))],
      urgent: all.some((b) => b.urgent),
    };
  }

  private ingest(s: Signal): void {
    this.store.insertSignal(s);
    if (s.salience > 0 || s.type !== 'tick') {
      this.store.appendEpisode({ ts: s.ts, kind: 'signal', refId: s.id, text: s.type === 'user.told' ? `用户说：${s.summary}` : `${s.source}/${s.type}：${s.summary}`, meta: { type: s.type, source: s.source, salience: s.salience } });
    }
  }

  private markFired(triggerIds: string[], now: Date): void {
    for (const id of triggerIds) {
      if (isBuiltin(id)) continue;
      const t = this.store.listTriggers().find((x) => x.id === id);
      if (t) this.store.updateTrigger(id, { fires: t.fires + 1, lastFiredAt: now.toISOString(), failures: 0 });
    }
  }

  // script 触发器：按 every 起后台求值，不阻塞主循环；失败三次自动禁用并留一条状态（§4.5）
  private kickScriptTriggers(active: ReturnType<Store['listTriggers']>, now: Date): void {
    const repos = this.workspace.repos().map((r) => r.path);
    for (const t of active) {
      if (!('script' in t.when)) continue;
      const when = t.when;
      const scriptPath = when.script.path;
      const every = parseDuration(when.script.every) ?? 15 * 60_000;
      const prev = this.scriptRuns.get(t.id);
      if (this.scriptRunning.has(t.id) || (prev && now.getTime() - prev.at < every)) continue;
      this.scriptRunning.add(t.id);
      void runTriggerScript(scriptPath, join(this.home, 'codex'), repos).then((r) => {
        this.scriptRunning.delete(t.id);
        if (r.ok) {
          this.scriptRuns.set(t.id, { at: Date.now(), result: r.result });
          if (t.failures > 0) this.store.updateTrigger(t.id, { failures: 0 });
          return;
        }
        this.scriptRuns.set(t.id, { at: Date.now(), result: null });
        const failures = t.failures + 1;
        this.log(`[daemon] trigger script ${t.id} failed (${failures}): ${r.why.slice(0, 200)}`);
        if (failures >= 3) {
          this.store.updateTrigger(t.id, { state: 'disabled', failures });
          this.store.appendEpisode({ ts: new Date().toISOString(), kind: 'system', refId: t.id, text: `触发器 ${t.id} 的脚本连续失败三次，已自动禁用：${r.why.slice(0, 300)}`, meta: {} });
          this.store.insertItem({ id: `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: t.goalId, reportId: null, handId: null, status: 'published', title: `触发器 ${t.id} 的脚本连续失败三次，已自动禁用`, detail: `它原本要在「${t.why}」时叫醒你。最后一次的错误：\n${r.why.slice(0, 1500)}\n\n脚本在 ${scriptPath}。要恢复就改好它，再让心智用 schedule_wake 重新约一次。`, source: 'daemon', badges: [], rLevel: null, capability: null, options: null, whyNow: '一个说好要替你看的东西悄悄坏了，得让你知道', nudge: 1, landing: null, undo: null, createdAt: new Date().toISOString(), publishedAt: new Date().toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null });
        } else this.store.updateTrigger(t.id, { failures });
      });
    }
  }

  // 上次 daemon 死在唤醒中途：按出错收尾，工具调用记录还在，下一份摘要能看到（§10）
  private closeUnfinishedWakes(): void {
    for (const w of this.store.listUnfinishedWakes()) {
      const calls = this.store.listToolCalls(w.id);
      this.store.finishWake(w.id, { selfNote: null, tokens: null, durationMs: 0, outcome: 'daemon 重启时这次唤醒还没结束', toolCallCount: calls.length, endedWith: 'error', sleepUntil: null });
      this.store.appendEpisode({ ts: new Date().toISOString(), kind: 'system', refId: w.id, text: `唤醒 ${w.id} 没有正常结束：daemon 在它进行中重启了（调过 ${calls.map((c) => c.tool).join('、') || '没有工具'}）`, meta: {} });
      this.log(`[daemon] closed unfinished wake ${w.id}`);
    }
  }

  // 每日整理后备份（§10）
  private backup(): void {
    const dir = join(this.home, 'backups');
    mkdirSync(dir, { recursive: true });
    const name = `store-${new Date().toISOString().slice(0, 10)}.sqlite`;
    const path = join(dir, name);
    try {
      if (existsSync(path)) rmSync(path);
      this.store.backupTo(path);
      const files = readdirSync(dir).filter((f) => f.startsWith('store-')).sort();
      for (const f of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) rmSync(join(dir, f), { force: true });
      this.log(`[daemon] backup written: ${name}`);
    } catch (e) {
      this.log(`[daemon] backup failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  // 给测试和 CLI 探针
  getStore(): Store { return this.store; }
  getBus(): SignalBus { return this.bus; }
}
