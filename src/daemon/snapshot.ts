import type { Store } from '../store/repo.ts';
import type { Guard } from './guard.ts';
import type { Attention, InboxItem } from '../shared/types.ts';
import type { PerceptionSnapshot } from './perception.ts';
import type { LarkSnapshot } from './sources/lark.ts';
import type { HaltState } from './halt.ts';

// 给 socket 的 status / subscribe 用的结构化快照：壳一连上就能画，不用自己读库。只读、不调模型。

export interface SnapshotInput {
  store: Store; guard: Guard; now: Date; attention: { state: Attention; idleMinutes: number | null };
  halt: HaltState | null; chief: { threadId: string | null; awake: boolean }; perception: PerceptionSnapshot | null; lark: LarkSnapshot | null;
  badge: string; takeover: { queued: string[]; running: string | null }; darkWake: boolean;
}

export function buildSnapshot(x: SnapshotInput): Record<string, unknown> {
  const ctx = x.guard.context(x.now, x.attention.state);
  const v = x.guard.values();
  const brief = (i: InboxItem) => ({ id: i.id, type: i.type, status: i.status, title: i.title, badges: i.badges, rLevel: i.rLevel, nudge: i.nudge, goalId: i.goalId, whyNow: i.whyNow, publishedAt: i.publishedAt, options: i.options });
  const lastWake = x.store.listWakes(1)[0];
  return {
    ts: x.now.toISOString(), pid: process.pid,
    halted: x.halt ? { at: x.halt.at, why: x.halt.why } : null,
    darkWake: x.darkWake,
    attention: x.attention,
    chief: { threadId: x.chief.threadId, awake: x.chief.awake, lastWake: lastWake ? { id: lastWake.id, ts: lastWake.ts, endedWith: lastWake.endedWith, outcome: lastWake.outcome?.slice(0, 300) ?? null } : null },
    hands: x.store.listHands({ state: ['working', 'queued'] }).map((h) => ({ id: h.id, state: h.state, what: h.what, goalId: h.goalId, isolation: h.isolation, startedAt: h.startedAt })),
    inbox: { badge: x.badge, items: x.store.listItems({ status: ['published', 'held'] }).slice(0, 50).map(brief) },
    budget: { dayTokens: ctx.dayTokensUsed, dailyTokens: v.dailyTokens, monthTokens: ctx.monthTokensUsed, monthlyTokens: v.monthlyTokens, wakesThisHour: ctx.wakesThisHour, maxWakesPerHour: v.maxChiefWakesPerHour },
    ceiling: x.guard.ceiling(x.now),
    perception: x.perception, lark: x.lark,
    takeover: x.takeover,
  };
}
