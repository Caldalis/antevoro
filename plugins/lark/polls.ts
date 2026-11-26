import type { CalendarEvent } from './cli.ts';
import { parseEvents, parseMeetings, isoLocal, describeWhen, str, humanMs, localClock } from './cli.ts';

// 三路各自的一次轮询。信号类型沿用飞书源原来的（lark.mentioned、calendar.starting、meeting.started），内建唤醒和已有的订阅照旧认

const SOON_MS = 20 * 60_000;
const OVERLAP_MS = 3 * 60_000;

export type LaneName = 'calendar' | 'meetings' | 'mentions';
export interface Poll {
  openId: string | null;
  run(lane: LaneName, args: string[], now: Date, everyMs: number): Promise<Record<string, unknown> | null>;
  emit(type: string, key: string, summary: string, salience: 1 | 2): void;
  emitted(key: string): boolean;
  focus(on: boolean, why: string): void;
  excluded(...names: Array<string | null>): boolean;
}
export interface Mem {
  events: CalendarEvent[];
  calendarSeen: boolean;
  meeting: { id: string; topic: string; since: number } | null;
  mentionSince: number;
}

export async function pollCalendar(p: Poll, m: Mem, now: Date, lookaheadHours: number, everyMs: number): Promise<void> {
  const end = new Date(now.getTime() + lookaheadHours * 3_600_000);
  const data = await p.run('calendar', ['calendar', '+agenda', '--as', 'user', '--start', isoLocal(now), '--end', isoLocal(end)], now, everyMs);
  if (!data) return;
  const events = parseEvents(data).filter((e) => e.status !== 'cancelled' && e.rsvp !== 'decline' && e.rsvp !== 'removed').sort((a, b) => a.startAt.localeCompare(b.startAt));
  const known = new Map(m.events.map((e) => [e.id, e]));
  for (const e of events) {
    const startMs = new Date(e.startAt).getTime();
    const was = known.get(e.id);
    // 第一次拉到的那一批是存量，不发信号；之后新出现的才发
    if (!was) {
      if (m.calendarSeen && !p.emitted(`cal:${e.id}:${e.startAt}`)) p.emit('calendar.upcoming', `cal:${e.id}:${e.startAt}`, `新日程「${e.summary}」${describeWhen(e, now)}${e.hasMeeting ? '，有视频会议' : ''}`, 1);
    } else if (was.startAt !== e.startAt && !p.emitted(`cal-moved:${e.id}:${e.startAt}`)) {
      p.emit('calendar.changed', `cal-moved:${e.id}:${e.startAt}`, `日程「${e.summary}」改时间了：${localClock(was.startAt)} → ${describeWhen(e, now)}`, 1);
    }
    if (!e.allDay && startMs - now.getTime() <= SOON_MS && startMs > now.getTime() - 60_000 && !p.emitted(`cal-soon:${e.id}:${e.startAt}`)) {
      p.emit('calendar.starting', `cal-soon:${e.id}:${e.startAt}`, `「${e.summary}」${Math.max(0, Math.round((startMs - now.getTime()) / 60_000))} 分钟后开始${e.hasMeeting ? '（视频会议）' : ''}${e.location ? `，地点 ${e.location}` : ''}`, 1);
    }
  }
  m.events = events;
  m.calendarSeen = true;
}

export async function pollMeetings(p: Poll, m: Mem, now: Date, everyMs: number): Promise<void> {
  const data = await p.run('meetings', ['vc', '+meeting-list-active', '--as', 'user'], now, everyMs);
  if (!data) return;
  const list = parseMeetings(data);
  const cur = m.meeting;
  const next = list[0] ?? null;
  if (next && (!cur || cur.id !== next.id)) {
    m.meeting = { id: next.id, topic: next.topic, since: now.getTime() };
    p.focus(true, `会议「${next.topic}」`);
    p.emit('meeting.started', `meet:${next.id}:start`, `用户进了会议「${next.topic}」${list.length > 1 ? `（同时还有 ${list.length - 1} 场）` : ''}`, 1);
  } else if (!next && cur) {
    m.meeting = null;
    p.focus(false, '会议散了');
    p.emit('meeting.ended', `meet:${cur.id}:end:${now.getTime()}`, `会议「${cur.topic}」结束了，开了 ${humanMs(now.getTime() - cur.since)}`, 1);
  }
}

export async function pollMentions(p: Poll, m: Mem, now: Date, everyMs: number): Promise<void> {
  const since = new Date(Math.min(m.mentionSince, now.getTime()) - OVERLAP_MS);
  const data = await p.run('mentions', ['im', '+messages-search', '--is-at-me', '--as', 'user', '--start', isoLocal(since), '--end', isoLocal(now), '--page-size', '50', '--no-reactions'], now, everyMs);
  if (!data) return;
  m.mentionSince = now.getTime();
  const me = p.openId;
  const msgs = (Array.isArray(data.messages) ? data.messages : []) as Array<Record<string, unknown>>;
  for (const msg of msgs) {
    const id = str(msg.message_id);
    if (!id || p.emitted(`at:${id}`)) continue;
    const sender = msg.sender as Record<string, unknown> | undefined;
    if (me && str(sender?.id) === me) continue;
    const chat = str(msg.chat_name) ?? (str(msg.chat_type) === 'p2p' ? '私聊' : '群');
    const who = str(sender?.name) ?? '某人';
    if (p.excluded(chat, who)) continue;
    const mentions = (Array.isArray(msg.mentions) ? msg.mentions : []) as Array<Record<string, unknown>>;
    const explicit = !!me && mentions.some((x) => str(x.id) === me);
    const content = (str(msg.content) ?? '').replace(/\s+/g, ' ').slice(0, 160);
    const link = str(msg.message_app_link);
    const tail = `（消息 ${id}${link ? `，${link}` : ''}）`;
    p.emit(explicit ? 'lark.mentioned' : 'lark.mentioned_all', `at:${id}`, `${explicit ? `${who} 在「${chat}」@你` : `「${chat}」里 ${who} @所有人`}：${content}${tail}`, explicit ? 2 : 1);
  }
}
