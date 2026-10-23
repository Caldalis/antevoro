import type { Trigger, Signal, When } from '../shared/types.ts';

export interface TriggerMatch {
  triggerId: string;
  reason: string;
  deliver: string;
  coalesceMs: number;
}

export function matchTriggers(
  triggers: Trigger[],
  now: Date,
  signals: Signal[]
): TriggerMatch[] {
  const matches: TriggerMatch[] = [];
  const nowMs = now.getTime();

  for (const t of triggers) {
    if (t.state !== 'active') continue;

    // Check cooldown
    if (t.lastFiredAt) {
      const lastMs = new Date(t.lastFiredAt).getTime();
      if (nowMs - lastMs < t.cooldownMs) continue;
    }

    // Check expiry
    if (t.expiresAt && new Date(t.expiresAt).getTime() < nowMs) continue;

    // Check maxFires
    if (t.maxFires !== null && t.fires >= t.maxFires) continue;

    const match = checkWhen(t.when, now, signals);
    if (match) {
      matches.push({
        triggerId: t.id,
        reason: match,
        deliver: t.deliver,
        coalesceMs: t.coalesceMs,
      });
    }
  }

  return matches;
}

function checkWhen(when: When, now: Date, signals: Signal[]): string | null {
  if ('at' in when) {
    const target = new Date(when.at);
    if (now >= target) return `scheduled at ${when.at}`;
    return null;
  }

  if ('every' in when) {
    // Simplified: would need proper anchor handling
    return null; // TODO: implement periodic matching
  }

  if ('cron' in when) {
    // TODO: implement cron matching
    return null;
  }

  if ('signal' in when) {
    const { source, type, filter, minSalience } = when.signal;
    for (const sig of signals) {
      if (source && sig.source !== source) continue;
      if (sig.type !== type) continue;
      if (minSalience !== null && sig.salience < minSalience) continue;
      if (filter && !matchesFilter(sig, filter)) continue;
      return `signal ${sig.type} (salience ${sig.salience})`;
    }
    return null;
  }

  if ('state' in when) {
    // TODO: JSONPath query against state/*.json
    return null;
  }

  if ('script' in when) {
    // TODO: execute script and check output
    return null;
  }

  return null;
}

function matchesFilter(sig: Signal, filters: any[]): boolean {
  // TODO: implement filter matching
  return true;
}

export function coalesce(matches: TriggerMatch[]): Array<{ deliver: string; triggers: string[]; reasons: string[] }> {
  const groups = new Map<string, { triggers: string[]; reasons: string[] }>();

  for (const m of matches) {
    const key = m.deliver;
    if (!groups.has(key)) {
      groups.set(key, { triggers: [], reasons: [] });
    }
    const g = groups.get(key)!;
    g.triggers.push(m.triggerId);
    g.reasons.push(m.reason);
  }

  return Array.from(groups.entries()).map(([deliver, { triggers, reasons }]) => ({
    deliver,
    triggers,
    reasons,
  }));
}
