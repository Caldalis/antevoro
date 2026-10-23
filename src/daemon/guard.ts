import type { GuardValues, Attention } from '../shared/types.ts';
import { DEFAULT_GUARD } from '../shared/types.ts';

export type GuardVerdict =
  | { kind: 'pass' }
  | { kind: 'defer'; until: Date; why: string }
  | { kind: 'drop'; why: string };

export interface GuardContext {
  now: Date;
  attention: Attention;
  wakesThisHour: number;
  urgentWakesToday: number;
  candidatesToday: number;
  nudgesToday: { 3: number; 4: number };
  dayTokensUsed: number;
  monthTokensUsed: number;
  urgent: boolean;
}

export class Guard {
  private values: GuardValues;

  constructor(values: Partial<GuardValues> = {}) {
    this.values = { ...DEFAULT_GUARD, ...values };
  }

  check(ctx: GuardContext): GuardVerdict {
    // Quiet hours
    if (this.inQuietHours(ctx.now)) {
      return { kind: 'drop', why: 'quiet hours' };
    }

    // Token budget
    if (ctx.dayTokensUsed >= this.values.dailyTokens) {
      return { kind: 'drop', why: 'daily token budget exhausted' };
    }
    if (ctx.monthTokensUsed >= this.values.monthlyTokens) {
      return { kind: 'drop', why: 'monthly token budget exhausted' };
    }

    // Urgent wakes can bypass hourly limit but not daily urgent limit
    if (ctx.urgent) {
      if (ctx.urgentWakesToday >= this.values.maxUrgentWakesPerDay) {
        return { kind: 'drop', why: 'urgent wake limit reached' };
      }
      // Bypass hourly check
      return { kind: 'pass' };
    }

    // Normal wake: check hourly limit
    if (ctx.wakesThisHour >= this.values.maxChiefWakesPerHour) {
      const nextHour = new Date(ctx.now);
      nextHour.setHours(nextHour.getHours() + 1, 0, 0, 0);
      return { kind: 'defer', until: nextHour, why: 'hourly wake limit reached' };
    }

    return { kind: 'pass' };
  }

  private inQuietHours(now: Date): boolean {
    const hhmm = now.toTimeString().slice(0, 5);
    for (const { from, to } of this.values.quietHours) {
      if (from <= to) {
        if (hhmm >= from && hhmm < to) return true;
      } else {
        // Crosses midnight
        if (hhmm >= from || hhmm < to) return true;
      }
    }
    return false;
  }

  getValues(): GuardValues {
    return { ...this.values };
  }

  update(patch: Partial<GuardValues>): void {
    this.values = { ...this.values, ...patch };
  }
}
