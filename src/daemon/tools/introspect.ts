import type { ToolDef } from './types.ts';
import { obj, num, enumOf } from './types.ts';
import { join } from 'node:path';
import { reviewMemory } from '../memory-review.ts';
import { introspect as selfAccount } from '../introspection.ts';

// 第十九个工具（2026-10-31，阶段 III 第二批）：只读。两本账由身体算，整理摘要里也有；平时想看随时调。

export const introspect: ToolDef = {
  spec: {
    type: 'function', name: 'introspect',
    description: '看两本账。记忆的账：久没回想且可信度低的记忆、来源引用已不存在的、同一标签下疑似矛盾的候选对、取代链、易过期且久没核对的、高置信的易过期候选、声称"用户说"却没有近期用户信号佐证的、带引用记忆的原文摘录、体积。自省的账：近几天的唤醒数与没做任何决定的唤醒（按原因分）、每个有用决定背后的唤醒数并和上一个窗口比、被无视的条目、每档投递的反应率与中位延迟、用户几点看收件箱。只读，不改任何东西；据此调你的触发器、档位，或提议安静时段。',
    inputSchema: obj({
      what: enumOf(['memory', 'self', 'all'], '看哪本，默认 all'),
      days: num('自省的窗口天数，默认 7，上限 90', { minimum: 1, maximum: 90 }),
    }),
  },
  handle(a, ctx) {
    const what = a.what ?? 'all';
    const now = ctx.now();
    const out: Record<string, unknown> = { ok: true };
    if (what !== 'self') {
      const r = reviewMemory(ctx.store, now, [...ctx.workspace.roots, ...ctx.workspace.repos().map((repo) => repo.path)], null, ctx.home ? join(ctx.home, 'wakes') : null);
      out.memory = { lines: r.lines, stale: r.stale.slice(0, 40), dangling: r.dangling.slice(0, 40), conflicts: r.conflicts.slice(0, 20), chains: r.chains.slice(0, 20), volatile: r.volatile.slice(0, 20), volatile_candidates: r.volatileCandidates.slice(0, 20), unsupported_user_said: r.unsupportedUserSaid.slice(0, 20), evidence: r.evidence.slice(0, 12), volume: r.volume };
    }
    if (what !== 'memory') {
      const r = selfAccount(ctx.store, now, ctx.guard, a.days ?? 7, ctx.home ?? null);
      out.self = { lines: r.lines, window_days: r.windowDays, wakes: r.now.wakes, wakes_without_decision: r.now.wakesWithoutDecision, idle_wakes: r.idleWakes, wakes_per_useful_decision: r.now.wakesPerUsefulDecision, previous_wakes_per_useful_decision: r.previous.wakesPerUsefulDecision, ignored: r.ignored.slice(0, 20), tiers: r.now.tiers, channels: r.channels, inbox_hours: r.inboxHours, reaction_hours: r.reactionHours, dropped_by_guard: r.droppedByGuard, reactions: r.now.reactions, a_ratio: r.now.aRatio, candidate_confirm_rate: r.now.candidateConfirmRate };
    }
    return out as { ok: true };
  },
};
