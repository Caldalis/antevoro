import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { LarkQuery } from './cli.ts';
import { str } from './cli.ts';

// 收你发给机器人的私聊：lark-cli event consume 长连，只认你本人的私聊文字，交给 daemon 当「对它说一句」；心智想完的结果经机器人发回同一个私聊

const BACKOFF_MS = [5_000, 30_000, 120_000, 300_000];
const STABLE_MS = 60_000;
const IDENTITY_RETRY_MS = 10 * 60_000;
const MAX_TEXT = 2000;
const MAX_AGE_MS = 10 * 60_000;   // 断线重连后补发的旧消息不当指令
const MAX_MEMORY = 2000;
const MAX_IDEMPOTENCY_KEY = 50;
const SEND_RETRY_MS = 2000;
const CHAT = /^oc_[A-Za-z0-9]{6,64}$/;
const short = (s: string | null): string => (s ? (s.length > 12 ? `${s.slice(0, 7)}…${s.slice(-4)}` : s) : '空');

// 飞书 uuid 1 小时内按值去重且上限 50 字符：同一消息的多次回话必须带递增序号，长 id 保尾不截序号
export function replyIdempotencyKey(id: string, seq: number): string {
  const prefix = `antevoro-re-${seq}-`;
  const room = Math.max(0, MAX_IDEMPOTENCY_KEY - prefix.length);
  return `${prefix}${id.length > room ? id.slice(-room) : id}`.slice(0, MAX_IDEMPOTENCY_KEY);
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Consumer { stop(): void }
export interface ConsumeHandlers { onLine(l: string): void; onReady(): void; onExit(why: string): void }
export type Consume = (h: ConsumeHandlers) => Consumer;

// stdin 要一直开着：consume 把 stdin 关闭当成退出信号，所以停的时候才关它
export function larkConsume(): Consume {
  return (h) => {
    const proc = spawn('lark-cli', ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    let last = '';
    let ended = false;
    const end = (why: string): void => { if (ended) return; ended = true; h.onExit(why); };
    createInterface({ input: proc.stdout! }).on('line', (l) => h.onLine(l));
    createInterface({ input: proc.stderr! }).on('line', (l) => { if (l.includes('[event] ready')) h.onReady(); else if (l.trim()) last = l.trim(); });
    proc.stdin!.on('error', () => { /* 对端没了，exit 会收尾 */ });
    proc.on('error', (e) => end(`起不来：${e.message}`));
    proc.on('exit', (code, signal) => end(`退出（code ${code}, signal ${signal}）${last ? `：${last.slice(0, 200)}` : ''}`));
    return {
      stop: () => {
        try { proc.stdin!.end(); } catch { /* 已经关了 */ }
        setTimeout(() => { try { proc.kill('SIGTERM'); } catch { /* 已经退了 */ } }, 1500).unref();
      },
    };
  };
}

export interface TellsDeps { config: Record<string, unknown>; query: LarkQuery; consume: Consume; out: (o: Record<string, unknown>) => void; log: (s: string) => void; retryDelayMs?: number }

export class Tells {
  private d: TellsDeps;
  private me: string | null = null;
  private proc: Consumer | null = null;
  private ready = false;
  private starting = false;
  private stopped = false;
  private startedAt = 0;
  private nextAt = 0;
  private crashes = 0;
  private why = '';
  private chats = new Map<string, string>();
  private seqs = new Map<string, number>();
  private queues = new Map<string, Promise<void>>();
  private seen = new Set<string>();
  private dropped = 0;

  constructor(deps: TellsDeps) { this.d = deps; }

  get enabled(): boolean { return this.d.config.allow_tell === true; }

  describe(): string | null {
    if (!this.enabled) return null;
    return this.ready ? '私聊指令 在听' : `私聊指令 ${this.why || '启动中'}`;
  }

  async tick(now: number): Promise<void> {
    if (!this.enabled || this.stopped || this.proc || this.starting || now < this.nextAt) return;
    this.starting = true;
    try {
      if (!this.me) {
        const who = await this.d.query(['auth', 'status']);
        const user = (who.data?.identities as { user?: { openId?: string; available?: boolean } } | undefined)?.user;
        if (!who.ok || !user?.available || !user.openId) { this.why = 'lark-cli 用户身份不可用'; this.nextAt = now + IDENTITY_RETRY_MS; return; }
        this.me = user.openId;
      }
      if (this.stopped) return;
      this.startedAt = now;
      this.proc = this.d.consume({ onLine: (l) => this.line(l), onReady: () => { this.ready = true; this.why = ''; }, onExit: (why) => this.gone(why) });
    } finally { this.starting = false; }
  }

  stop(): void {
    this.stopped = true;
    this.proc?.stop();
    this.proc = null;
  }

  private gone(why: string): void {
    this.proc = null;
    this.ready = false;
    if (this.stopped) return;
    if (Date.now() - this.startedAt > STABLE_MS) this.crashes = 0;
    const wait = BACKOFF_MS[Math.min(this.crashes, BACKOFF_MS.length - 1)]!;
    this.crashes++;
    this.nextAt = Date.now() + wait;
    this.why = `断了，${wait / 1000} 秒后重连`;
    this.d.log(`私聊指令：${why}，${wait / 1000} 秒后重连`);
  }

  // 只认你本人的私聊文字；别人、群里、机器人自己的一律丢掉
  private line(raw: string): void {
    let m: Record<string, unknown>;
    try { m = JSON.parse(raw) as Record<string, unknown>; } catch { this.drop('事件不是 JSON'); return; }
    const id = str(m.message_id) ?? str(m.id), chat = str(m.chat_id), sender = str(m.sender_id);
    if (!id || !chat || !this.me) { this.drop('事件里没有消息 id 或会话 id'); return; }
    if (str(m.chat_type) !== 'p2p') { this.drop(`不是私聊（${str(m.chat_type) ?? '没写类型'}）`); return; }
    if (sender !== this.me) { this.drop(`发送者 ${short(sender)} 不是你本人（认的是 ${short(this.me)}）`); return; }
    if (m.sender_type !== undefined && m.sender_type !== 'user') { this.drop(`发送者类型是 ${String(m.sender_type)}`); return; }
    if (this.seen.has(id)) return;
    if (this.seen.size >= MAX_MEMORY) { const oldest = this.seen.values().next().value; if (oldest !== undefined) this.seen.delete(oldest); }
    this.seen.add(id);
    const at = Number(m.create_time);
    if (Number.isFinite(at) && at > 0 && Date.now() - at > MAX_AGE_MS) { this.d.log(`私聊指令：丢掉一条 ${Math.round((Date.now() - at) / 60_000)} 分钟前的旧消息 ${id}`); return; }
    if (str(m.message_type) !== 'text') { void this.send(chat, id, '只收文字消息，先用文字说吧。'); return; }
    const text = (str(m.content) ?? '').trim().slice(0, MAX_TEXT);
    if (!text) return;
    this.rememberChat(id, chat);
    this.d.out({ t: 'tell', id, text, from: sender });
  }

  private rememberChat(id: string, chat: string): void {
    if (this.chats.has(id)) this.chats.delete(id);
    else if (this.chats.size >= MAX_MEMORY) {
      const oldest = this.chats.keys().next().value;
      if (oldest !== undefined) { this.chats.delete(oldest); this.seqs.delete(oldest); }
    }
    this.chats.set(id, chat);
  }

  // 不是你本人的消息静默丢掉，但记一行原因（不记正文）；群消息可能很多，只记前 5 条和每第 100 条
  private drop(why: string): void {
    this.dropped++;
    if (this.dropped <= 5 || this.dropped % 100 === 0) this.d.log(`私聊指令：丢掉一条消息（第 ${this.dropped} 条）：${why}`);
  }

  async reply(id: string, text: string): Promise<void> {
    const chat = this.chats.get(id);
    if (!chat) { this.d.log(`私聊指令：找不到 ${id} 对应的会话，回话发不出去`); return; }
    await this.send(chat, id, text);
  }

  private send(chat: string, id: string, text: string): Promise<void> {
    if (!CHAT.test(chat) || !text.trim()) return Promise.resolve();
    const seq = (this.seqs.get(id) ?? 0) + 1;
    this.seqs.set(id, seq);
    const key = replyIdempotencyKey(id, seq);
    const prev = this.queues.get(chat) ?? Promise.resolve();
    const job = prev.catch(() => {}).then(() => this.deliver(chat, text, key));
    const tail = job.finally(() => { if (this.queues.get(chat) === tail) this.queues.delete(chat); });
    this.queues.set(chat, tail);
    return tail;
  }

  // 瞬态失败时复用同一幂等键重试一次：既抗网络抖动，又靠飞书 uuid 去重避免重复发出
  private async deliver(chat: string, text: string, key: string): Promise<void> {
    const args = ['im', '+messages-send', '--as', 'bot', `--chat-id=${chat}`, `--text=${text}`, `--idempotency-key=${key}`];
    let r = await this.d.query(args);
    if (!r.ok && !this.stopped && r.error?.type !== 'validation' && !r.error?.missingScopes.length) {
      const delay = this.d.retryDelayMs ?? SEND_RETRY_MS;
      if (delay > 0) await pause(delay);
      if (!this.stopped) r = await this.d.query(args);
    }
    if (!r.ok) this.d.log(`私聊指令：回话没发出去：${(r.error?.message ?? '').slice(0, 160)}`);
  }
}
