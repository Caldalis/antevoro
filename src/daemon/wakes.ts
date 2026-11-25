import type { Signal, Attention } from '../shared/types.ts';
import type { Guard, GuardContext } from './guard.ts';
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
  // 默认的眼睛，不靠心智自己想起来订阅：有人单独 @ 你（@所有人太多，不算）；日程快开始（会前要用的东西要在会前备好）。显著度 1、不插队，守卫的每小时上限照管
  { id: 'builtin:lark.mentioned', match: (s) => s.type === 'lark.mentioned', reason: (s) => s.summary },
  { id: 'builtin:calendar.starting', match: (s) => s.type === 'calendar.starting', reason: (s) => s.summary },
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

// 巡航（接管）：按用户的注意状态定的间隔，不管有没有事发生，身体主动叫醒心智一次（Guard.cruiseDue）。原因里带着距上次醒多久和他此刻的状态
export const CRUISE: TriggerMatch = { triggerId: 'builtin:cruise', reason: '巡航', deliver: 'chief', coalesceMs: 0, salience: 1 };
const ATTENTION_WORD: Record<Attention, string> = { focused: '在专注', gap: '有空档', away: '不在电脑前' };
export const cruiseMatch = (attention: Attention, sinceMin: number): TriggerMatch => ({ ...CRUISE, reason: `巡航：距上次醒 ${sinceMin} 分钟，用户此刻${ATTENTION_WORD[attention]}` });

// 没有别的原因叫醒时身体自己判的唤醒：巡航到期先巡航，否则看 6 小时心跳。紧急停止中不巡航（心跳照旧到点，由闸门挡下并记一笔）
export function idleWake(guard: Pick<Guard, 'cruiseDue' | 'heartbeatDue'>, ctx: GuardContext, lastWakeTs: string | null, halted: boolean): TriggerMatch | null {
  if (!halted && lastWakeTs && guard.cruiseDue(ctx, lastWakeTs)) return cruiseMatch(ctx.attention, Math.round((ctx.now.getTime() - new Date(lastWakeTs).getTime()) / 60_000));
  return guard.heartbeatDue(ctx.now, lastWakeTs) ? HEARTBEAT : null;
}

// daemon 重启（开发循环、崩溃重拉）距上次醒太近不算事件：信号照常进库，只是不变成唤醒原因。第一次启动、隔得久的重启照常叫醒
export function dropRestartNoise(signals: Signal[], guard: Pick<Guard, 'restartIsNoise'>, now: Date, lastWakeTs: string | null): Signal[] {
  if (!guard.restartIsNoise(now, lastWakeTs)) return signals;
  return signals.filter((s) => s.type !== 'system.started');
}

export const isBuiltin = (triggerId: string): boolean => triggerId.startsWith('builtin:');
