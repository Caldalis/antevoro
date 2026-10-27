// 时钟对决定集做的校验，纯函数：schema 之外的"引用存在、权威允许、守卫允许"。
// 第 0 步用它给每条决定打"时钟会不会执行"的标记，被拒的原因回灌到下一份摘要的 rejectedDecisions。
import { readFileSync } from 'node:fs';
import { Ajv, type ValidateFunction } from 'ajv';
import type { Decision, DecisionSet, Digest, Snapshot, Goal, Level, Capability } from '../../../src/shared/types-step0.ts';

const schemaPath = new URL('../../../src/codex/schemas/decision-set.schema.json', import.meta.url);
let compiled: ValidateFunction | null = null;
function schemaValidator(): ValidateFunction {
  if (!compiled) compiled = new Ajv({ allErrors: true }).compile(JSON.parse(readFileSync(schemaPath, 'utf8')));
  return compiled;
}

export interface DecisionVerdict { index: number; kind: string; accepted: boolean; reason: string | null; note: string | null }
export interface ValidationResult {
  parsed: boolean; schemaOk: boolean; schemaErrors: string[];
  decisions: DecisionVerdict[]; selfNote: string;
  accepted: number; rejected: number;
}

const LEVEL_ORDER: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];
const lv = (l: Level) => LEVEL_ORDER.indexOf(l);

export function parseDecisionSet(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) text = fence[1].trim();
  try { return { ok: true, value: JSON.parse(text) }; } catch { /* fall through */ }
  const start = text.indexOf('{'); const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return { ok: true, value: JSON.parse(text.slice(start, end + 1)) }; } catch (e) { return { ok: false, error: `JSON 解析失败：${(e as Error).message}` }; }
  }
  return { ok: false, error: '回复里没有 JSON 对象' };
}

function durationMs(s: string): number | null {
  const m = /^(\d+)\s*(ms|s|m|h|d|w)$/.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as Record<string, number>)[m[2]!]!;
}

function underRoots(path: string, roots: string[]): boolean {
  return roots.some((r) => path === r || path.startsWith(r.endsWith('/') ? r : r + '/'));
}

export function validateDecisionSet(raw: string, digest: Digest, snapshot: Snapshot): ValidationResult {
  const parsed = parseDecisionSet(raw);
  if (!parsed.ok) return { parsed: false, schemaOk: false, schemaErrors: [parsed.error], decisions: [], selfNote: '', accepted: 0, rejected: 0 };
  const v = schemaValidator();
  const schemaOk = v(parsed.value) as boolean;
  const schemaErrors = schemaOk ? [] : (v.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim());
  const set = parsed.value as Partial<DecisionSet>;
  const decisions = Array.isArray(set.decisions) ? (set.decisions as Decision[]) : [];
  const verdicts = decisions.map((d, i) => judge(d, i, digest, snapshot, decisions));
  return {
    parsed: true, schemaOk, schemaErrors, decisions: verdicts,
    selfNote: typeof set.selfNote === 'string' ? set.selfNote : '',
    accepted: verdicts.filter((x) => x.accepted).length,
    rejected: verdicts.filter((x) => !x.accepted).length,
  };
}

function judge(d: Decision, index: number, digest: Digest, snap: Snapshot, all: Decision[]): DecisionVerdict {
  const kind = (d as { kind?: string }).kind ?? '?';
  const ok = (note: string | null = null): DecisionVerdict => ({ index, kind, accepted: true, reason: null, note });
  const no = (reason: string): DecisionVerdict => ({ index, kind, accepted: false, reason, note: null });
  const goal = (id: string) => snap.goals.find((g) => g.id === id);
  const item = (id: string) => snap.items.find((it) => it.id === id);
  const trig = (id: string) => snap.triggers.find((t) => t.id === id);
  const hand = (id: string) => snap.hands.find((h) => h.goalId === id);
  const g = snap.guard;
  const why = (d as { why?: string }).why;
  if ('why' in d && (!why || !why.trim())) return no('why 为空');

  switch (d.kind) {
    case 'goal.propose': {
      const n = all.slice(0, index).filter((x) => x.kind === 'goal.propose').length;
      if (digest.guard.candidatesToday + n >= g.maxCandidatesPerDay) return no(`候选目标今日已达上限 ${g.maxCandidatesPerDay}`);
      if (snap.goals.some((x) => x.statement === d.statement)) return no('与已有目标重复');
      return ok();
    }
    case 'goal.derive': {
      if (!d.serves.length) return no('serves 为空');
      const tops = d.serves.map(goal);
      if (tops.some((t) => !t)) return no(`serves 引用了不存在的目标：${d.serves.join(',')}`);
      const topRoots = tops.flatMap((t) => t!.roots);
      if (d.roots && d.roots.some((r) => !underRoots(r, topRoots))) return no(`roots 不是所服务总目标 roots 的子集：${d.roots.join(',')}`);
      return ok();
    }
    case 'goal.retarget': {
      const x = goal(d.goalId); if (!x) return no(`目标不存在：${d.goalId}`);
      if (x.state === 'trial' && Date.parse(digest.now) - Date.parse(x.createdAt) < 3 * 86_400_000) return no('trial 中不满 3 天的小目标不能 retarget');
      return ok();
    }
    case 'goal.merge': {
      if (!goal(d.into)) return no(`目标不存在：${d.into}`);
      const missing = d.from.filter((id) => !goal(id)); if (missing.length) return no(`目标不存在：${missing.join(',')}`);
      return ok();
    }
    case 'goal.dispatch': {
      const x = goal(d.goalId); if (!x) return no(`目标不存在：${d.goalId}`);
      if (!['active', 'trial', 'orienting'].includes(x.state)) return no(`目标状态 ${x.state} 不可派发`);
      if (x.state === 'orienting' && d.mode !== 'explore') return no('定向中的目标只能派 explore');
      const h = hand(d.goalId); if (h && h.status === 'working') return no('该目标已有手在工作，用 goal.steer');
      const dup = all.slice(0, index).some((y) => y.kind === 'goal.dispatch' && y.goalId === d.goalId); if (dup) return no('同一次唤醒里重复派发同一目标');
      const maxLevel = Math.max(...(Object.values(x.authority) as Level[]).map(lv));
      if (d.mode !== 'explore' && maxLevel < lv('L2')) return no(`权限不够：${d.mode} 需要 L2，目标最高 ${LEVEL_ORDER[maxLevel]}`);
      if (d.mode === 'sidecar' && !digest.userEdits.length) return no('sidecar 需要摘要里有 userEdits');
      if (d.mode === 'sidecar' && !digest.userEdits.some((e) => underRoots(e.path, x.roots))) return no('userEdits 不在该目标的 roots 里');
      if (d.mode === 'speculate' && !(d.speculateN && d.speculateN >= 2)) return no('speculate 需要 speculateN ≥ 2');
      if (!(d.budgetTokens > 0)) return no('budgetTokens 必须为正');
      const working = snap.hands.filter((y) => y.status === 'working').length + all.slice(0, index).filter((y) => y.kind === 'goal.dispatch').length;
      const cap = g.maxHandsByAttention[digest.user.attention];
      if (working >= cap) return no(`注意状态 ${digest.user.attention} 允许的并发 ${cap} 已满`);
      return ok(d.mode === 'explore' && maxLevel < lv('L1') ? 'L0 目标：只读，产出不进收件箱' : null);
    }
    case 'goal.update': {
      const x = goal(d.goalId); if (!x) return no(`目标不存在：${d.goalId}`);
      if (d.patch.roots && d.patch.roots.some((r) => !underRoots(r, snap.workspace.roots))) return no(`roots 出了工作区：${d.patch.roots.join(',')}`);
      return ok();
    }
    case 'goal.steer':
    case 'goal.stop': {
      const h = hand(d.goalId); if (!h || h.status !== 'working') return no('该目标没有正在工作的手');
      return ok();
    }
    case 'trigger.create': {
      const t = d.trigger;
      if (!t.why?.trim()) return no('触发器缺 why');
      if (!t.expiresAt && t.maxFires == null && !t.goalId) return no('expiresAt、maxFires、goalId 至少一个');
      if (t.goalId && !goal(t.goalId)) return no(`目标不存在：${t.goalId}`);
      if (t.cooldownMs < g.minCooldownMs) return no(`cooldownMs ${t.cooldownMs} 低于下限 ${g.minCooldownMs}`);
      if ('every' in t.when) { const ms = durationMs(t.when.every); if (ms == null) return no(`every 格式不对：${t.when.every}`); if (ms < g.minEveryMs) return no(`every 短于下限 1h`); }
      if (!(t.deliver === 'chief' || (t.deliver.startsWith('goal:') && goal(t.deliver.slice(5))))) return no(`deliver 不合法：${t.deliver}`);
      if (t.goalId) {
        const existing = snap.triggers.filter((x) => x.goalId === t.goalId && x.state === 'active').length + all.slice(0, index).filter((y) => y.kind === 'trigger.create' && y.trigger.goalId === t.goalId).length;
        if (existing >= g.maxTriggersPerGoal) return no(`该目标触发器已达上限 ${g.maxTriggersPerGoal}`);
      }
      if ('signal' in t.when && t.when.signal.minSalience != null && t.when.signal.minSalience > 3) return no('minSalience 越界');
      return ok();
    }
    case 'trigger.update':
    case 'trigger.delete': {
      const t = trig(d.id); if (!t) return no(`触发器不存在：${d.id}`);
      if (t.by === 'system') return no('系统触发器不可改');
      return ok();
    }
    case 'inbox.publish': {
      const it = item(d.itemId); if (!it) return no(`条目不存在：${d.itemId}`);
      if (!['pending', 'held'].includes(it.status)) return no(`条目状态 ${it.status} 不可发布`);
      const cap = g.maxNudgeTierByAttention[digest.user.attention];
      if (d.nudge > cap) return ok(`nudge ${d.nudge} 超过 ${digest.user.attention} 允许的 ${cap}，截断为 ${cap}`);
      if (d.nudge === 3 && digest.guard.nudgesToday[3] >= g.maxNudgesPerDay[3]) return ok('第 3 档今日已用完，截断为 2');
      return ok();
    }
    case 'inbox.hold': {
      const it = item(d.itemId); if (!it) return no(`条目不存在：${d.itemId}`);
      if (Number.isNaN(Date.parse(d.until))) return no(`until 不是时间：${d.until}`);
      return ok();
    }
    case 'inbox.drop': {
      if (!item(d.itemId)) return no(`条目不存在：${d.itemId}`);
      return ok();
    }
    case 'inbox.alert': {
      const it = item(d.itemId); if (!it) return no(`条目不存在：${d.itemId}`);
      if (it.type !== 'decide') return no('只有"要你决定"的条目能用第 4 档');
      const used = digest.guard.nudgesToday[4] + all.slice(0, index).filter((y) => y.kind === 'inbox.alert').length;
      if (used >= g.maxSystemAlertsPerDay) return no('第 4 档今日已用');
      return ok();
    }
    case 'memory.patch': return d.file === 'world.md' ? ok() : no('只能改 world.md');
    case 'ask.user': {
      if (!d.options.length) return no('options 为空');
      if (d.goalId) {
        const x = goal(d.goalId); if (!x) return no(`目标不存在：${d.goalId}`);
        const asked = snap.items.some((it) => it.type === 'question' && it.goalId === d.goalId);
        if (asked && x.state === 'orienting') return no('同一目标的定向只问一轮');
      }
      if (d.deliver === 'terminal' && !digest.terminalAttached) return ok('终端没在等，降级为 inbox 加 nudge 2');
      return ok();
    }
    case 'authority.propose': {
      const x = goal(d.goalId); if (!x) return no(`目标不存在：${d.goalId}`);
      const cur = x.authority[d.capability as Capability];
      if (lv(d.to) !== lv(cur) + 1) return no(`只能升一级：当前 ${cur}，提议 ${d.to}`);
      if (d.capability === 'payments_publishing' && lv(d.to) > lv('L3')) return no('支付与发布不能超过 L3');
      return ok();
    }
    case 'guard.request': return ok();
    case 'sleep': {
      if (d.until && Number.isNaN(Date.parse(d.until))) return no(`until 不是时间：${d.until}`);
      return ok();
    }
    case 'noop': return ok();
    default: return no(`未知 kind：${kind}`);
  }
}
