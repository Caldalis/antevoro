import type { GuardValues, Attention } from '../shared/types.ts';
import { DEFAULT_GUARD } from '../shared/types.ts';
import type { Store } from '../store/repo.ts';

// 硬约束（architecture-v3 §4.4）。规则在代码里，值在 guard 表里（config.toml 给初值），计数来自库，不是写死的 0。

export type GuardVerdict = { kind: 'pass' } | { kind: 'defer'; until: Date; why: string } | { kind: 'drop'; why: string };

export interface GuardContext {
  now: Date;
  attention: Attention;
  wakesThisHour: number;
  urgentWakesToday: number;
  candidatesToday: number;
  nudgesToday: { 3: number; 4: number };
  dayTokensUsed: number;
  monthTokensUsed: number;
}

export class Guard {
  private store: Store;
  private configOverrides: Partial<GuardValues>;
  constructor(store: Store, configOverrides: Record<string, unknown> = {}) {
    this.store = store;
    this.configOverrides = configOverrides as Partial<GuardValues>;
  }

  // 优先级：guard 表（用户或经条目改过的）> config.toml > 默认
  values(): GuardValues {
    const out: Record<string, unknown> = { ...DEFAULT_GUARD, ...this.configOverrides };
    for (const key of Object.keys(DEFAULT_GUARD)) {
      const raw = this.store.getGuard(key);
      if (raw === null) continue;
      try { out[key] = JSON.parse(raw); } catch { out[key] = raw; }
    }
    return out as unknown as GuardValues;
  }

  set(key: keyof GuardValues, value: unknown): void {
    this.store.setGuard(key, JSON.stringify(value));
  }

  context(now: Date, attention: Attention): GuardContext {
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    const dayStart = startOfLocalDay(now).toISOString();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    return {
      now, attention,
      wakesThisHour: this.store.countWakesSince(hourAgo),
      urgentWakesToday: this.store.countWakesSince(dayStart, true),
      candidatesToday: this.store.countItemsSince('candidate', dayStart),
      nudgesToday: { 3: this.store.countNudgesSince(3, dayStart), 4: this.store.countNudgesSince(4, dayStart) },
      dayTokensUsed: this.store.tokensSince(dayStart),
      monthTokensUsed: this.store.tokensSince(monthStart),
    };
  }

  check(ctx: GuardContext, urgent: boolean): GuardVerdict {
    const v = this.values();
    if (this.inQuietHours(ctx.now, v)) return { kind: 'drop', why: '安静时段' };
    if (ctx.dayTokensUsed >= v.dailyTokens) return { kind: 'drop', why: `今日 token 预算用完（${ctx.dayTokensUsed} / ${v.dailyTokens}）` };
    if (ctx.monthTokensUsed >= v.monthlyTokens) return { kind: 'drop', why: `本月 token 预算用完（${ctx.monthTokensUsed} / ${v.monthlyTokens}）` };
    if (urgent) {
      if (ctx.urgentWakesToday >= v.maxUrgentWakesPerDay) return { kind: 'drop', why: `今日紧急唤醒已达 ${v.maxUrgentWakesPerDay}` };
      return { kind: 'pass' };
    }
    if (ctx.wakesThisHour >= v.maxChiefWakesPerHour) {
      const until = new Date(ctx.now.getTime() + 15 * 60_000);
      return { kind: 'defer', until, why: `本小时唤醒已达 ${v.maxChiefWakesPerHour}` };
    }
    return { kind: 'pass' };
  }

  // 守卫兜底心跳：太久没醒就叫一次（§4.7）
  heartbeatDue(now: Date, lastWakeTs: string | null): boolean {
    const v = this.values();
    if (!lastWakeTs) return true;
    return now.getTime() - new Date(lastWakeTs).getTime() >= v.maxChiefSilenceHours * 3_600_000;
  }

  maxNudgeTier(attention: Attention): number {
    return this.values().maxNudgeTierByAttention[attention];
  }

  private inQuietHours(now: Date, v: GuardValues): boolean {
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    for (const { from, to } of v.quietHours) {
      if (from <= to ? hhmm >= from && hhmm < to : hhmm >= from || hhmm < to) return true;
    }
    return false;
  }
}

export function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// 今天本地时间 HH:MM 的那个时刻；过了就是明天的
export function nextLocalTime(hhmm: string, now: Date): Date {
  const [h, m] = hhmm.split(':').map(Number);
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h ?? 3, m ?? 30);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
  return t;
}
