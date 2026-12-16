import type { GuardValues, Attention } from '../shared/types.ts';
import { DEFAULT_GUARD, TRUST_MODES, type TrustMode } from '../shared/types.ts';
import type { Store } from '../store/repo.ts';
import { ceilingAt, type Ceiling } from './record.ts';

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

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonNegFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

// 守卫键的强类型与取值范围校验：拒绝 null、NaN、缺子键、非法 HH:MM，防止写入坏值拖垮主循环或启动
export function validateGuardValue(key: string, value: unknown): string | null {
  if (!Object.hasOwn(DEFAULT_GUARD, key)) return `没有叫 ${key} 的守卫键；有：${Object.keys(DEFAULT_GUARD).join('、')}`;
  if (key === 'authorityCeiling') return typeof value === 'string' && (value === '' || /^L[0-4]$/.test(value)) ? null : 'authorityCeiling 只能是 L0 到 L4，或空串表示没有上限';
  if (key === 'authorityCeilingUntil') return typeof value === 'string' && (value === '' || !Number.isNaN(new Date(value).getTime())) ? null : 'authorityCeilingUntil 要是 ISO 时刻，或空串';
  if (key === 'trustMode') return typeof value === 'string' && TRUST_MODES.includes(value as TrustMode) ? null : 'trustMode 只能是 auto、open 或 bypass';
  if (key === 'userTaskAccess') return value === 'default' || value === 'open' ? null : 'userTaskAccess 只能是 default 或 open';
  if (key === 'consolidationAt') return typeof value === 'string' && HHMM_RE.test(value) ? null : 'consolidationAt 必须是 HH:MM（00:00 到 23:59）';
  if (key === 'quietHours') {
    if (!Array.isArray(value)) return 'quietHours 的值应为 array';
    for (const item of value) {
      if (!isPlainObject(item) || typeof item.from !== 'string' || typeof item.to !== 'string' || !HHMM_RE.test(item.from) || !HHMM_RE.test(item.to)) {
        return 'quietHours 每项必须是 { from: "HH:MM", to: "HH:MM" }';
      }
    }
    return null;
  }
  if (key === 'maxHandsByAttention' || key === 'maxNudgeTierByAttention' || key === 'cruiseEveryMin') {
    if (!isPlainObject(value)) return `${key} 的值应为非空对象`;
    for (const k of ['focused', 'gap', 'away'] as const) {
      const n = value[k];
      if (!isNonNegFinite(n) || (key === 'maxNudgeTierByAttention' && n > 4)) return `${key}.${k} 必须是合法非负数字`;
    }
    return null;
  }
  if (key === 'maxNudgesPerDay') {
    if (!isPlainObject(value)) return 'maxNudgesPerDay 的值应为非空对象';
    for (const k of ['3', '4'] as const) {
      if (!isNonNegFinite(value[k])) return `maxNudgesPerDay.${k} 必须是合法非负数字`;
    }
    return null;
  }
  if (!isNonNegFinite(value)) return `${key} 的值应为非负数字`;
  if (key === 'adversaryR2Rate' && value > 1) return 'adversaryR2Rate 必须在 0 到 1 之间';
  return null;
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
    const out: Record<string, unknown> = { ...DEFAULT_GUARD };
    for (const [k, v] of Object.entries(this.configOverrides)) {
      if (k === 'trustMode' || k === 'userTaskAccess') continue;   // 放开的档只认用户在界面或 CLI 里设的，config.toml 里写了不算
      if (validateGuardValue(k, v) === null) out[k] = v;
    }
    for (const key of Object.keys(DEFAULT_GUARD)) {
      const raw = this.store.getGuard(key);
      if (raw === null) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { parsed = raw; }
      if (validateGuardValue(key, parsed) === null) out[key] = parsed;
    }
    if (!TRUST_MODES.includes(out.trustMode as TrustMode)) out.trustMode = DEFAULT_GUARD.trustMode;
    if (out.userTaskAccess !== 'open') out.userTaskAccess = DEFAULT_GUARD.userTaskAccess;
    return out as unknown as GuardValues;
  }

  // 改一条守卫值。进经历：回放要知道那一刻的上限，用户要能查谁什么时候改的
  set(key: keyof GuardValues, value: unknown, by: 'user' | 'chief' | 'system' = 'user', why = ''): void {
    const err = validateGuardValue(key, value);
    if (err) throw new Error(err);
    const before = (this.values() as unknown as Record<string, unknown>)[key];
    this.store.setGuard(key, JSON.stringify(value));
    this.store.appendEpisode({ ts: new Date().toISOString(), kind: 'system', refId: null, text: `守卫 ${key}：${JSON.stringify(before)} → ${JSON.stringify(value)}${why ? `。${why}` : ''}（${by === 'user' ? '用户改的' : by === 'chief' ? '心智提议、用户 Y 的' : '系统'}）`, meta: { guardKey: key, value, by } });
  }

  // 阶段门：所有目标在全部能力上的有效等级不超过它；到期自动解除（product-design §5.3）
  ceiling(now: Date): Ceiling | null { return ceilingAt(this.values(), now); }

  // 上限本身有没有到期，不看权限模式：非自动档把上限暂停了，但它的到期照常按时刻算
  ceilingByClock(now: Date): Ceiling | null { const v = this.values(); return ceilingAt({ authorityCeiling: v.authorityCeiling, authorityCeilingUntil: v.authorityCeilingUntil }, now); }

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
    // 紧急是插队的资格（越过每小时上限与退避），每天有上限。用完了不是不叫：照普通的唤醒排队。
    // 之前是直接丢掉：一天里第 7 句 tell 没有任何人听到（第六轮模拟撞上）
    const spent = urgent && ctx.urgentWakesToday >= v.maxUrgentWakesPerDay;
    if (urgent && !spent) return { kind: 'pass' };
    if (ctx.wakesThisHour >= v.maxChiefWakesPerHour) {
      const until = new Date(ctx.now.getTime() + 15 * 60_000);
      return { kind: 'defer', until, why: `本小时唤醒已达 ${v.maxChiefWakesPerHour}${spent ? `（今天插队的 ${v.maxUrgentWakesPerDay} 次已用完，这次照普通的排）` : ''}` };
    }
    return { kind: 'pass' };
  }

  // 守卫兜底心跳：太久没醒就叫一次（§4.7）
  // 这批还有没有插队的资格
  canJump(ctx: GuardContext): boolean { return ctx.urgentWakesToday < this.values().maxUrgentWakesPerDay; }

  heartbeatDue(now: Date, lastWakeTs: string | null): boolean {
    const v = this.values();
    if (!lastWakeTs) return true;
    return now.getTime() - new Date(lastWakeTs).getTime() >= v.maxChiefSilenceHours * 3_600_000;
  }

  // 巡航（接管）：不管有没有事发生，按用户此刻的注意状态定的间隔，身体主动叫醒心智一次。
  // 从没醒过的归冷启动管；安静时段、预算用完、本小时已醒够时不算到期：到期了也叫不成，每拍挡一次只会刷屏
  cruiseDue(ctx: GuardContext, lastWakeTs: string | null): boolean {
    const v = this.values();
    const every = v.cruiseEveryMin[ctx.attention];
    if (!lastWakeTs || !every || every <= 0) return false;
    if (!this.canWakeNow(ctx)) return false;
    return ctx.now.getTime() - new Date(lastWakeTs).getTime() >= every * 60_000;
  }

  // 此刻叫得成心智吗：安静时段、预算用完、本小时已醒够都叫不成。身体主动叫之前先问一句，免得每拍被挡一次、刷屏
  canWakeNow(ctx: GuardContext): boolean {
    const v = this.values();
    return !(this.inQuietHours(ctx.now, v) || ctx.dayTokensUsed >= v.dailyTokens || ctx.monthTokensUsed >= v.monthlyTokens || ctx.wakesThisHour >= v.maxChiefWakesPerHour);
  }

  // daemon 重启（开发循环、崩溃重拉）距上次醒太近就不算事件：11-25 一次连着重启十几次，叫醒了十几次，白烧 4M token
  restartIsNoise(now: Date, lastWakeTs: string | null): boolean {
    const m = this.values().restartQuietMin;
    return m > 0 && !!lastWakeTs && now.getTime() - new Date(lastWakeTs).getTime() < m * 60_000;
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

// 今天本地时间 HH:MM 的那个时刻；过了就是明天的；非法格式回退 03:30 避免 Invalid Date
export function nextLocalTime(hhmm: string, now: Date): Date {
  const m = HHMM_RE.exec(hhmm);
  const h = m ? Number(m[1]) : 3;
  const min = m ? Number(m[2]) : 30;
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
  return t;
}
