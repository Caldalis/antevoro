import { createInterface } from 'node:readline';
import { Gmail, bodyText, options, summary, type GmailMessage, type MailSummary } from './api.ts';
import { buildRaw, parseMailInput } from './mime.ts';

// 邮件插件：Gmail 未读邮件感知 + 回头查上下文 + 存草稿、发信。协议见 src/daemon/plugins/protocol.ts。
// 凭据是一个 Google OAuth 的 authorized_user JSON（client_id、client_secret、refresh_token），路径在设置里填。

const out = (o: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(o)}\n`); };
out({ t: 'hello', protocol: 1, version: '1' });

let gmail: Gmail | null = null;
let cfg = options({});
let exclude: string[] = [];
let lastPollAt = 0;
let lastPollClock = '';
let polling = false;
let fails = 0;
let unread: number | null = null;
let lastRecent: MailSummary | null = null;
const seen = new Set<string>();

const clockOf = (d: Date): string => d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const excluded = (...names: Array<string | null>): boolean => names.some((n) => !!n && exclude.some((x) => !!x && n.toLowerCase().includes(x.toLowerCase())));

async function listSummaries(q: string, limit: number): Promise<{ ok: true; items: MailSummary[]; estimate: number | null } | { ok: false; why: string }> {
  const g = gmail!;
  const list = await g.get<{ messages?: Array<{ id: string }>; resultSizeEstimate?: number }>('/messages', { q, maxResults: Math.min(20, Math.max(1, limit)) });
  if (!list.ok) return { ok: false, why: list.why };
  const ids = (list.data.messages ?? []).map((m) => m.id).slice(0, Math.min(20, Math.max(1, limit)));
  const items: MailSummary[] = [];
  for (const id of ids) {
    const m = await g.get<GmailMessage>(`/messages/${encodeURIComponent(id)}`, { format: 'metadata', metadataHeaders: ['From', 'Subject', 'Date'] });
    if (m.ok) items.push(summary(m.data));
  }
  return { ok: true, items, estimate: list.data.resultSizeEstimate ?? null };
}

async function poll(now: Date): Promise<void> {
  if (!gmail || polling) return;
  polling = true;
  try {
    const r = await listSummaries(cfg.query, 10);
    lastPollAt = now.getTime();
    lastPollClock = clockOf(now);
    if (!r.ok) {
      fails++;
      // 凭据问题一次就说清楚；网络问题连着三次才报
      const auth = /token|授权|authorized|client_id/.test(r.why);
      if (auth) out({ t: 'health', status: 'needs_auth', detail: r.why, hint: '在设置 → 插件 → 邮件里填 token 文件路径：Google OAuth 的 authorized_user JSON（client_id、client_secret、refresh_token），scope 读信 gmail.readonly，存草稿 gmail.compose，发信 gmail.send' });
      else if (fails >= 3) out({ t: 'health', status: 'error', detail: r.why, hint: null });
      return;
    }
    fails = 0;
    unread = r.estimate;
    let emitted = 0;
    let fresh = 0;
    for (const s of r.items) {
      if (excluded(s.from, s.subject)) continue;
      // 重启后靠宿主的 key 去重（同一条消息只进一次库）；这里只管这一轮进程里不重复拉正文
      const before = seen.size;
      seen.add(s.id);
      if (seen.size === before) continue;
      fresh++;
      if (emitted < cfg.max_emit) {
        out({ t: 'signal', type: 'mail.received', key: `msg-${s.id}`, summary: `邮件：${s.from}「${s.subject}」— ${s.snippet}（消息 ${s.id}）`, salience: 2 });
        emitted++;
        lastRecent = s;
      }
    }
    if (fresh > emitted) out({ t: 'signal', type: 'mail.more', summary: `还有 ${fresh - emitted} 封新邮件没细看；用 plugin_query 的 list 查`, salience: 1 });
    // 摘要只报未读数和最近一封，不逐封说
    out({ t: 'health', status: 'ok', detail: '', hint: null });
    const digest = unread ? [`邮件：${unread} 封未读${lastRecent ? `，最近「${lastRecent.subject}」来自 ${lastRecent.from}` : ''}。看正文用 plugin_query 的 message。`] : [];
    out({ t: 'state', line: `未读 ${unread ?? '?'} 封；上次查 ${lastPollClock}`, digest });
  } finally { polling = false; }
}

async function onQuery(op: string, params: Record<string, unknown>): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  if (!gmail) return { ok: false, error: '还没初始化' };
  const limit = typeof params.limit === 'number' && params.limit >= 1 ? Math.min(20, Math.floor(params.limit)) : 10;
  const q = typeof params.q === 'string' ? params.q.trim() : '';
  if (op === 'list' || op === 'search') {
    if (op === 'search' && !q) return { ok: false, error: 'search 要给 q' };
    const r = await listSummaries(q || cfg.query, limit);
    return r.ok ? { ok: true, data: { messages: r.items.filter((s) => !excluded(s.from, s.subject)), estimate: r.estimate } } : { ok: false, error: r.why };
  }
  if (op === 'message') {
    const id = typeof params.message_id === 'string' ? params.message_id.trim() : '';
    if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) return { ok: false, error: 'message_id 的格式不对' };
    const m = await gmail.get<GmailMessage>(`/messages/${encodeURIComponent(id)}`, { format: 'full' });
    if (!m.ok) return { ok: false, error: m.why };
    const s = summary(m.data);
    if (excluded(s.from, s.subject)) return { ok: false, error: '这封邮件的发件人在排除名单里' };
    return { ok: true, data: { ...s, text: bodyText(m.data) } };
  }
  if (op === 'thread') {
    const id = typeof params.thread_id === 'string' ? params.thread_id.trim() : '';
    if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) return { ok: false, error: 'thread_id 的格式不对' };
    const t = await gmail.get<{ messages?: GmailMessage[] }>(`/threads/${encodeURIComponent(id)}`, { format: 'full' });
    if (!t.ok) return { ok: false, error: t.why };
    const msgs = (t.data.messages ?? []).slice(0, limit).map((m) => ({ ...summary(m), text: bodyText(m).slice(0, 4000) })).filter((x) => !excluded(x.from, x.subject));
    return { ok: true, data: { thread_id: id, messages: msgs } };
  }
  // 动作：存草稿（R1）与发信（R3，收不回）。到这里的请求都已经过 daemon 的定档、对手和用户点头
  if (op === 'draft' || op === 'send') {
    const m = parseMailInput(params);
    if (!m.ok) return { ok: false, error: m.why };
    const raw = buildRaw(m.mail);
    if (op === 'draft') {
      const r = await gmail.post<{ id?: string; message?: { id?: string } }>('/drafts', { message: { raw } });
      if (!r.ok) return { ok: false, error: r.why };
      const id = r.data.id ?? r.data.message?.id ?? null;
      return { ok: true, data: { draft_id: id, to: m.mail.to, subject: m.mail.subject, note: '存进了草稿箱，没有发出' } };
    }
    const r = await gmail.post<{ id?: string; threadId?: string }>('/messages/send', { raw });
    if (!r.ok) return { ok: false, error: r.why };
    return { ok: true, data: { message_id: r.data.id ?? null, thread_id: r.data.threadId ?? null, to: m.mail.to, subject: m.mail.subject } };
  }
  return { ok: false, error: `没有叫 ${op} 的查询` };
}

async function onLine(line: string): Promise<void> {
  const m = JSON.parse(line) as Record<string, unknown>;
  if (m.t === 'init') {
    cfg = options((m.config ?? {}) as Record<string, unknown>);
    exclude = Array.isArray(m.exclude) ? m.exclude.filter((x): x is string => typeof x === 'string') : [];
    gmail = new Gmail(cfg);
  } else if (m.t === 'tick') {
    if (!gmail || typeof m.now !== 'string') return;
    const now = new Date(m.now);
    if (lastPollAt && now.getTime() - lastPollAt < cfg.poll_every_min * 60_000) return;
    await poll(now);
  } else if (m.t === 'query') {
    const id = String(m.id);
    try {
      const r = await onQuery(String(m.op), (m.params ?? {}) as Record<string, unknown>);
      out(r.ok ? { t: 'result', id, ok: true, data: r.data } : { t: 'result', id, ok: false, error: r.error });
    } catch (e) {
      out({ t: 'result', id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  } else if (m.t === 'stop') process.exit(0);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  onLine(line).catch((e: unknown) => process.stderr.write(`${e instanceof Error ? e.message : e}\n`));
}).on('close', () => process.exit(0));
