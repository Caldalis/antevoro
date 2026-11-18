import type { Signal } from '../shared/types.ts';
import type { TriggerMatch } from './triggers.ts';

// 内建唤醒：闭合清单（architecture-v3 §4.7，D56）。加一条要加一条 D。
// chief.alarm 是心智自己写的触发器，走 triggers.ts；guard.heartbeat 由 tick 按 Guard.heartbeatDue 判定。

// 用户说的一句话变成的唤醒原因；antevoro tell 靠这句原文认出自己那句话被哪次唤醒带走（D75）
export const toldReason = (text: string): string => `用户说了一句话：${text}`;

const BUILTIN: Array<{ match: (s: Signal) => boolean; reason: (s: Signal) => string; id: string }> = [
  { id: 'builtin:user.told', match: (s) => s.type === 'user.told', reason: (s) => toldReason(s.summary) },
  { id: 'builtin:user.reacted', match: (s) => s.type === 'user.reacted', reason: (s) => `用户反应了：${s.summary}` },
  { id: 'builtin:hand', match: (s) => /^hand\.(finished|blocked|failed)$/.test(s.type), reason: (s) => `${s.summary}` },
  { id: 'builtin:system.started', match: (s) => s.type === 'system.started', reason: (s) => s.summary },
  // D72：收件箱里一条准备好的改动跟不上已经前进的目标分支（冲突，或跟上后验证红了），只有心智能决定重做还是撤
  { id: 'builtin:decide.stale', match: (s) => s.type === 'decide.stale', reason: (s) => s.summary },
];

export function matchBuiltinWakes(signals: Signal[]): TriggerMatch[] {
  const out: TriggerMatch[] = [];
  for (const s of signals) {
    const rule = BUILTIN.find((r) => r.match(s));
    if (!rule) continue;
    out.push({ triggerId: rule.id, reason: rule.reason(s), deliver: 'chief', coalesceMs: 0, salience: s.salience });
  }
  return out;
}

export const HEARTBEAT: TriggerMatch = { triggerId: 'builtin:heartbeat', reason: '太久没醒，身体确认一下你还在', deliver: 'chief', coalesceMs: 0, salience: 1 };

export const isBuiltin = (triggerId: string): boolean => triggerId.startsWith('builtin:');
