import type { Digest, Snapshot, Goal, Trigger, InboxItem, HandState, AttentionEntry, Signal } from '../shared/types.ts';

export function renderDigest(
  wakeId: string,
  now: Date,
  lastWakeTs: Date | null,
  triggers: Array<{ id: string; why: string }>,
  signals: Signal[],
  snapshot: Snapshot,
  urgent: boolean,
  bootstrap: boolean
): Digest {
  const sinceLastWakeMs = lastWakeTs ? now.getTime() - lastWakeTs.getTime() : 0;

  // Derive attention state
  const attention = deriveAttention(snapshot.attention, now);

  // Count recent reactions
  const lastWakeStr = lastWakeTs?.toISOString() ?? new Date(0).toISOString();
  const reactionsSinceLastWake = snapshot.items.filter(
    i => i.reactedAt && i.reactedAt > lastWakeStr
  ).length;

  // Inbox stats
  const pending = snapshot.items.filter(i => i.status === 'pending').length;
  const publishedUnread = snapshot.items.filter(i => i.status === 'published').length;
  const held = snapshot.items.filter(i => i.status === 'held').length;
  const roundOpen = snapshot.items.some(i => i.status === 'published');

  // Budget usage (simplified)
  const dayUsedPct = 0; // TODO: calculate from ledger
  const monthUsedPct = 0;

  // Guard counters (simplified)
  const wakesThisHour = 0; // TODO: count from wakes table
  const urgentWakesToday = 0;
  const candidatesToday = 0;
  const nudgesToday = { 3: 0, 4: 0 };

  // Recent self notes (from last N wakes)
  const recentSelfNotes: Array<{ wakeId: string; ts: string; note: string }> = [];

  // Feedback notes (from reactions since last wake)
  const feedbackNotes: string[] = [];

  // Pointers (suggest what to read)
  const pointers: string[] = ['memory/world.md', 'memory/known.md'];

  // Rejected decisions (from last wake)
  const rejectedDecisions: Array<{ kind: string; why: string }> = [];

  // Orienting state
  const orienting = snapshot.goals.find(g => g.state === 'orienting');

  // User edits
  const userEdits: Array<{ path: string; ts: string }> = [];

  // Last inbox read
  const lastInboxRead = snapshot.attention[0]?.inboxReadAt ?? null;

  const digest: Digest = {
    wakeId,
    now: now.toISOString(),
    sinceLastWakeMs,
    reason: {
      triggers,
      signals: signals.map(s => ({ ...s })),
    },
    user: {
      attention,
      idleMinutes: deriveIdleMinutes(snapshot.attention, now),
      lastInboxReadAt: lastInboxRead,
      reactionsSinceLastWake,
    },
    hands: snapshot.hands,
    inbox: {
      pending,
      publishedUnread,
      roundOpen,
      heldUntilNextRound: held,
    },
    budget: {
      dayUsedPct,
      monthUsedPct,
      dayTokens: snapshot.guard.dailyTokens,
    },
    guard: {
      wakesThisHour,
      urgentWakesToday,
      candidatesToday,
      nudgesToday,
      quietUntil: null,
    },
    pointers,
    recentSelfNotes,
    feedbackNotes,
    rejectedDecisions,
    urgent,
    bootstrap,
    orienting: orienting
      ? { goalId: orienting.id, observation: null }
      : null,
    userEdits,
    terminalAttached: false,
  };

  return digest;
}

function deriveAttention(entries: AttentionEntry[], now: Date): 'focused' | 'gap' | 'away' {
  if (entries.length === 0) return 'away';
  const latest = entries[0];
  if (!latest) return 'away';
  return latest.state;
}

function deriveIdleMinutes(entries: AttentionEntry[], now: Date): number {
  if (entries.length === 0) return 0;
  const latest = entries[0];
  if (!latest || latest.state !== 'away') return 0;
  const idleMs = now.getTime() - new Date(latest.ts).getTime();
  return Math.floor(idleMs / 60000);
}

export function renderDigestText(digest: Digest): string {
  const lines: string[] = [];
  lines.push(`# Wake ${digest.wakeId}`);
  lines.push(`时间：${digest.now}`);
  lines.push(`距上次：${Math.floor(digest.sinceLastWakeMs / 1000)}s`);
  lines.push('');
  lines.push('## 唤醒原因');
  for (const t of digest.reason.triggers) {
    lines.push(`- 触发器 ${t.id}: ${t.why}`);
  }
  for (const s of digest.reason.signals) {
    lines.push(`- 信号 ${s.type} (salience ${s.salience}): ${s.summary}`);
  }
  lines.push('');
  lines.push('## 用户状态');
  lines.push(`注意力：${digest.user.attention}，空闲 ${digest.user.idleMinutes} 分钟`);
  lines.push(`反应：${digest.user.reactionsSinceLastWake} 条`);
  lines.push('');
  lines.push('## 收件箱');
  lines.push(`待发布：${digest.inbox.pending}，已发布未读：${digest.inbox.publishedUnread}`);
  lines.push('');
  lines.push('## 手');
  for (const h of digest.hands) {
    lines.push(`- ${h.goalId}: ${h.status} (${h.mode ?? 'idle'})`);
  }
  lines.push('');
  lines.push('## 预算');
  lines.push(`日：${digest.budget.dayUsedPct}%，月：${digest.budget.monthUsedPct}%`);
  return lines.join('\n');
}
