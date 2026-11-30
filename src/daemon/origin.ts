import type { Store } from '../store/repo.ts';
import type { WakeBatch } from './pending.ts';

// 一次唤醒是不是用户主动发起的。手的来源跟着派它的那次唤醒走；手做完叫醒心智的那次，要带着的原因全是用户主动派的手才继承，混着别的原因就按项目主动算
const TOLD = 'builtin:user.told';
const HAND = 'builtin:hand';
const HAND_REASON = /手 (hand-[a-z0-9]+-[a-z0-9]+) /;

export function userInitiated(store: Store, batch: Pick<WakeBatch, 'triggers' | 'reasons' | 'entries'>): boolean {
  if (batch.triggers.includes(TOLD)) return true;
  const entries: Array<{ trigger: string; reason: string }> = batch.entries ?? batch.reasons.map((reason, k) => ({ trigger: batch.triggers[k] ?? '', reason }));
  if (!entries.length || !entries.every((e) => e.trigger === HAND)) return false;
  return entries.every((e) => { const id = HAND_REASON.exec(e.reason)?.[1]; return !!id && store.getHand(id)?.origin === 'user'; });
}

export function originOfWake(store: Store, wakeId: string | null): 'user' | 'self' {
  return wakeId && store.getWake(wakeId)?.flags.userInitiated ? 'user' : 'self';
}
