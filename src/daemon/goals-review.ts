import type { Store } from '../store/repo.ts';
import type { Goal, GuardValues } from '../shared/types.ts';
import { consecutiveAccepts, ceilingAt } from './record.ts';
import { describeScope } from './scope.ts';

// 目标的事实（product-design §3.3、§5.3）：daemon 不替心智决定目标的去留，但把该看的事实算出来放进摘要。
// 试用到期、做完了没标 done、长期没产出、连续被 Y 可以提升级：每条都是一句可核对的话。

export interface GoalReview { lines: string[]; stale: string[]; trialExpired: string[]; promotable: Array<{ goalId: string; accepts: number }> }

const IDLE_SMALL_MS = 6 * 3_600_000;       // 小目标最近一次落地之后这么久没派手、没有开着的条目：像做完了
const SILENT_TOP_DAYS = 14;                // 总目标这么多天没有被接受的产出
const PROMOTE_AFTER = 5;                   // 连续被 Y 这么多次且无 E/N/undo：可以提议升一级（§5.3，升级要用户 Y）

export function reviewGoals(store: Store, now: Date, guard: GuardValues): GoalReview {
  const lines: string[] = [];
  const stale: string[] = [];
  const trialExpired: string[] = [];
  const promotable: GoalReview['promotable'] = [];
  const nowMs = now.getTime();
  const open = store.listItems({ status: ['pending', 'published', 'held'] });
  const working = new Set(store.listHands({ state: ['working', 'queued'] }).map((h) => h.goalId));
  for (const g of store.listGoals()) {
    if (g.state === 'archived' || g.state === 'done') continue;
    if (g.kind === 'small') {
      const hasOpen = open.some((i) => i.goalId === g.id);
      const acceptedAgo = g.lastAcceptedAt ? nowMs - new Date(g.lastAcceptedAt).getTime() : null;
      if (g.state === 'trial' && g.trialUntil && new Date(g.trialUntil).getTime() <= nowMs) {
        trialExpired.push(g.id);
        lines.push(`${g.id} 试用期已过（${g.trialUntil.slice(0, 10)}）：战绩 Y${g.record.Y} N${g.record.N} E${g.record.E} undo${g.record.undo} 无视${g.record.ignored}。${g.record.Y > 0 && g.record.N + g.record.E + g.record.undo === 0 ? '被支持：做完了就标 done，还要推进就转 active' : g.record.Y === 0 ? '没有被接受的产出：归档，或改向' : '有支持也有否定：决定留、改向还是归档'}`);
      } else if (g.record.Y > 0 && !hasOpen && !working.has(g.id) && acceptedAgo !== null && acceptedAgo >= IDLE_SMALL_MS) {
        stale.push(g.id);
        lines.push(`${g.id} 最近一次落地在 ${Math.round(acceptedAgo / 3_600_000)} 小时前，之后没有派手、没有开着的条目：像是做完了，做完了就 update_goal(state: done)，没做完说清还差什么`);
      }
    } else if (g.by !== 'system') {
      const since = g.lastAcceptedAt ?? g.createdAt;
      const days = (nowMs - new Date(since).getTime()) / 86_400_000;
      if (days >= SILENT_TOP_DAYS) lines.push(`${g.id} 已 ${Math.floor(days)} 天没有被用户接受的产出（战绩 Y${g.record.Y} N${g.record.N} 无视${g.record.ignored}）：还值得推进吗？不值得就提议归档`);
    }
    const accepts = consecutiveAccepts(store, g.id);
    if (accepts >= PROMOTE_AFTER && g.record.undo === 0 && !ceilingAt(guard, now)) {
      promotable.push({ goalId: g.id, accepts });
      lines.push(`${g.id} 连续 ${accepts} 次被 Y、没有 E/N/撤销：可以用 update_goal 提议把某类能力升一级（L4 要说清哪类动作、什么范围），用户 Y 才生效`);
    }
  }
  if (guard.minTrialDays === 0 && trialExpired.length) lines.push('守卫 minTrialDays=0：试用期不限制改向');
  return { lines, stale, trialExpired, promotable };
}

export function describeGoalForDigest(g: Goal): string {
  const bits = [`${g.id} [${g.kind}, ${g.state}, by ${g.by}] ${g.statement}`];
  if (g.hypothesis) bits.push(`假设：${g.hypothesis.slice(0, 80)}`);
  if (g.serves.length) bits.push(`服务于 ${g.serves.join('、')}`);
  bits.push(`战绩 Y${g.record.Y} N${g.record.N} E${g.record.E}${g.record.undo ? ` undo${g.record.undo}` : ''}${g.record.ignored ? ` 无视${g.record.ignored}` : ''}`);
  if (g.kind === 'small' && g.trialUntil && g.state === 'trial') bits.push(`试用到 ${g.trialUntil.slice(0, 10)}`);
  const auth = Object.entries(g.authority).filter(([, l]) => l !== 'L2').map(([c, l]) => `${c}=${l}`);
  bits.push(`权威 ${auth.length ? `${auth.join(' ')}，其余 L2` : '全部 L2'}`);
  const l4 = Object.entries(g.authority).filter(([, l]) => l === 'L4').map(([c]) => `${c} 的范围 ${describeScope(g.scopes?.[c as keyof typeof g.scopes])}`);
  if (l4.length) bits.push(`L4 ${l4.join('；')}`);
  return bits.join(' —— ');
}
