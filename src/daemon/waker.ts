import type { Store } from '../store/repo.ts';
import type { Guard, GuardContext } from './guard.ts';
import { startOfLocalDay } from './guard.ts';
import { WakeHaltedError, type Chief } from './chief.ts';
import type { WakeFlags } from './digest.ts';
import { userInitiated } from './origin.ts';
import type { Reachability } from './reachability.ts';
import type { HaltState } from './halt.ts';
import type { Attention } from '../shared/types.ts';
import type { Lang } from '../shared/lang.ts';
import { Outage } from './outage.ts';
import { PendingWakes, URGENT_RETRY_MS, type WakeBatch, type WakeReason } from './pending.ts';
import { Tells, summarizeWake } from './tell.ts';
import { announceOutage, clearOutage, announceBudgetStop, announceGiveUp } from './announce.ts';
import { HEARTBEAT, CRUISE, SETTLED, isBuiltin } from './wakes.ts';
import { usesLatch } from './triggers.ts';
import { BOOTSTRAP_TRIGGER_ID, CONSOLIDATION_TRIGGER_ID, DEEP_CONSOLIDATION_TRIGGER_ID } from './init.ts';

// 把叫醒心智的原因送到心智手里（architecture-v3 §4.3、§4.4）：门禁（停止、守卫、断线退避、网关）、排队、出错补跑、给等回音的人答复。
// 主循环只管把这一拍到期的原因交过来；这里永不调模型，只决定此刻叫不叫、叫不醒的排到什么时候。

type WakeInput = Parameters<Chief['wake']>[0];
export type WakeContext = Omit<WakeInput, 'reasons' | 'flags' | 'guardCtx' | 'terminalAttached' | 'framing' | 'injectOnly' | 'onAccepted'>;
export interface WakerChief { readonly awake: boolean; wake(input: WakeInput): Promise<string> }

export interface WakerDeps {
  store: Store;
  guard: Guard;
  log: (l: string) => void;
  chief: () => WakerChief;
  gateway: Reachability | null;
  halted: () => HaltState | null;
  attention: () => Attention;
  sleptAt: () => number;                                    // 机器上次睡醒的时刻
  context: (flags: WakeFlags, now: Date) => WakeContext;    // 摘要要的事实：仓库快照、活动账、感知、飞书、目标的账、整理时的两本账
  framing: (triggers: string[], now: Date, heartbeat: boolean) => Promise<string[]>;   // 醒来前先取好的现场（D79）
  inboxChanged: () => void;
  soon: (ms: number) => void;                               // 让主循环早点再转一拍
  lang?: () => Lang;
}

const PENDING_RECHECK_MS = 30 * 60_000;   // 排着队的原因被守卫挡下（安静时段、预算用完）：隔这么久再看
const OFFLINE = /连不上，引擎一直在重连/;
const TELL_WAITING = '用户在终端里等这次唤醒的结果（antevoro tell）：你做的每件事会逐条列给他，sleep 的 why 会原样显示给他。这一句是写给他看的：让他知道听懂了什么、接下来会怎样；要花时间的事，派手去做通常比让他等着更合适';
const wholeRound = (trigger: string): boolean => trigger === CONSOLIDATION_TRIGGER_ID || trigger === DEEP_CONSOLIDATION_TRIGGER_ID || trigger === BOOTSTRAP_TRIGGER_ID;
// 巡航和你停手到期时身体自己会重新算：出错了原样补跑只是再烧一遍
const selfRenewing = (trigger: string): boolean => trigger === CRUISE.triggerId || trigger === SETTLED.triggerId;

export class Waker {
  readonly outage = new Outage();
  readonly pending: PendingWakes;
  readonly tells = new Tells();
  private d: WakerDeps;
  private deferredUntil = 0;       // 新来的非紧急唤醒在这之前一律排队（守卫限流、断线退避的窗口）
  private gatewayDown = false;     // 上一次问网关时连不上：从连不上变成连得上的那一刻，排着队的不用等退避走完
  private handling = 0;            // 有几拍正在处理唤醒批次（拍会重叠）：都处理完才做兜底的收尾
  private haltNotedAt = 0;

  constructor(deps: WakerDeps) {
    this.d = deps; this.pending = new PendingWakes(deps.store);
    this.outage.cruisePausedUntil = Date.parse(deps.store.getChief('cruise_pause_until') ?? '') || 0;
  }

  get waiting(): number { return this.pending.size; }

  // daemon 重启：上次死在唤醒中途时带着的原因放回队里，这一拍就补（D74）
  recover(worked: boolean, now: Date): void {
    const r = this.pending.recover('daemon 在这次唤醒中途重启了', worked, now);
    if (r.requeued.length) this.d.log(`[daemon] requeued ${r.requeued.length} wake reasons carried by the interrupted wake`);
    if (r.gaveUp.length) announceGiveUp(this.d.store, now, r.gaveUp, 'daemon 在唤醒中途重启');
    if (this.pending.size) this.d.log(`[daemon] ${this.pending.size} wake reasons waiting from before the restart`);
  }

  // 巡航暂停到几点落在库里：重启不丢，status 也读得到；到点或被复位就清掉
  private persistPause(): void {
    const until = this.outage.cruisePausedUntil;
    const next = until > Date.now() ? new Date(until).toISOString() : null;
    if ((this.d.store.getChief('cruise_pause_until') ?? null) !== next) this.d.store.setChief('cruise_pause_until', next);
  }

  // 机器睡醒：之前的出错多半是它睡着了，退避作废。用户解除停止：停着期间排着的立刻补
  release(why: 'woke' | 'resumed'): void {
    this.deferredUntil = 0;
    if (why === 'woke') { this.outage.reset(); this.persistPause(); }
    this.pending.releaseAll();
  }

  // 引擎一直在重连时问一句网关：确实连不上就返回打断的理由（原因放回队里等网关回来，不用等满看门狗的 8 分钟）
  async offline(now: Date): Promise<string | null> {
    if (!this.d.gateway || (await this.d.gateway.check(now.getTime()))) return null;
    this.gatewayDown = true;
    return `模型网关 ${this.d.gateway.host}:${this.d.gateway.port} 连不上，引擎一直在重连`;
  }

  // 出过错或刚睡醒时，先问网关连不连得上（TCP 握手，不调模型）；连不上就再等 5 分钟，不让一次必败的唤醒把退避表从头走一遍
  private async gatewayHold(now: Date, urgent: boolean): Promise<{ until: Date; why: string } | null> {
    const g = this.d.gateway;
    if (!g || urgent) return null;
    if (!this.outage.errors && now.getTime() - this.d.sleptAt() > 5 * 60_000) return null;
    if (await g.check(now.getTime())) return null;
    return { until: new Date(now.getTime() + 5 * 60_000), why: `模型网关 ${g.host}:${g.port} 连不上（VPN？）` };
  }

  // 断线期间有事在排队：每拍问一句网关（一分钟内不重复问）。从连不上变成连得上，退避作废、排着的这一拍就补
  private async noteGateway(now: Date): Promise<void> {
    const g = this.d.gateway;
    if (!g || !this.outage.errors || !this.pending.size) return;
    if (!(await g.check(now.getTime()))) { this.gatewayDown = true; return; }
    if (!this.gatewayDown) return;
    this.gatewayDown = false;
    this.outage.until = 0;
    this.deferredUntil = 0;
    const n = this.pending.releaseRetries();
    this.d.log(`[daemon] gateway ${g.host}:${g.port} reachable again; ${n} waiting wake reasons released`);
  }

  // 今天的每日整理成功过没有（本地日界）：去重用，免得排队和重启各补一次。深整理是另一轮，不算
  private consolidatedToday(now: Date): boolean {
    const dayStart = startOfLocalDay(now).getTime();
    return this.d.store.listWakes(200).some((w) => w.flags?.consolidation && !w.flags?.deep && w.endedWith === 'sleep' && new Date(w.ts).getTime() >= dayStart);
  }

  // 近六天成功做过一次深整理：触发器重启补跑或时钟抖动时别连着做第二次
  private deepDoneRecently(now: Date): boolean {
    const since = now.getTime() - 6 * 86_400_000;
    return this.d.store.listWakes(200).some((w) => w.flags?.deep && w.endedWith === 'sleep' && new Date(w.ts).getTime() >= since);
  }

  private markFired(triggerIds: string[], now: Date): void {
    for (const id of triggerIds) {
      if (isBuiltin(id)) continue;
      const t = this.d.store.listTriggers().find((x) => x.id === id);
      if (t) this.d.store.updateTrigger(id, { fires: t.fires + 1, lastFiredAt: now.toISOString(), failures: 0, ...(usesLatch(t.when) ? { latched: true } : {}) });
    }
  }

  private defer(batch: WakeBatch, why: string, until: number, now: Date): void {
    const lost = this.pending.defer(batch, why, until, now);
    if (lost) this.d.log(`[daemon] pending wake queue full; dropped ${lost} oldest non-urgent reasons`);
    this.tells.answer(batch.entries?.map((e) => e.reason) ?? batch.reasons, { state: 'deferred', until: new Date(until).toISOString(), why });
  }

  private rejectHalted(batch: WakeBatch, restoreEntries: WakeReason[], said: string[], halt: HaltState, now: Date): void {
    // 紧急停止中：什么都不唤醒，触发器也不算触发过（resume 后该响的立刻响）。信号本身已进库，resume 之后的那次唤醒在"其他信号"里看得到
    if (now.getTime() - this.haltNotedAt > 3_600_000) {
      this.haltNotedAt = now.getTime();
      this.d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `紧急停止中，挡下唤醒：${batch.reasons.join('；').slice(0, 200)}`, meta: {} });
    }
    this.pending.restore(restoreEntries);
    this.tells.answer(said, { state: 'halted', why: halt.why });
  }

  // 评估此刻门禁（HALT、awake、推迟窗口、断线退避、网关可达性、守卫）；gatewayHold 返回后循环复查避免 TOCTOU
  private async evaluateGate(
    chief: WakerChief,
    batch: WakeBatch,
    now: Date,
  ): Promise<
    | { kind: 'halted'; halt: HaltState }
    | { kind: 'drop'; why: string }
    | { kind: 'defer'; until: Date; why: string }
    | { kind: 'pass'; awake: boolean; guardCtx: GuardContext; urgent: boolean }
  > {
    let gatewayChecked = false;
    let gatewayHeld: { until: Date; why: string } | null = null;
    while (true) {
      const halt = this.d.halted();
      if (halt) return { kind: 'halted', halt };
      const guardCtx = this.d.guard.context(now, this.d.attention());
      // 紧急是插队的资格，每天有上限：用完了这批照普通的排（退避、限流都算），不丢
      const urgent = batch.urgent && this.d.guard.canJump(guardCtx);
      if (chief.awake) return { kind: 'pass', awake: true, guardCtx, urgent };
      if (now.getTime() < this.deferredUntil && !urgent) {
        return { kind: 'defer', until: new Date(this.deferredUntil), why: '仍在推迟窗口内' };
      }
      const outageHeld = this.outage.holds(now.getTime(), urgent);
      if (outageHeld) return { kind: 'defer', ...outageHeld };
      if (!gatewayChecked) {
        gatewayChecked = true;
        gatewayHeld = await this.gatewayHold(now, urgent);
        continue;
      }
      if (gatewayHeld) return { kind: 'defer', ...gatewayHeld };
      const verdict = this.d.guard.check(guardCtx, batch.urgent);
      if (verdict.kind === 'pass') return { kind: 'pass', awake: false, guardCtx, urgent };
      return verdict;
    }
  }

  // 这一拍到期的原因（内建唤醒、触发器、心跳）：过门禁，叫醒心智或排队。排着队到点的在这里合并进来
  async process(fresh: WakeBatch[], now: Date): Promise<void> {
    const { store } = this.d;
    await this.noteGateway(now);
    const batches = [...fresh];
    this.handling++;
    try {
      const chief = this.d.chief();
      // 排着队的原因到点了（被推迟的、上次出错要补的）：心智没醒着、也没停着，就合并成一次唤醒
      if (!chief.awake && !this.d.halted()) {
        const waiting = this.pending.take(now);
        if (waiting) batches.unshift(waiting);
      }
      for (let batch of batches) {
        if (batch.deliver !== 'chief') { this.d.log(`[daemon] deliver ${batch.deliver} not supported yet`); continue; }
        let queuedEntries = batch.entries ? [...batch.entries] : [];
        let said = batch.entries?.map((e) => e.reason) ?? batch.reasons;
        let fired = !!batch.alreadyFired;
        const fireOnce = () => {
          if (fired) return;
          fired = true;
          this.markFired(batch.triggers, now);
        };
        const applyBlock = (gate: { kind: 'halted'; halt: HaltState } | { kind: 'drop'; why: string } | { kind: 'defer'; until: Date; why: string }) => {
          if (gate.kind === 'halted') {
            this.rejectHalted(batch, queuedEntries, said, gate.halt, now);
            return;
          }
          fireOnce();
          if (gate.kind === 'drop') {
            this.d.log(`[daemon] wake dropped: ${gate.why}`);
            if (/预算/.test(gate.why) && announceBudgetStop(store, now, gate.why)) this.d.inboxChanged();
            // 已经在排队的原因是要补的：守卫此刻不让醒不等于不要了，过半小时再看；等回音的人按推迟继续跟进。新来的照旧挡下
            if (batch.entries) { this.defer(batch, gate.why, now.getTime() + PENDING_RECHECK_MS, now); return; }
            this.tells.answer(said, { state: 'dropped', why: gate.why });
            store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `守卫挡下一次唤醒：${gate.why}（${batch.reasons.join('；').slice(0, 200)}）`, meta: {} });
            return;
          }
          this.deferredUntil = gate.until.getTime();
          this.defer(batch, gate.why, gate.until.getTime(), now);
          this.d.log(`[daemon] wake deferred to ${gate.until.toISOString().slice(11, 16)}: ${gate.why}`);
        };

        const gateBefore = await this.evaluateGate(chief, batch, now);
        if (gateBefore.kind !== 'pass') { applyBlock(gateBefore); continue; }

        const flags = {
          bootstrap: batch.triggers.includes(BOOTSTRAP_TRIGGER_ID),
          consolidation: batch.triggers.includes(CONSOLIDATION_TRIGGER_ID) || batch.triggers.includes(DEEP_CONSOLIDATION_TRIGGER_ID),
          deep: !batch.triggers.includes(CONSOLIDATION_TRIGGER_ID) && batch.triggers.includes(DEEP_CONSOLIDATION_TRIGGER_ID),
          heartbeat: batch.triggers.includes(HEARTBEAT.triggerId),
          cruise: batch.triggers.includes(CRUISE.triggerId) || batch.triggers.includes(SETTLED.triggerId),
          urgent: gateBefore.urgent,
          userInitiated: userInitiated(store, batch),
        };
        // 每日整理去重：今天已经成功整理过一次，排队或重启再触发就不再跑（11-16 凌晨 2 分钟内整理了两次，第二次白烧 7 万 token）。同一批里别的原因照常叫醒。深整理是另一轮，不按这个跳过
        if (flags.consolidation && !flags.deep && this.consolidatedToday(now)) {
          fireOnce();
          store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `今天的每日整理已经成功过，这次触发跳过：${batch.reasons.join('；').slice(0, 200)}`, meta: {} });
          const rest = this.pending.without(batch, CONSOLIDATION_TRIGGER_ID, now);
          if (!rest) continue;
          batch = rest;
          queuedEntries = rest.entries ? [...rest.entries] : [];
          said = batch.entries?.map((e) => e.reason) ?? batch.reasons;
          flags.consolidation = false;
        }
        // 深整理去重：近六天已经成功过一次就不再跑（重启、补跑可能重复触发）；同一批里别的原因照常叫醒
        if (flags.deep && this.deepDoneRecently(now)) {
          fireOnce();
          store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `本周的深度整理已经成功过，这次触发跳过：${batch.reasons.join('；').slice(0, 200)}`, meta: {} });
          const rest = this.pending.without(batch, DEEP_CONSOLIDATION_TRIGGER_ID, now);
          if (!rest) continue;
          batch = rest;
          queuedEntries = rest.entries ? [...rest.entries] : [];
          said = batch.entries?.map((e) => e.reason) ?? batch.reasons;
          flags.deep = false;
          flags.consolidation = batch.triggers.includes(CONSOLIDATION_TRIGGER_ID);
        }
        // 整理和冷启动是整轮的事，不能并入醒着的 turn：等这次唤醒结束再起
        if (gateBefore.awake && (flags.consolidation || flags.bootstrap)) {
          fireOnce();
          this.defer(batch, '心智正醒着，整理和冷启动等这次唤醒结束', now.getTime() + 15_000, now);
          continue;
        }
        // 现场先取完再入 flying / bound，避免 framing 等待期间正在进行的唤醒结束而误吞这批新原因
        const framing = await this.d.framing(batch.triggers, now, !!(flags.heartbeat || flags.cruise)).catch((e: unknown) => { this.d.log(`[daemon] framing failed: ${e instanceof Error ? e.message : e}`); return []; });

        // framing 返回后复查 HALT 与守卫：防期间发生 HALT，或 chief.awake 从 true 变为 false 后绕过安静时段/预算/退避守卫
        const gateAfter = await this.evaluateGate(chief, batch, now);
        if (gateAfter.kind !== 'pass') { applyBlock(gateAfter); continue; }
        if (gateAfter.awake && (flags.consolidation || flags.bootstrap)) {
          fireOnce();
          this.defer(batch, '心智正醒着，整理和冷启动等这次唤醒结束', now.getTime() + 15_000, now);
          continue;
        }

        const wasAwake = gateAfter.awake;
        const guardCtx = gateAfter.guardCtx;
        flags.urgent = gateAfter.urgent;

        // 反正要起一次新的唤醒：之前出错在排队的原因一起带上（整理、冷启动除外）
        const retryTaken: WakeReason[] = [];
        if (!wasAwake) {
          const beforeList = this.pending.list();
          const merged = this.pending.withRetries(batch, now, (e) => wholeRound(e.trigger));
          if (merged !== batch) {
            const afterReasons = new Set(this.pending.list().map((e) => e.reason));
            for (const e of beforeList) if (!afterReasons.has(e.reason)) retryTaken.push(e);
            batch = merged;
            flags.userInitiated = userInitiated(store, batch);
            said = batch.entries?.map((e) => e.reason) ?? batch.reasons;   // 并进来的补跑原因也算这次带着的，等回音的人才认得出
          }
        }
        // 有人在终端里等这句话的结果（antevoro tell）：告诉心智，它睡前说的话会原样回给那个人
        const attached = this.tells.expecting(said);
        let accepted = false;
        const commit = () => {
          if (accepted) return;
          accepted = true;
          fireOnce();
          this.pending.fly(batch, now);
          this.tells.carried(said);
        };
        try {
          await chief.wake({ ...this.d.context(flags, now), reasons: attached ? [...batch.reasons, TELL_WAITING] : batch.reasons, flags, guardCtx, terminalAttached: attached, ...(framing.length ? { framing } : {}), ...(wasAwake ? { injectOnly: true } : {}), onAccepted: commit });
          commit();
        } catch (e) {
          const haltNow = this.d.halted();
          if (e instanceof WakeHaltedError || (haltNow && !accepted)) {
            this.rejectHalted(batch, [...queuedEntries, ...retryTaken], said, haltNow ?? { at: now.toISOString(), why: '用户紧急停止', by: 'user' }, now);
            continue;
          }
          const msg = e instanceof Error ? e.message : String(e);
          this.d.log(`[daemon] wake failed: ${msg}`);
          // 递进醒着的那次时出的错（含旧唤醒同时收尾）：这批没送到，放回去一分钟后再试。新唤醒起到一半出的错已经由 ended 收过尾；连唤醒都没起来（线程建不了）的在这里收
          if (chief.awake || (wasAwake && !accepted)) {
            fireOnce();
            this.defer(batch, `递进心智正在进行的唤醒时出错：${msg.slice(0, 80)}`, now.getTime() + 60_000, now);
          } else {
            commit();
            if (this.pending.inFlight().length) this.ended(null, 'error', `唤醒没起来：${msg}`, false);
          }
        }
      }
    } finally { this.handling--; }
    // 兜底：没有唤醒在进行，却还有原因挂在"正被带着"里（某条路径漏了收尾）：放回队里，不让它等到下次重启
    if (!this.handling && !this.d.chief().awake && this.pending.inFlight().length) {
      const r = this.pending.recover('身体没给这批原因收尾', false, now);
      this.d.log(`[daemon] requeued ${r.requeued.length} stranded wake reasons`);
    }
  }

  // 一次唤醒结束（D74）：带着的原因正常就算送到；出错就放回队里按退避补，等回音的人当场得到答复。
  // 整理有自己的补法（把触发器往回拨），用户按停的不补。返回最早什么时候再试
  ended(wakeId: string | null, endedWith: 'sleep' | 'no_sleep' | 'error', outcome: string, worked: boolean): number | null {
    const { store } = this.d;
    const now = new Date();
    const wasPaused = this.outage.cruisePaused(now.getTime());
    const wait = this.outage.note(endedWith, outcome, now.getTime());
    this.persistPause();
    if (!wasPaused && this.outage.cruisePaused(now.getTime())) {
      this.d.log(`[daemon] thread systemError ${this.outage.sysErrors}x in a row; cruise and settled wakes paused until ${new Date(this.outage.cruisePausedUntil).toISOString().slice(11, 16)}`);
      store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `线程连着 ${this.outage.sysErrors} 次 systemError（网关对请求回 400）：巡航和你停手这两种唤醒暂停 60 分钟，任何一次唤醒成功就恢复。别的原因照常叫醒`, meta: {} });
    }
    if (wait) {
      this.d.log(`[daemon] wake errored ${this.outage.errors}× in a row; non-urgent wakes backed off ${wait / 60_000} min`);
      if (this.outage.shouldAnnounce()) { announceOutage(store, now, this.outage.errors, this.outage.lastError, this.pending.inFlight().length + this.pending.size); this.d.inboxChanged(); }
    } else if (endedWith !== 'error' && this.outage.errors === 0) clearOutage(store);
    const summary = wakeId ? summarizeWake(store, wakeId, this.d.lang?.() ?? 'en') : { did: [], said: null, items: [] };
    if (endedWith !== 'error' || /用户紧急停止/.test(outcome)) {
      this.pending.settle({ ok: true }, now);
      // 这次醒成了，说明模型连得上：清掉旧推迟窗口，之前出错排着队的下一拍就补
      if (endedWith !== 'error') {
        this.deferredUntil = 0;
        if (this.pending.releaseRetries()) this.d.soon(1000);
      }
      const w = wakeId ? store.getWake(wakeId) : null;
      this.tells.finished(endedWith === 'error' ? { state: 'failed', wakeId, error: outcome, retryAt: null, did: summary.did } : { state: 'done', wakeId: wakeId ?? '', seconds: Math.round((w?.durationMs ?? 0) / 1000), ...summary });
      return null;
    }
    const quick = /线程 systemError/.test(outcome);
    const offline = OFFLINE.test(outcome);   // 网关连不上：一分钟后再插队也没用，等身体看到它回来
    const retryAt = now.getTime() + (quick ? 5_000 : Math.max(wait, URGENT_RETRY_MS));
    const r = this.pending.settle({ ok: false, why: `${wakeId ?? '唤醒'} 出错：${outcome.slice(0, 120)}`, worked, retryAt, quick, offline }, now, (x) => x.trigger === CONSOLIDATION_TRIGGER_ID || selfRenewing(x.trigger));
    const next = r.requeued.length ? Math.min(...r.requeued.map((x) => x.notBefore)) : null;
    if (next !== null) this.d.log(`[daemon] wake failed; ${r.requeued.length} reasons requeued, retry at ${new Date(next).toISOString().slice(11, 19)}`);
    if (quick && next !== null) this.d.soon(5_100);
    if (r.gaveUp.length) { announceGiveUp(store, now, r.gaveUp, outcome); this.d.inboxChanged(); this.d.log(`[daemon] gave up on ${r.gaveUp.length} wake reasons after ${r.gaveUp[0]!.tries} tries`); }
    this.tells.finished({ state: 'failed', wakeId, error: outcome, retryAt: next !== null ? new Date(next).toISOString() : null, offline, did: summary.did });
    return next;
  }
}
