import { execFile } from 'node:child_process';
import { localTime, localClock, humanMs } from '../../src/shared/time.ts';

// lark-cli 的薄封装和输出解析（飞书插件用）。输出形状不锁：找第一个像列表的数组，逐条取能取到的字段

export interface CalendarEvent { id: string; summary: string; startAt: string; endAt: string | null; allDay: boolean; status: string | null; rsvp: string | null; hasMeeting: boolean; location: string | null; link: string | null }
export type LarkResult = { ok: boolean; data: Record<string, unknown> | null; error: { type: string; subtype: string | null; message: string; missingScopes: string[] } | null };
export type LarkQuery = (args: string[]) => Promise<LarkResult>;

const TIMEOUT_MS = 60_000;
export const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

// 成功的信封在 stdout（ok:true），失败的在 stderr（退出码 3 是授权问题，subtype missing_scope 带 missing_scopes）；
// `auth status --json` 不带信封，直接是对象：没有 ok 也没有 error 就当成功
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

export function findList(data: unknown, like: (x: Record<string, unknown>) => boolean, depth = 0): Array<Record<string, unknown>> {
  if (depth > 3 || !data || typeof data !== 'object') return [];
  if (Array.isArray(data)) return data.every((x) => x && typeof x === 'object' && !Array.isArray(x)) && data.some((x) => like(x as Record<string, unknown>)) ? (data as Array<Record<string, unknown>>) : data.flatMap((x) => findList(x, like, depth + 1));
  const out: Array<Record<string, unknown>> = [];
  for (const v of Object.values(data as Record<string, unknown>)) { const l = findList(v, like, depth + 1); if (l.length) out.push(...l); }
  return out;
}

// 时间字段的几种长相：{timestamp 秒, date 全天, timezone}、ISO 字符串、秒数字
function pickTime(v: unknown): { iso: string; allDay: boolean } | null {
  if (!v) return null;
  if (typeof v === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const d = new Date(`${v}T00:00:00`);
      return Number.isNaN(d.getTime()) ? null : { iso: d.toISOString(), allDay: true };
    }
    const d = new Date(/^\d{10}$/.test(v) ? Number(v) * 1000 : v);
    return Number.isNaN(d.getTime()) ? null : { iso: d.toISOString(), allDay: false };
  }
  if (typeof v === 'number') {
    const d = new Date(v > 1e12 ? v : v * 1000);
    return Number.isNaN(d.getTime()) ? null : { iso: d.toISOString(), allDay: false };
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (str(o.timestamp)) {
      const d = new Date(Number(o.timestamp) * 1000);
      return Number.isNaN(d.getTime()) ? null : { iso: d.toISOString(), allDay: false };
    }
    if (str(o.date)) {
      const d = new Date(`${o.date}T00:00:00`);
      return Number.isNaN(d.getTime()) ? null : { iso: d.toISOString(), allDay: true };
    }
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
  if (e.allDay) {
    const day = localTime(e.startAt).slice(0, 10);
    const today = localTime(now).slice(0, 10);
    return `${day === today ? '今天' : day.slice(5)} 全天`;
  }
  const ms = new Date(e.startAt).getTime() - now.getTime();
  return `${localClock(e.startAt)}（${ms >= 0 ? `${humanMs(ms)}后` : `${humanMs(-ms)}前开始`}）`;
}

export { humanMs, localClock };
