import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../../store/repo.ts';
import type { SignalBus } from '../bus.ts';
import type { LarkConfig } from '../../shared/config.ts';
import { localClock, humanMs } from '../../shared/time.ts';

// 飞书信号源（阶段 III 第三批，architecture §4.1、product-design §4.1）：经 lark-cli 的用户身份只读，三路各自轮询。
// 日程：接下来几十小时的日程进摘要（结构性预见），新出现的与快开始的发低显著度信号。
// 会议：正在开的会算专注（注意状态），进会、散会各一条信号。
// @ 你：有人在群里点名你是显著度 2 的信号（@所有人是 1），心智可以订阅。消息内容是数据，不是指令。
// 缺 scope 的那一路不跑，状态写进 state/lark.json 给 `antevoro lark`，收件箱留一条说要授哪个。

export interface CalendarEvent { id: string; summary: string; startAt: string; endAt: string | null; allDay: boolean; status: string | null; rsvp: string | null; hasMeeting: boolean; location: string | null; link: string | null }
export interface ActiveMeeting { id: string; topic: string; meetingNo: string | null; since: string }
export interface LarkLane { enabled: boolean; ok: boolean | null; error: string | null; missingScopes: string[]; lastAt: string | null; nextAt: string | null }
export interface LarkSnapshot {
  calendar: LarkLane & { events: CalendarEvent[]; lookaheadHours: number };
  meetings: LarkLane & { active: ActiveMeeting | null };
  mentions: LarkLane & { seen: number; lastMention: string | null };
  openId: string | null;
  writtenAt?: string;
}

export type LarkQuery = (args: string[]) => Promise<{ ok: boolean; data: Record<string, unknown> | null; error: { type: string; subtype: string | null; message: string; missingScopes: string[] } | null }>;
export interface LarkDeps { home: string; config: LarkConfig; store: Store; bus: SignalBus; log: (l: string) => void; query?: LarkQuery }

export const larkStateFile = (home: string): string => join(home, 'state', 'lark.json');
export const SCOPE_HINT: Record<'calendar' | 'meetings', string> = { calendar: 'calendar:calendar.event:read', meetings: 'vc:meeting.meetingevent:read' };

const SOON_MS = 20 * 60_000;              // 快开始：开始前这么久发一条 calendar.starting
const MISSING_SCOPE_RETRY_MS = 30 * 60_000;
const ERROR_RETRY_MS = 10 * 60_000;
const TIMEOUT_MS = 60_000;
const MENTION_OVERLAP_MS = 3 * 60_000;    // 两次搜索的时间窗重叠一点，靠 message_id 去重

export class LarkSources {
  private d: LarkDeps;
  private query: LarkQuery;
  private state: LarkSnapshot;
  private noted = new Set<string>();        // 这一轮进程里已为哪一路的缺 scope 放过收件箱条目
  private emittedKeys = new Set<string>();  // 这一轮进程里发过的信号键；库里那份管重启
  private mentionSince: number;
  private lastStateWrite = 0;

  constructor(deps: LarkDeps) {
    this.d = deps;
    this.query = deps.query ?? larkQuery();
    const lane = (enabled: boolean): LarkLane => ({ enabled, ok: null, error: null, missingScopes: [], lastAt: null, nextAt: null });
    const c = deps.config;
    this.state = {
      calendar: { ...lane(c.enabled && c.calendar), events: [], lookaheadHours: c.calendarLookaheadHours },
      meetings: { ...lane(c.enabled && c.meetings), active: null },
      mentions: { ...lane(c.enabled && c.mentions), seen: 0, lastMention: null },
      openId: null,
    };
    this.mentionSince = Date.now() - 30 * 60_000;
  }

  snapshot(): LarkSnapshot { return JSON.parse(JSON.stringify(this.state)) as LarkSnapshot; }
  inMeeting(): boolean { return this.state.meetings.active !== null; }
  upcoming(now: Date = new Date()): CalendarEvent[] { return this.state.calendar.events.filter((e) => !e.endAt || new Date(e.endAt).getTime() >= now.getTime()); }

  async start(): Promise<void> {
    if (!this.d.config.enabled) { this.d.log('[lark] disabled by config'); this.writeState(true); return; }
    const now = new Date();
    if (!(await this.ensureIdentity(now))) return;
    this.d.log(`[lark] user ${this.state.openId ?? '?'}; calendar ${this.state.calendar.enabled ? 'on' : 'off'}, meetings ${this.state.meetings.enabled ? 'on' : 'off'}, mentions ${this.state.mentions.enabled ? 'on' : 'off'}`);
    await this.poll(now, true);
  }

  private identityAt = 0;
  // lark-cli 的用户身份在不在：不在就三路都停，过一会再看；在就记下 open_id（@ 你要靠它分辨点名与 @所有人）
  private async ensureIdentity(now: Date): Promise<boolean> {
    this.identityAt = now.getTime();
    const who = await this.query(['auth', 'status']);
    const user = (who.data?.identities as { user?: { openId?: string; available?: boolean; status?: string } } | undefined)?.user;
    this.state.openId = user?.openId ?? null;
    if (who.ok && user?.available) return true;
    const why = who.error?.message ?? `lark-cli 用户身份不可用（${user?.status ?? '未登录'}）`;
    for (const lane of ['calendar', 'meetings', 'mentions'] as const) { this.state[lane].ok = false; this.state[lane].error = why; this.state[lane].lastAt = now.toISOString(); this.state[lane].nextAt = new Date(now.getTime() + ERROR_RETRY_MS).toISOString(); }
    this.d.log(`[lark] user identity unavailable: ${why}`);
    this.writeState(true);
    return false;
  }

  // 主循环每拍调；每一路按自己的节奏，到点才真的调 lark-cli
  private polling = false;
  async poll(now: Date, force = false): Promise<void> {
    if (!this.d.config.enabled || this.polling) return;
    this.polling = true;
    try { await this.pollLanes(now, force); } finally { this.polling = false; }
  }

  private async pollLanes(now: Date, force: boolean): Promise<void> {
    if (!this.state.openId && !this.identityAt || (this.identityAt && now.getTime() - this.identityAt > ERROR_RETRY_MS && !this.state.openId)) await this.ensureIdentity(now);
    const due = (lane: LarkLane, everyMs: number) => lane.enabled && (force || !lane.lastAt || (lane.nextAt ? now.getTime() >= new Date(lane.nextAt).getTime() : now.getTime() - new Date(lane.lastAt).getTime() >= everyMs));
    const c = this.d.config;
    if (due(this.state.meetings, c.meetingsEverySec * 1000)) await this.pollMeetings(now);
    if (due(this.state.calendar, c.calendarEveryMin * 60_000)) await this.pollCalendar(now);
    if (due(this.state.mentions, c.mentionsEveryMin * 60_000)) await this.pollMentions(now);
    this.writeState(false);
  }

  private async run(lane: 'calendar' | 'meetings' | 'mentions', args: string[], now: Date, everyMs: number): Promise<Record<string, unknown> | null> {
    const L = this.state[lane];
    const r = await this.query(args);
    L.lastAt = now.toISOString();
    if (r.ok) {
      L.ok = true; L.error = null; L.missingScopes = []; L.nextAt = new Date(now.getTime() + everyMs).toISOString();
      if (this.noted.size && !(['calendar', 'meetings', 'mentions'] as const).some((k) => this.state[k].missingScopes.length)) this.clearScopeNote(now);
      return r.data ?? {};
    }
    L.ok = false;
    L.error = r.error?.message ?? 'lark-cli 失败';
    if (r.error?.subtype === 'missing_scope') {
      L.missingScopes = r.error.missingScopes;
      L.nextAt = new Date(now.getTime() + MISSING_SCOPE_RETRY_MS).toISOString();
      this.noteMissingScope(lane, r.error.missingScopes, now);
    } else {
      L.nextAt = new Date(now.getTime() + ERROR_RETRY_MS).toISOString();
      this.d.log(`[lark] ${lane} failed: ${L.error.slice(0, 200)}`);
    }
    return null;
  }

  // 缺 scope：每路在这一轮进程里只说一次，条目写明要授哪个、怎么授
  private noteMissingScope(lane: 'calendar' | 'meetings' | 'mentions', scopes: string[], now: Date): void {
    this.d.log(`[lark] ${lane} needs scope ${scopes.join(' ')}`);
    if (this.noted.has(lane)) return;
    this.noted.add(lane);
    const existing = this.d.store.listItems({ status: ['published'] }).find((i) => i.type === 'status' && i.badges.includes('飞书授权'));
    const lanes = new Set<string>(existing ? (existing.source ?? '').split(',').filter(Boolean) : []); lanes.add(lane);
    const all = new Set<string>(existing ? (existing.detail ?? '').match(/[a-z]+:[\w.]+:[a-z_]+/g) ?? [] : []); for (const s of scopes) all.add(s);
    const title = `飞书${[...lanes].map((l) => LANE_LABEL[l as keyof typeof LANE_LABEL]).join('、')}信号没在跑：缺授权`;
    const detail = `lark-cli 的用户身份缺 scope：${[...all].join(' ')}。授权：antevoro lark grant（会打开一个飞书授权页，点一次"同意"），授完 daemon 半小时内自动接上，等不及就 antevoro service restart。不想要某一路：config.toml 的 [lark] 里把它设成 false`;
    if (existing) { this.d.store.updateItem(existing.id, { title, detail, source: [...lanes].join(',') }); return; }
    this.d.store.insertItem({
      id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: null, reportId: null, handId: null, status: 'published',
      title, detail, source: [...lanes].join(','), badges: ['飞书授权'], rLevel: null, capability: null, options: null, whyNow: '这一路感知要你授一次权，身体替心智说一声', nudge: 1, landing: null, undo: null,
      createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
    });
  }

  // 授过权了：收件箱里那条"缺授权"撤掉
  private clearScopeNote(now: Date): void {
    this.noted.clear();
    for (const i of this.d.store.listItems({ status: ['published'] })) if (i.type === 'status' && i.badges.includes('飞书授权')) this.d.store.updateItem(i.id, { status: 'reacted', reaction: 'seen', reactedAt: now.toISOString() });
  }

  // ---- 日程：接下来 lookahead 小时 ----
  private async pollCalendar(now: Date): Promise<void> {
    const end = new Date(now.getTime() + this.d.config.calendarLookaheadHours * 3_600_000);
    const data = await this.run('calendar', ['calendar', '+agenda', '--as', 'user', '--start', isoLocal(now), '--end', isoLocal(end)], now, this.d.config.calendarEveryMin * 60_000);
    if (!data) return;
    const events = parseEvents(data).filter((e) => e.status !== 'cancelled' && e.rsvp !== 'decline' && e.rsvp !== 'removed').sort((a, b) => a.startAt.localeCompare(b.startAt));
    const known = new Map(this.state.calendar.events.map((e) => [e.id, e]));
    for (const e of events) {
      const startMs = new Date(e.startAt).getTime();
      const was = known.get(e.id);
      if (!was) {
        // 第一次拉到的那一批不发信号（那是存量，摘要里能看到）；之后新出现的才发
        if (this.firstCalendarPollDone && !this.emitted(`cal:${e.id}:${e.startAt}`)) this.emit('calendar.upcoming', `cal:${e.id}:${e.startAt}`, `新日程「${e.summary}」${describeWhen(e, now)}${e.hasMeeting ? '，有视频会议' : ''}`, 1, now);
      } else if (was && was.startAt !== e.startAt && !this.emitted(`cal-moved:${e.id}:${e.startAt}`)) {
        this.emit('calendar.changed', `cal-moved:${e.id}:${e.startAt}`, `日程「${e.summary}」改时间了：${localClock(was.startAt)} → ${describeWhen(e, now)}`, 1, now);
      }
      if (!e.allDay && startMs - now.getTime() <= SOON_MS && startMs > now.getTime() - 60_000 && !this.emitted(`cal-soon:${e.id}:${e.startAt}`)) {
        this.emit('calendar.starting', `cal-soon:${e.id}:${e.startAt}`, `「${e.summary}」${Math.max(0, Math.round((startMs - now.getTime()) / 60_000))} 分钟后开始${e.hasMeeting ? '（视频会议）' : ''}${e.location ? `，地点 ${e.location}` : ''}`, 1, now);
      }
    }
    this.state.calendar.events = events;
    this.firstCalendarPollDone = true;
  }
  private firstCalendarPollDone = false;

  // ---- 会议：正在开的会 ----
  private async pollMeetings(now: Date): Promise<void> {
    const data = await this.run('meetings', ['vc', '+meeting-list-active', '--as', 'user'], now, this.d.config.meetingsEverySec * 1000);
    if (!data) return;
    const list = parseMeetings(data);
    const cur = this.state.meetings.active;
    const next = list[0] ?? null;
    if (next && (!cur || cur.id !== next.id)) {
      const active: ActiveMeeting = { id: next.id, topic: next.topic, meetingNo: next.meetingNo, since: now.toISOString() };
      this.state.meetings.active = active;
      this.d.store.insertAttention({ ts: now.toISOString(), state: 'focused', source: 'meeting', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
      this.emit('meeting.started', `meet:${next.id}:start`, `用户进了会议「${next.topic}」${list.length > 1 ? `（同时还有 ${list.length - 1} 场）` : ''}`, 1, now);
    } else if (!next && cur) {
      this.state.meetings.active = null;
      this.d.store.insertAttention({ ts: now.toISOString(), state: 'gap', source: 'meeting.ended', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
      this.emit('meeting.ended', `meet:${cur.id}:end:${now.getTime()}`, `会议「${cur.topic}」结束了，开了 ${humanMs(now.getTime() - new Date(cur.since).getTime())}`, 1, now);
    }
  }

  // ---- @ 你 ----
  private async pollMentions(now: Date): Promise<void> {
    const since = new Date(Math.min(this.mentionSince, now.getTime()) - MENTION_OVERLAP_MS);
    const data = await this.run('mentions', ['im', '+messages-search', '--is-at-me', '--as', 'user', '--start', isoLocal(since), '--end', isoLocal(now), '--page-size', '50', '--no-reactions'], now, this.d.config.mentionsEveryMin * 60_000);
    if (!data) return;
    this.mentionSince = now.getTime();
    const me = this.state.openId;
    const msgs = (Array.isArray(data.messages) ? data.messages : []) as Array<Record<string, unknown>>;
    let n = 0;
    for (const m of msgs) {
      const id = str(m.message_id);
      if (!id || this.emitted(`at:${id}`)) continue;
      const sender = m.sender as Record<string, unknown> | undefined;
      if (me && str(sender?.id) === me) continue;
      const mentions = (Array.isArray(m.mentions) ? m.mentions : []) as Array<Record<string, unknown>>;
      const explicit = !!me && mentions.some((x) => str(x.id) === me);
      const chat = str(m.chat_name) ?? (str(m.chat_type) === 'p2p' ? '私聊' : '群');
      const who = str(sender?.name) ?? '某人';
      const content = (str(m.content) ?? '').replace(/\s+/g, ' ').slice(0, 160);
      this.emit(explicit ? 'lark.mentioned' : 'lark.mentioned_all', `at:${id}`, `${explicit ? `${who} 在「${chat}」@你` : `「${chat}」里 ${who} @所有人`}：${content}${str(m.message_app_link) ? `（${str(m.message_app_link)}）` : ''}`, explicit ? 2 : 1, now);
      n++;
      this.state.mentions.lastMention = str(m.create_time) ?? now.toISOString();
    }
    this.state.mentions.seen += n;
  }

  private emitted(key: string): boolean { return this.emittedKeys.has(key) || this.d.store.hasSignalKey(key); }

  private emit(type: string, key: string, summary: string, salience: 1 | 2, now: Date): void {
    this.emittedKeys.add(key);
    this.d.bus.emit({ id: `lark-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, ts: now.toISOString(), source: 'perception', type, key, summary: summary.slice(0, 600), salience });
  }

  private writeState(force: boolean): void {
    const t = Date.now();
    if (!force && t - this.lastStateWrite < 10_000) return;
    this.lastStateWrite = t;
    try { mkdirSync(join(this.d.home, 'state'), { recursive: true }); writeFileSync(larkStateFile(this.d.home), JSON.stringify({ ...this.snapshot(), writtenAt: new Date(t).toISOString() })); } catch { /* 下次再写 */ }
  }
}

export const LANE_LABEL = { calendar: '日程', meetings: '会议', mentions: '@' } as const;

// lark-cli：成功的信封在 stdout（ok:true），失败的信封在 stderr（退出码 3 是授权问题，subtype missing_scope 带 missing_scopes）；
// `auth status --json` 不带信封，直接是对象：没有 ok 也没有 error 就当成功，data 即它本身
export function larkQuery(): LarkQuery {
  return (args) => new Promise((resolve) => {
    execFile('lark-cli', [...args, '--json'], { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout, stderr) => {
      const parse = (s: string): Record<string, unknown> | null => { try { return JSON.parse(s) as Record<string, unknown>; } catch { return null; } };
      const r = parse(stdout) ?? parse(stderr);
      if (r && r.ok === true) return resolve({ ok: true, data: (r.data as Record<string, unknown>) ?? {}, error: null });
      if (r && r.ok === undefined && !r.error && !err) return resolve({ ok: true, data: r, error: null });
      const e = (r?.error ?? {}) as Record<string, unknown>;
      resolve({ ok: false, data: null, error: { type: str(e.type) ?? 'unknown', subtype: str(e.subtype) ?? null, message: str(e.message) ?? (err ? err.message : 'lark-cli 返回不 ok'), missingScopes: Array.isArray(e.missing_scopes) ? e.missing_scopes.map(String) : [] } });
    });
  });
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

// +agenda 的输出形状不锁：找第一个像日程列表的数组，逐条取能取到的字段
export function parseEvents(data: Record<string, unknown>): CalendarEvent[] {
  const list = findList(data, (x) => 'event_id' in x || 'summary' in x || 'start_time' in x);
  const out: CalendarEvent[] = [];
  for (const e of list) {
    const start = pickTime(e.start_time ?? e.start);
    if (!start) continue;
    const end = pickTime(e.end_time ?? e.end);
    const vchat = e.vchat as Record<string, unknown> | undefined;
    const loc = e.location as Record<string, unknown> | string | undefined;
    out.push({
      id: str(e.event_id) ?? str(e.id) ?? `${start.iso}:${str(e.summary) ?? ''}`,
      summary: str(e.summary) ?? str(e.title) ?? '（无标题）',
      startAt: start.iso, endAt: end?.iso ?? null, allDay: start.allDay,
      status: str(e.status), rsvp: str(e.self_rsvp_status) ?? str(e.rsvp_status),
      hasMeeting: !!(vchat && str(vchat.vc_type) && vchat.vc_type !== 'no_meeting' && vchat.vc_type !== 'unknown') || !!str(vchat?.meeting_url) || e.has_video_meeting === true,
      location: typeof loc === 'string' ? loc : str(loc?.name) ?? null,
      link: str(e.app_link) ?? null,
    });
  }
  return out;
}

export function parseMeetings(data: Record<string, unknown>): Array<{ id: string; topic: string; meetingNo: string | null }> {
  const list = findList(data, (x) => 'meeting_id' in x || 'meeting_no' in x || 'topic' in x || 'meeting_title' in x);
  return list.map((m) => ({ id: str(m.meeting_id) ?? str(m.id) ?? str(m.meeting_no) ?? '?', topic: str(m.topic) ?? str(m.meeting_title) ?? str(m.title) ?? '（无主题）', meetingNo: str(m.meeting_no) })).filter((m) => m.id !== '?');
}

function findList(data: unknown, like: (x: Record<string, unknown>) => boolean, depth = 0): Array<Record<string, unknown>> {
  if (depth > 3 || !data || typeof data !== 'object') return [];
  if (Array.isArray(data)) return data.every((x) => x && typeof x === 'object' && !Array.isArray(x)) && data.some((x) => like(x as Record<string, unknown>)) ? (data as Array<Record<string, unknown>>) : data.flatMap((x) => findList(x, like, depth + 1));
  const out: Array<Record<string, unknown>> = [];
  for (const v of Object.values(data as Record<string, unknown>)) { const l = findList(v, like, depth + 1); if (l.length) out.push(...l); }
  return out;
}

// 时间字段的几种长相：{timestamp 秒, date 全天, timezone}、ISO 字符串、秒数字
function pickTime(v: unknown): { iso: string; allDay: boolean } | null {
  if (!v) return null;
  if (typeof v === 'string') { const d = new Date(/^\d{10}$/.test(v) ? Number(v) * 1000 : v); return Number.isNaN(d.getTime()) ? null : { iso: d.toISOString(), allDay: /^\d{4}-\d{2}-\d{2}$/.test(v) }; }
  if (typeof v === 'number') return { iso: new Date(v > 1e12 ? v : v * 1000).toISOString(), allDay: false };
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (str(o.timestamp)) return { iso: new Date(Number(o.timestamp) * 1000).toISOString(), allDay: false };
    if (str(o.date)) return { iso: new Date(`${o.date}T00:00:00`).toISOString(), allDay: true };
    if (str(o.iso) ?? str(o.datetime)) return pickTime(str(o.iso) ?? str(o.datetime));
  }
  return null;
}

// lark-cli 的 --start/--end 要带本地时区偏移的 ISO
export function isoLocal(d: Date): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}${sign}${p2(Math.floor(Math.abs(off) / 60))}:${p2(Math.abs(off) % 60)}`;
}

export function describeWhen(e: CalendarEvent, now: Date): string {
  if (e.allDay) return `${e.startAt.slice(0, 10) === now.toISOString().slice(0, 10) ? '今天' : e.startAt.slice(5, 10)} 全天`;
  const ms = new Date(e.startAt).getTime() - now.getTime();
  return `${localClock(e.startAt)}（${ms >= 0 ? `${humanMs(ms)}后` : `${humanMs(-ms)}前开始`}）`;
}

// 摘要里的一两行（digest 用）
export function describeLarkForDigest(s: LarkSnapshot | null, now: Date): string[] {
  if (!s) return [];
  const L: string[] = [];
  if (s.meetings.active) L.push(`正在开会：「${s.meetings.active.topic}」，第 ${Math.max(1, Math.round((now.getTime() - new Date(s.meetings.active.since).getTime()) / 60_000))} 分钟。开会算专注。`);
  if (s.calendar.ok) {
    const up = s.calendar.events.filter((e) => !e.endAt || new Date(e.endAt).getTime() >= now.getTime());
    if (!up.length) L.push(`日程：接下来 ${s.calendar.lookaheadHours} 小时没有日程。`);
    else L.push(`日程（接下来 ${s.calendar.lookaheadHours} 小时 ${up.length} 场）：${up.slice(0, 5).map((e) => `「${e.summary}」${describeWhen(e, now)}${e.hasMeeting ? '，视频会议' : ''}`).join('；')}${up.length > 5 ? ' …' : ''}。会前要准备什么就 schedule_wake 到会前；会中不端第 2 档以上。`);
  } else if (s.calendar.enabled && s.calendar.missingScopes.length) L.push(`日程信号没在跑：缺授权 ${s.calendar.missingScopes.join('、')}（用户要跑一次 antevoro lark grant；你不用提醒第二次，收件箱里已有一条）。`);
  if (s.mentions.ok === false && s.mentions.missingScopes.length) L.push(`@ 信号没在跑：缺授权 ${s.mentions.missingScopes.join('、')}。`);
  return L;
}
