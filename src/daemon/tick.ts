import { existsSync, mkdirSync, readdirSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../store/repo.ts';
import { AppServer } from '../codex/appserver.ts';
import { SignalBus } from './bus.ts';
import { Guard } from './guard.ts';
import { Memory } from './memory.ts';
import { Inbox } from './inbox.ts';
import { Chief } from './chief.ts';
import { HandManager } from './hands.ts';
import { WorktreeManager } from './worktree.ts';
import { matchTriggers, coalesce, TriggerPort, type TriggerMatch } from './triggers.ts';
import { matchBuiltinWakes, HEARTBEAT, isBuiltin } from './wakes.ts';
import { deriveAttention } from './attention.ts';
import { applyReactions, addUserGoal } from './reactions.ts';
import { SpoolSource, repliesDir, writeAtomic, type SpoolRequest } from './sources/spool.ts';
import { ensureStoreDefaults, syncConsolidationTrigger, BOOTSTRAP_TRIGGER_ID, CONSOLIDATION_TRIGGER_ID, HAND_CHARTER_SOURCE } from './init.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import type { Signal, Attention } from '../shared/types.ts';

// 时钟（architecture-v3 §4）：身体。心跳、信号、守卫、工具执行、持久化、落地、恢复。永不调模型。

const SPOOL_POLL_MS = 2000;
const TICK_MS = 30_000;
const CHIEF_OVERRUN_MS = 30 * 60_000;
const BACKUP_KEEP = 14;

export interface DaemonOptions { config: AntevoroConfig; workspaceRoot: string; log?: (line: string) => void }

export class Daemon {
  private cfg: AntevoroConfig;
  private home: string;
  private workspaceRoot: string;
  private log: (line: string) => void;
  private store: Store;
  private bus = new SignalBus();
  private guard: Guard;
  private memory: Memory;
  private inbox: Inbox;
  private worktrees: WorktreeManager;
  private appServer!: AppServer;
  private chief!: Chief;
  private hands!: HandManager;
  private triggers: TriggerPort;
  private spool: SpoolSource;
  private tickTimer: NodeJS.Timeout | null = null;
  private spoolTimer: NodeJS.Timeout | null = null;
  private memWatcher: FSWatcher | null = null;
  private deferredUntil = 0;
  private restarting = false;
  private stopped = false;
  private attentionCache: { state: Attention; idleMinutes: number | null } = { state: 'away', idleMinutes: null };

  constructor(opts: DaemonOptions) {
    this.cfg = opts.config;
    this.home = opts.config.home;
    this.workspaceRoot = opts.workspaceRoot;
    this.log = opts.log ?? ((l) => console.log(l));
    this.store = new Store(join(this.home, 'store.sqlite'));
    this.guard = new Guard(this.store, this.cfg.guard);
    this.memory = new Memory(this.store, join(this.home, 'memory'));
    this.worktrees = new WorktreeManager(this.workspaceRoot, join(this.home, 'worktrees'));
    this.inbox = new Inbox({ store: this.store, guard: this.guard, attention: () => this.attentionCache.state, workspaceRoot: this.workspaceRoot, stateDir: join(this.home, 'state'), log: this.log });
    this.triggers = new TriggerPort(this.store, () => this.guard.values(), () => new Date());
    this.spool = new SpoolSource(join(this.home, 'spool'), this.bus, (r) => this.handleRequest(r));
  }

  async start(): Promise<void> {
    this.log(`[daemon] starting; workspace ${this.workspaceRoot}`);
    const { firstRun } = ensureStoreDefaults(this.store, this.guard, new Date());
    this.closeUnfinishedWakes();
    await this.startAppServer();
    this.chief = new Chief({
      store: this.store, memory: this.memory, guard: this.guard, appServer: this.appServer, config: this.cfg,
      charterPath: join(this.home, 'memory', 'charter.md'), memoryDir: join(this.home, 'memory'), workspaceRoot: this.workspaceRoot,
      wakesDir: join(this.home, 'wakes'), hands: this.hands, inbox: this.inbox, wakes: this.triggers, log: this.log,
    });
    this.chief.on('finished', (e: { flags: { consolidation?: boolean }; endedWith: string }) => { if (e.flags.consolidation) this.backup(); });
    this.wireAppServer();
    await this.chief.ensureThread();
    await this.hands.reconcile();
    this.memory.renderViews();
    this.inbox.renderBadge();
    this.watchMemory();
    this.bus.emit({ id: `sys-${Date.now()}`, ts: new Date().toISOString(), source: 'system', type: 'system.started', summary: firstRun ? 'antevoro 第一次启动' : 'daemon 重启了', salience: 2 });
    this.pollSpool();
    this.spoolTimer = setInterval(() => this.pollSpool(), SPOOL_POLL_MS);
    this.scheduleTick(1000);
  }

  private async startAppServer(): Promise<void> {
    this.appServer = new AppServer({ codexHome: join(this.home, 'codex'), log: (l) => { if (!l.startsWith('>>') && !l.startsWith('<<')) this.log(l); } });
    await this.appServer.start();
    this.hands = new HandManager({
      store: this.store, appServer: this.appServer, config: this.cfg, worktrees: this.worktrees, codexHome: join(this.home, 'codex'),
      workspaceRoot: this.workspaceRoot, charterPath: HAND_CHARTER_SOURCE, bus: this.bus, guard: this.guard, attention: () => this.attentionCache.state, log: this.log,
    });
  }

  private wireAppServer(): void {
    this.appServer.onServerRequest('item/tool/call', async (p) => (await this.chief.onToolCall(p)) ?? { contentItems: [{ type: 'inputText', text: '{"ok":false,"rejected":"这条线程没有工具"}' }], success: true });
    this.appServer.onServerRequest('item/tool/requestUserInput', (p) => this.hands.onUserInputRequest(p));
    for (const m of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'applyPatchApproval', 'execCommandApproval']) {
      this.appServer.onServerRequest(m, () => ({ decision: 'decline' }));
    }
    this.appServer.onNotification((method, params) => {
      this.chief.onNotification(method, params);
      this.hands.onNotification(method, params);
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
      await this.hands.reconcile();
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
    this.appServer?.stop();
    this.store.close();
    this.log('[daemon] stopped');
  }

  // ---- 外部请求：反应、立目标 ----

  private handleRequest(req: SpoolRequest): void {
    let reply: unknown;
    try {
      if (req.kind === 'react') {
        const outcomes = applyReactions({ store: this.store, bus: this.bus, guard: this.guard, workspaceRoot: this.workspaceRoot }, req);
        for (const o of outcomes) this.log(`[react] ${o.reaction} ${o.itemId}: ${o.ok ? '✓' : '✗'} ${o.detail}`);
        this.inbox.renderBadge();
        syncConsolidationTrigger(this.store, this.guard, new Date());   // 用户可能 Y 了改 consolidationAt 的条目
        reply = outcomes;
      } else {
        const g = addUserGoal(this.store, req.statement, new Date().toISOString());
        this.bus.emit({ id: `told-${req.id}`, ts: new Date().toISOString(), source: 'user', type: 'user.told', key: g.id, summary: `用户立了总目标 ${g.id}：${g.statement}`, salience: 3 });
        reply = { ok: true, goalId: g.id };
      }
    } catch (e) {
      reply = [{ itemId: '', title: '', reaction: '', ok: false, detail: `daemon 出错：${e instanceof Error ? e.message : String(e)}` }];
    }
    writeAtomic(join(repliesDir(join(this.home, 'spool')), `${req.id}.json`), JSON.stringify(reply));
  }

  private pollSpool(): void {
    try { this.spool.poll(); } catch (e) { this.log(`[daemon] spool error: ${e instanceof Error ? e.message : e}`); }
  }

  // 用户直接改了 world.md / known.md：差异进经历，发信号（§3.5）
  private watchMemory(): void {
    const dir = join(this.home, 'memory');
    let timer: NodeJS.Timeout | null = null;
    try {
      this.memWatcher = watch(dir, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          for (const e of this.memory.detectUserEdits()) {
            this.bus.emit({ id: `edit-${e.episodeId}`, ts: new Date().toISOString(), source: 'fs', type: 'memory.edited', key: e.file, summary: `用户改了 ${e.file}：${e.diff.slice(0, 200)}`, salience: 2 });
          }
        }, 2000);
      });
    } catch (e) {
      this.log(`[daemon] cannot watch memory dir: ${e instanceof Error ? e.message : e}`);
    }
  }

  private scheduleTick(ms: number): void {
    if (this.stopped) return;
    this.tickTimer = setTimeout(() => void this.tick(), ms);
  }

  // ---- 主循环（§4.3）----

  private async tick(): Promise<void> {
    const now = new Date();
    try {
      const signals = this.bus.drain();
      for (const s of signals) this.ingest(s);
      this.attentionCache = deriveAttention(this.store, now);
      if (signals.some((s) => s.type === 'user.told' || s.type === 'user.reacted' || s.type === 'inbox.read')) {
        this.store.insertAttention({ ts: now.toISOString(), state: 'gap', source: signals.some((s) => s.type === 'inbox.read') ? 'inbox' : 'cli', inboxReadAt: signals.some((s) => s.type === 'inbox.read') ? now.toISOString() : null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
        this.attentionCache = { state: 'gap', idleMinutes: this.attentionCache.idleMinutes };
      }

      const active = this.store.listTriggers({ state: 'active' });
      const due: TriggerMatch[] = [...matchBuiltinWakes(signals), ...matchTriggers(active, now, signals)];
      if (!due.length && !this.chief.awake && this.guard.heartbeatDue(now, this.store.lastWakeTs())) due.push(HEARTBEAT);

      for (const batch of coalesce(due)) {
        if (batch.deliver !== 'chief') { this.log(`[daemon] deliver ${batch.deliver} not supported yet`); continue; }
        if (!this.chief.awake && now.getTime() < this.deferredUntil && !batch.urgent) continue;
        const guardCtx = this.guard.context(now, this.attentionCache.state);
        const verdict = this.chief.awake ? { kind: 'pass' as const } : this.guard.check(guardCtx, batch.urgent);
        if (verdict.kind === 'drop') { this.log(`[daemon] wake dropped: ${verdict.why}`); this.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `守卫挡下一次唤醒：${verdict.why}（${batch.reasons.join('；').slice(0, 200)}）`, meta: {} }); this.markFired(batch.triggers, now); continue; }
        if (verdict.kind === 'defer') { this.deferredUntil = verdict.until.getTime(); this.log(`[daemon] wake deferred: ${verdict.why}`); continue; }
        const flags = {
          bootstrap: batch.triggers.includes(BOOTSTRAP_TRIGGER_ID),
          consolidation: batch.triggers.includes(CONSOLIDATION_TRIGGER_ID),
          heartbeat: batch.triggers.includes(HEARTBEAT.triggerId),
          urgent: batch.urgent,
        };
        this.markFired(batch.triggers, now);
        try {
          await this.chief.wake({ reasons: batch.reasons, flags, attention: this.attentionCache, guardCtx, terminalAttached: false });
        } catch (e) {
          this.log(`[daemon] wake failed: ${e instanceof Error ? e.message : e}`);
        }
      }

      const overrun = this.chief.overrunMs();
      if (overrun !== null && overrun > CHIEF_OVERRUN_MS) await this.chief.interrupt(`唤醒超过 ${CHIEF_OVERRUN_MS / 60_000} 分钟`);
      await this.hands.reconcile();
      if (!this.chief.awake && this.memory.viewsDirty()) this.memory.renderViews(now);
      this.inbox.renderBadge();
    } catch (e) {
      this.log(`[daemon] tick error: ${e instanceof Error ? e.stack ?? e.message : e}`);
    }
    this.scheduleTick(this.bus.size() > 0 ? 500 : TICK_MS);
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
      if (t) this.store.updateTrigger(id, { fires: t.fires + 1, lastFiredAt: now.toISOString() });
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
