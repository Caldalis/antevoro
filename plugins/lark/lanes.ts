import type { LarkQuery } from './cli.ts';
import { describeWhen } from './cli.ts';
import { pollCalendar, pollMeetings, pollMentions } from './polls.ts';
import type { LaneName, Mem } from './polls.ts';

// 三路的状态、节奏和对 daemon 的汇报：健康、一行状态、进摘要的几行、专注与否

const MISSING_RETRY_MS = 30 * 60_000;
const ERROR_RETRY_MS = 10 * 60_000;
const FAILS_BEFORE_ERROR = 3;   // 连着失败这么多次才说出错：偶尔一次网络抖动不进收件箱
const LABEL: Record<LaneName, string> = { calendar: '日程', meetings: '会议', mentions: '@' };

interface Lane { enabled: boolean; ok: boolean | null; error: string | null; missing: string[]; fails: number; nextAt: number }
export interface LanesDeps { config: Record<string, unknown>; exclude: string[]; query: LarkQuery; out: (o: Record<string, unknown>) => void; extra?: () => string | null }

const flag = (v: unknown): boolean => v !== false;
const num = (v: unknown, min: number, d: number): number => (typeof v === 'number' && v >= min ? v : d);

export class Lanes {
  openId: string | null = null;
  private d: LanesDeps;
  private lanes: Record<LaneName, Lane>;
  private every: { calendar: number; meetings: number; mentions: number; lookahead: number };
  private mem: Mem = { events: [], calendarSeen: false, meeting: null, mentionSince: Date.now() - 30 * 60_000 };
  private seen = new Set<string>();
  private identityOk = false;
  private identityAt = 0;
  private identityErr: string | null = null;
  private polling = false;
  private focused = false;
  private lastHealth = '';

  constructor(deps: LanesDeps) {
    this.d = deps;
    const c = deps.config;
    const lane = (on: boolean): Lane => ({ enabled: on, ok: null, error: null, missing: [], fails: 0, nextAt: 0 });
    this.lanes = { calendar: lane(flag(c.calendar)), meetings: lane(flag(c.meetings)), mentions: lane(flag(c.mentions)) };
    this.every = { calendar: num(c.calendar_every_min, 1, 15) * 60_000, meetings: num(c.meetings_every_sec, 30, 120) * 1000, mentions: num(c.mentions_every_min, 1, 5) * 60_000, lookahead: num(c.calendar_lookahead_hours, 1, 36) };
  }

  // 每拍一次：到点的那一路才真的调 lark-cli；不重叠
  async poll(now: Date): Promise<void> {
    if (!this.polling) {
      this.polling = true;
      try { await this.round(now); } catch (e) { process.stderr.write(`轮询出错：${e instanceof Error ? e.message : e}\n`); } finally { this.polling = false; }
    }
    this.report(now);
  }

  private async round(now: Date): Promise<void> {
    const t = now.getTime();
    if (!this.identityOk) {
      if (this.identityAt && t - this.identityAt < ERROR_RETRY_MS) return;
      if (!(await this.ensureIdentity(now))) return;
    }
    const due = (l: Lane): boolean => l.enabled && t >= l.nextAt;
    const { meetings, calendar, mentions } = this.lanes;
    if (due(meetings)) await pollMeetings(this, this.mem, now, this.every.meetings);
    if (due(calendar)) await pollCalendar(this, this.mem, now, this.every.lookahead, this.every.calendar);
    if (due(mentions)) await pollMentions(this, this.mem, now, this.every.mentions);
  }

  // lark-cli 的用户身份在不在：不在三路都停，十分钟后再看；在就记下 open_id（分辨点名与 @所有人要靠它）
  private async ensureIdentity(now: Date): Promise<boolean> {
    const who = await this.d.query(['auth', 'status']);
    this.identityAt = now.getTime();
    const user = (who.data?.identities as { user?: { openId?: string; available?: boolean; status?: string } } | undefined)?.user;
    if (who.ok && user?.available) { this.identityOk = true; this.identityErr = null; this.openId = user.openId ?? null; return true; }
    this.identityErr = who.error?.message ?? `lark-cli 用户身份不可用（${user?.status ?? '未登录'}）`;
    return false;
  }

  async run(lane: LaneName, args: string[], now: Date, everyMs: number): Promise<Record<string, unknown> | null> {
    const L = this.lanes[lane];
    const r = await this.d.query(args);
    const t = now.getTime();
    if (r.ok) { L.ok = true; L.error = null; L.missing = []; L.fails = 0; L.nextAt = t + everyMs; return r.data ?? {}; }
    L.ok = false;
    L.error = r.error?.message ?? 'lark-cli 失败';
    if (r.error?.subtype === 'missing_scope') { L.missing = r.error.missingScopes; L.nextAt = t + MISSING_RETRY_MS; }
    else { L.missing = []; L.fails++; L.nextAt = t + ERROR_RETRY_MS; process.stderr.write(`${LABEL[lane]}失败：${L.error.slice(0, 200)}\n`); }
    return null;
  }

  emit(type: string, key: string, summary: string, salience: 1 | 2): void {
    if (this.seen.size > 5000) this.seen.clear();
    this.seen.add(key);
    this.d.out({ t: 'signal', type, key, summary: summary.slice(0, 600), salience });
  }

  emitted(key: string): boolean { return this.seen.has(key); }

  focus(on: boolean, why: string): void {
    if (this.focused === on) return;
    this.focused = on;
    this.d.out({ t: 'attention', focused: on, why });
  }

  excluded(...names: Array<string | null>): boolean {
    return names.some((n) => !!n && this.d.exclude.some((x) => !!x && n.toLowerCase().includes(x.toLowerCase())));
  }

  private report(now: Date): void {
    const entries = Object.entries(this.lanes) as Array<[LaneName, Lane]>;
    const missing = [...new Set(entries.flatMap(([, l]) => l.missing))];
    const down = entries.filter(([, l]) => l.enabled && (l.missing.length > 0 || l.fails >= FAILS_BEFORE_ERROR)).map(([n]) => LABEL[n]);
    if (this.identityAt) {
      const h = !this.identityOk
        ? { status: 'needs_auth', detail: this.identityErr ?? 'lark-cli 用户身份不可用', hint: '在终端跑 lark-cli auth login 登录飞书用户身份，登好后十分钟内自动接上' }
        : missing.length
          ? { status: 'needs_auth', detail: `缺授权 ${missing.join(' ')}（${down.join('、')}没在跑）`, hint: `在终端跑 lark-cli auth login --scope '${missing.join(' ')}'，飞书里点一次同意，授完半小时内自动接上` }
          : down.length
            ? { status: 'error', detail: `${down.join('、')}连着出错：${entries.map(([, l]) => l.error).find(Boolean) ?? ''}`, hint: null }
            : { status: 'ok', detail: '', hint: null };
      const key = JSON.stringify(h);
      if (key !== this.lastHealth) { this.lastHealth = key; this.d.out({ t: 'health', ...h }); }
    }
    const word = (l: Lane): string => (!l.enabled ? '关' : l.ok === null ? '还没查' : l.ok ? '在跑' : l.missing.length ? '缺授权' : '出错');
    const m = this.mem.meeting;
    this.d.out({ t: 'state', line: `${entries.map(([n, l]) => `${LABEL[n]} ${word(l)}`).join('；')}${m ? `；正在开会「${m.topic}」` : ''}${this.d.extra?.() ? `；${this.d.extra()}` : ''}`, digest: this.digest(now) });
  }

  private digest(now: Date): string[] {
    const L: string[] = [];
    const m = this.mem.meeting;
    if (m) L.push(`正在开会：「${m.topic}」，第 ${Math.max(1, Math.round((now.getTime() - m.since) / 60_000))} 分钟。开会算专注。`);
    if (this.lanes.calendar.ok) {
      const up = this.mem.events.filter((e) => !e.endAt || new Date(e.endAt).getTime() >= now.getTime());
      const hrs = this.every.lookahead;
      if (!up.length) L.push(`日程：接下来 ${hrs} 小时没有日程。`);
      else L.push(`日程（接下来 ${hrs} 小时 ${up.length} 场）：${up.slice(0, 4).map((e) => `「${e.summary}」${describeWhen(e, now)}${e.hasMeeting ? '，视频会议' : ''}`).join('；')}${up.length > 4 ? ' …' : ''}。会前要准备什么就 schedule_wake 到会前；会中不端第 2 档以上。`);
    }
    return L;
  }
}
