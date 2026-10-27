import { Store } from '../store/repo.ts';
import { SignalBus } from './bus.ts';
import { Guard } from './guard.ts';
import { matchTriggers, coalesce } from './triggers.ts';
import { renderDigest } from './digest.ts';
import { wakeChief } from './chief-v2.ts';
import { WorktreeManager } from './worktree.ts';
import { ClockSource } from './sources/clock.ts';
import { SpoolSource, repliesDir, writeAtomic, type ReactRequest } from './sources/spool.ts';
import { applyReactions } from './reactions.ts';
import type { Snapshot } from '../shared/types-step0.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';

// 收 spool 的间隔。用户的反应要快，不等 30 秒一拍
const SPOOL_POLL_MS = 2000;

export class Daemon {
  private store: Store;
  private bus: SignalBus;
  private guard: Guard;
  private clockSource: ClockSource;
  private spool: SpoolSource;
  private worktreeManager: WorktreeManager;
  private tickTimer: NodeJS.Timeout | null = null;
  private spoolTimer: NodeJS.Timeout | null = null;
  private spoolDir: string;
  private lastWakeTs: Date | null = null;
  private codexHome: string;
  private memoryDir: string;
  private workspaceRoot: string;

  constructor(dbPath: string, workspaceRoot: string) {
    this.store = new Store(dbPath);
    this.bus = new SignalBus();
    this.guard = new Guard();
    this.clockSource = new ClockSource(this.bus);
    this.workspaceRoot = workspaceRoot;
    this.codexHome = join(homedir(), '.antevoro', 'codex');
    this.memoryDir = join(homedir(), '.antevoro', 'memory');
    this.spoolDir = join(homedir(), '.antevoro', 'spool');
    this.spool = new SpoolSource(this.spoolDir, this.bus, (r) => this.handleReact(r));
    this.worktreeManager = new WorktreeManager(
      workspaceRoot,
      join(homedir(), '.antevoro', 'worktrees')
    );
  }

  async start(): Promise<void> {
    console.log('[daemon] starting');

    // 启动 clock 信号源
    this.clockSource.start();

    // spool 单独快速轮询：信号进总线等下一拍，反应当场执行
    this.pollSpool();
    this.spoolTimer = setInterval(() => this.pollSpool(), SPOOL_POLL_MS);

    this.scheduleNextTick(1000);
  }

  stop(): void {
    console.log('[daemon] stopping');
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.spoolTimer) {
      clearInterval(this.spoolTimer);
      this.spoolTimer = null;
    }
    this.clockSource.stop();
    this.store.close();
  }

  private pollSpool(): void {
    try {
      this.spool.poll();
    } catch (e) {
      console.error('[daemon] spool poll error:', e);
    }
  }

  // 执行一批反应，并把每条的结果写回执给 CLI
  private handleReact(req: ReactRequest): void {
    let outcomes;
    try {
      outcomes = applyReactions(this.store, this.bus, this.memoryDir, req);
    } catch (e) {
      outcomes = [{ itemId: '', title: '', reaction: '', ok: false, detail: `daemon 出错：${e instanceof Error ? e.message : String(e)}` }];
    }
    for (const o of outcomes) console.log(`[react] ${o.reaction} ${o.itemId}: ${o.ok ? '✓' : '✗'} ${o.detail}`);
    writeAtomic(join(repliesDir(this.spoolDir), `${req.id}.json`), JSON.stringify(outcomes));
  }

  private scheduleNextTick(delayMs: number): void {
    this.tickTimer = setTimeout(() => this.tick(), delayMs);
  }

  private async tick(): Promise<void> {
    const now = new Date();

    try {
      // spool 由 pollSpool 定时收进总线，这里统一取
      const signals = this.bus.drain();

      // Persist signals to store
      for (const sig of signals) {
        this.store.insertSignal(sig);
      }

      // Match triggers
      const triggers = this.store.listTriggers({ state: 'active' });
      const matches = matchTriggers(triggers, now, signals);

      if (matches.length === 0) {
        this.scheduleNextTick(30000);
        return;
      }

      // Coalesce by deliver target
      const batches = coalesce(matches);

      for (const batch of batches) {
        if (batch.deliver === 'chief') {
          await this.wakeChiefIfAllowed(batch, signals, now);
        } else if (batch.deliver.startsWith('goal:')) {
          // TODO: nudge hand
          console.log(`[daemon] hand nudge not yet implemented: ${batch.deliver}`);
        }
      }
    } catch (e) {
      console.error('[daemon] tick error:', e);
    }

    this.scheduleNextTick(30000);
  }

  private async wakeChiefIfAllowed(
    batch: { deliver: string; triggers: string[]; reasons: string[] },
    signals: any[],
    now: Date
  ): Promise<void> {
    // Build snapshot
    const snapshot = this.buildSnapshot();

    // Build guard context
    const attention = snapshot.attention[0]?.state ?? 'away';
    const guardCtx = {
      now,
      attention,
      wakesThisHour: 0, // TODO: calculate from wakes table
      urgentWakesToday: 0,
      candidatesToday: 0,
      nudgesToday: { 3: 0, 4: 0 },
      dayTokensUsed: 0,
      monthTokensUsed: 0,
      urgent: signals.some(s => s.salience === 3),
    };

    const verdict = this.guard.check(guardCtx);

    if (verdict.kind === 'drop') {
      console.log(`[daemon] wake dropped: ${verdict.why}`);
      return;
    }

    if (verdict.kind === 'defer') {
      console.log(`[daemon] wake deferred until ${verdict.until}: ${verdict.why}`);
      return;
    }

    // Wake chief
    const wakeId = `wake-${Date.now()}`;
    const triggerInfos = batch.triggers.map((id, i) => ({
      id,
      why: batch.reasons[i] ?? 'unknown',
    }));

    const digest = renderDigest(
      wakeId,
      now,
      this.lastWakeTs,
      triggerInfos,
      signals,
      snapshot,
      guardCtx.urgent,
      false
    );

    console.log(`[daemon] waking chief: ${wakeId}`);
    await wakeChief(this.store, digest, this.codexHome, this.memoryDir, this.worktreeManager);

    this.lastWakeTs = now;

    // Update trigger fire counts
    const allTriggers = this.store.listTriggers({ state: 'active' });
    for (const tid of batch.triggers) {
      const t = allTriggers.find(tr => tr.id === tid);
      if (t) {
        this.store.updateTrigger(tid, {
          fires: t.fires + 1,
          lastFiredAt: now.toISOString(),
        });
      }
    }
  }

  private buildSnapshot(): Snapshot {
    return {
      goals: this.store.listGoals(),
      triggers: this.store.listTriggers({ state: 'active' }),
      items: this.store.listItems({ status: ['pending', 'published', 'held'] }),
      hands: [],
      reports: {},
      attention: this.store.listAttention(20),
      guard: this.guard.getValues(),
      workspace: { roots: [], excludedApps: [], provider: 'modelbest' },
    };
  }

  getBus(): SignalBus {
    return this.bus;
  }
}
