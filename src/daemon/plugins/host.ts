import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from '../../store/repo.ts';
import type { SignalBus } from '../bus.ts';
import type { Salience } from '../../shared/types.ts';
import type { PluginConfig } from '../../shared/config.ts';
import { redactSecrets } from '../scrub.ts';
import { discover } from './discover.ts';
import { Runner, type Said } from './runner.ts';
import { raiseNotice, clearNotice } from './notice.ts';
import { PROTOCOL_VERSION, type PluginAction, type PluginQuery } from './protocol.ts';
import { pluginStateFile, type PluginStatus } from './state.ts';
import type { TellReply } from '../tell.ts';
import { renderTellReply } from './reply.ts';

// 插件宿主：发现、拉起，把插件说的话变成总线上的信号（盖章、限流、去重、脱敏），记状态与健康，替心智转发只读查询。
// 插件不碰库；这里是它们和 daemon 之间唯一的门。

const HOUR = 3_600_000;
const MAX_KEYS = 5000;
const QUERY_CHARS = 12_000;
const SCRUB_CHARS = 32_000;          // 查询结果只洗开头这么多再截短
const SCRUB_TAIL = 8_000;            // 切口处可能留着半个密钥，切过的丢掉这么长的尾巴（RSA-8192 的私钥约 6400 字）
const QUERIES_PER_HOUR = 60;
const CRASHES_BEFORE_NOTICE = 3;
const TELLS_PER_HOUR = 20;           // 经插件对它说的话，每小时最多这么多句
const MAX_FOLLOWS = 3;               // 一句话出错排了队或被推迟后，最多再跟几次回音
const MAX_REPLIED = 500;             // 同一次唤醒合并多条私聊消息时去重记忆上限
const DEDUP_MSG_MS = 5_000;          // 无 wakeId 的状态提示（推迟/挡下/急停/超时）短窗口去重
const MAX_ACTION_PARAMS = 512 * 1024;   // 一次动作的参数上限（邮件正文这类都在里面）

const rememberSet = (set: Set<string>, key: string, max: number): void => {
  if (set.has(key)) set.delete(key);
  else if (set.size >= max) { const oldest = set.values().next().value; if (oldest !== undefined) set.delete(oldest); }
  set.add(key);
};
const rememberMap = <V>(map: Map<string, V>, key: string, value: V, max: number): void => {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) { const oldest = map.keys().next().value; if (oldest !== undefined) map.delete(oldest); }
  map.set(key, value);
};
const clipChars = (s: string, max: number): string => (s.length <= max ? s : [...s].slice(0, max).join(''));

// 洗掉密钥再截短。结果可能有十几 MB，先切后洗：脱敏的正则碰上特制文本是平方级的，整份去扫会卡住主循环
function excerpt(full: string): { text: string; truncated: boolean } {
  const cut = full.length > SCRUB_CHARS;
  const clean = redactSecrets(cut ? full.slice(0, SCRUB_CHARS) : full);
  const keep = cut ? Math.max(0, clean.length - SCRUB_TAIL) : clean.length;
  return { text: clean.slice(0, Math.min(QUERY_CHARS, keep)), truncated: cut || clean.length > QUERY_CHARS };
}

export const BUNDLED_PLUGINS = fileURLToPath(new URL('../../../plugins', import.meta.url));   // 仓库自带的插件，默认开
export type PluginSetting = PluginConfig;
export const DEFAULT_PLUGIN_SETTING: PluginSetting = { enabled: null, exclude: [], maxPerHour: 30, options: {} };

export type QueryReply = { ok: true; plugin: string; op: string; text: string; truncated: boolean } | { ok: false; rejected: string };

export interface PluginHostDeps {
  home: string; bundledDir: string; settings: Record<string, PluginSetting>;
  store: Store; bus: SignalBus; log: (l: string) => void; onInbox: () => void; node?: string;
  onTell?: (plugin: string, text: string) => Promise<TellReply | { state: 'sent' }>;   // 插件交来的用户的话：叫醒心智并等回音
  onFollow?: (plugin: string, text: string) => Promise<TellReply | null>;   // 那句话出错排了队或被推迟：重新登记等回音，补跑的结果才有人转述；等太久返回 null
}

interface Live {
  status: PluginStatus; set: PluginSetting; runner: Runner | null; digest: string[]; keys: Set<string>; replied: Map<string, number>;
  windowStart: number; sent: number; dropped: number; queried: number; tells: number; crashes: number; bad: number; capWarned: boolean;
}

export class PluginHost {
  private d: PluginHostDeps;
  private all = new Map<string, Live>();
  private lastWrite = 0;
  private stopped = false;

  constructor(deps: PluginHostDeps) { this.d = deps; }

  start(): void {
    const found = discover([{ dir: join(this.d.home, 'plugins'), bundled: false }, { dir: this.d.bundledDir, bundled: true }]);
    for (const f of found) {
      const set = this.d.settings[f.name] ?? DEFAULT_PLUGIN_SETTING;
      const m = f.manifest;
      // 自带的默认开，用户放进来的默认不跑；清单写 enabled_by_default = false 的（如要凭据的邮件）默认也不跑
      const enabled = set.enabled ?? (f.bundled && (m?.enabledDefault ?? true));
      const health = f.error ? 'invalid' : enabled ? 'starting' : 'off';
      const status: PluginStatus = { name: f.name, label: m?.label ?? f.name, about: m?.about ?? '', enabled, alive: false, health, detail: f.error ?? '', hint: null, line: '', lastSignalAt: null, sentThisHour: 0, droppedThisHour: 0, focused: false, queries: m?.queries ?? [], actions: m?.actions ?? [], tell: !!m?.tell && set.options.allow_tell === true };
      const l: Live = { status, set, runner: null, digest: [], keys: new Set(), replied: new Map(), windowStart: Date.now(), sent: 0, dropped: 0, queried: 0, tells: 0, crashes: 0, bad: 0, capWarned: false };
      this.all.set(f.name, l);
      if (f.error) this.d.log(`[plugins] ${f.name} 不能用：${f.error}`);
      if (!m || !enabled) continue;
      l.runner = new Runner({
        dir: f.dir, manifest: m, node: this.d.node ?? process.execPath, config: set.options, exclude: set.exclude, log: this.d.log,
        onMsg: (msg) => this.handle(l, msg), onBad: (why) => this.bad(l, why), onState: (alive, note) => this.state(l, alive, note),
      });
      l.runner.start();
    }
    this.d.log(`[plugins] ${this.all.size} found; running ${this.running().join(', ') || '(none)'}`);
    this.write(true);
  }

  stop(): void {
    this.stopped = true;
    for (const l of this.all.values()) l.runner?.stop();
    this.write(true);
  }

  // 主循环每拍：让插件自己按节奏决定要不要轮询。暗醒那拍主循环不调这里
  tick(now: Date): void {
    for (const l of this.all.values()) {
      if (!l.runner) continue;
      this.roll(l, now.getTime());
      l.runner.send({ t: 'tick', now: now.toISOString() });
    }
    this.write(false);
  }

  running(): string[] { return [...this.all.values()].filter((l) => l.runner?.alive).map((l) => l.status.name); }
  // 心智用：在跑的插件和它们声明的查询、动作
  catalog(): Array<{ name: string; label: string; about: string; queries: PluginQuery[]; actions: PluginAction[] }> {
    return [...this.all.values()].filter((l) => l.runner?.alive).map((l) => ({ name: l.status.name, label: l.status.label, about: l.status.about, queries: l.status.queries, actions: l.status.actions }));
  }

  // 执行一个插件动作。只有落地链路会调它：校验、对手、等级、用户点头都在那之前做过。
  // 不另设每小时上限：动作不像信号那样可能成批涌来，每一次落地都有审计和经历
  async invoke(name: string, op: string, params: Record<string, unknown>): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
    const l = this.all.get(name);
    if (!l?.runner?.alive) return { ok: false, error: `插件 ${name} 没在跑` };
    if (!l.status.actions.some((a) => a.op === op)) return { ok: false, error: `插件 ${name} 没声明动作 ${op}` };
    if (JSON.stringify(params).length > MAX_ACTION_PARAMS) return { ok: false, error: `动作参数超过 ${MAX_ACTION_PARAMS / 1024} KB` };
    return l.runner.request(op, params);
  }

  inFocus(): boolean { return [...this.all.values()].some((l) => l.status.focused); }

  snapshot(): PluginStatus[] {
    return [...this.all.values()].map((l) => ({ ...l.status, sentThisHour: l.sent, droppedThisHour: l.dropped }));
  }

  // 进摘要的几行：插件自己报的，加上缺授权的提醒（收件箱里已有一条，心智不用再提醒）
  digestLines(): string[] {
    const out: string[] = [];
    for (const l of this.all.values()) {
      const s = l.status;
      if (s.health === 'needs_auth') out.push(`${s.label}没在跑：${s.detail || '缺授权'}（收件箱里已有一条，不用再提醒）。`);
      if (l.runner?.alive) for (const line of l.digest) out.push(line);
    }
    return out;
  }

  async query(name: string, op: string, params: Record<string, unknown>): Promise<QueryReply> {
    const l = this.all.get(name);
    if (!l?.runner?.alive) return { ok: false, rejected: `没有在跑的插件 ${name}；在跑的：${this.running().join('、') || '（没有）'}` };
    if (!l.status.queries.some((q) => q.op === op)) return { ok: false, rejected: `插件 ${name} 没有叫 ${op} 的查询；有：${l.status.queries.map((q) => q.op).join('、') || '（没有）'}` };
    this.roll(l, Date.now());
    if (l.queried >= QUERIES_PER_HOUR) return { ok: false, rejected: `插件 ${name} 这一小时的查询已到上限 ${QUERIES_PER_HOUR}` };
    l.queried++;
    const r = await l.runner.request(op, params);
    if (!r.ok) return { ok: false, rejected: `插件 ${name} 查询失败：${r.error}` };
    return { ok: true, plugin: name, op, ...excerpt(typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 1) ?? '') };
  }

  private handle(l: Live, m: Said): void {
    if (this.stopped) return;   // 停的时候子进程缓冲里的消息也可能到：不再写库
    switch (m.t) {
      case 'hello':
        if (m.protocol !== PROTOCOL_VERSION) this.fail(l, `协议版本 ${m.protocol}，daemon 只认 ${PROTOCOL_VERSION}`);
        else l.crashes = 0;
        return;
      case 'signal': this.signal(l, m); return;
      case 'state': l.status.line = m.line; l.digest = m.digest; this.write(false); return;
      case 'tell': this.told(l, m); return;
      case 'attention': this.focus(l, m.focused); return;
      case 'health': this.health(l, m.status, m.detail, m.hint); return;
    }
  }

  private signal(l: Live, m: Extract<Said, { t: 'signal' }>): void {
    this.roll(l, Date.now());
    if (l.sent >= l.set.maxPerHour) { l.dropped++; return; }
    const key = m.key ? `${l.status.name}:${m.key}` : null;
    if (key && (l.keys.has(key) || this.d.store.hasSignalKey(key))) return;
    if (key) rememberSet(l.keys, key, MAX_KEYS);
    if (m.capped && !l.capWarned) { l.capWarned = true; this.d.log(`[plugins] ${l.status.name} 的信号显著度超过 2，已降到 2`); }
    l.sent++;
    this.emit(l, m.type, key, m.summary, m.salience);
  }

  private emit(l: Live, type: string, key: string | null, summary: string, salience: Salience): void {
    const name = l.status.name;
    const ts = new Date().toISOString();
    l.status.lastSignalAt = ts;
    this.d.bus.emit({ id: `pl-${name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, ts, source: `plugin:${name}`, type, ...(key ? { key } : {}), summary: redactSecrets(summary), salience });
  }

  // 超出限流的合并成一条说明，下一个窗口开始时补发
  private roll(l: Live, t: number): void {
    if (t - l.windowStart < HOUR) return;
    if (l.dropped > 0) this.emit(l, `${l.status.name.replace(/-/g, '_')}.overflow`, null, `${l.status.label}上一小时超出限流（每小时最多 ${l.set.maxPerHour} 条），另有 ${l.dropped} 条没进来`, 1);
    l.windowStart = t; l.sent = 0; l.dropped = 0; l.queried = 0; l.tells = 0;
  }

  // 插件交来的用户的话：清单声明了 tell 且设置里开了 allow_tell 才收。是不是用户本人由插件认，这里只管开关、去重和限流
  private told(l: Live, m: Extract<Said, { t: 'tell' }>): void {
    if (this.stopped || !this.d.onTell) return;
    const name = l.status.name;
    if (!l.status.tell) { this.d.log(`[plugins] ${name} 交来一句话，但它没声明 tell 或设置里没开 allow_tell，丢掉`); return; }
    const key = `tell:${m.id}`;
    if (l.keys.has(key)) return;
    rememberSet(l.keys, key, MAX_KEYS);
    this.roll(l, Date.now());
    const reply = (text: string): void => {
      if (this.stopped) return;
      const ok = l.runner?.send({ t: 'reply', id: m.id, text: clipChars(redactSecrets(text), 2000) });
      if (!ok) this.d.log(`[plugins] ${name} 的回话没送进插件（进程未就绪）`);
    };
    if (l.tells >= TELLS_PER_HOUR) { reply(`这一小时已经说了 ${TELLS_PER_HOUR} 句，先停一下，晚点再说。`); return; }
    l.tells++;
    void this.relay(l, m.from, `（经${l.status.label}）${m.text}`, reply).catch((e: unknown) => this.d.log(`[plugins] ${name} 的话没交成：${e instanceof Error ? e.message : e}`));
  }

  // 先回第一次的结果；已排队要补、或被推迟的，再跟着等补跑的结果，每次都转述给插件。
  // 多条消息并入同一次唤醒时只回一次，避免同份结果连续刷屏
  private async relay(l: Live, from: string | null, text: string, reply: (t: string) => void): Promise<void> {
    const name = l.status.name;
    const retryable = (r: TellReply | { state: 'sent' }): boolean => (r.state === 'failed' && r.retryAt !== null) || r.state === 'deferred';
    let r = await this.d.onTell!(name, text);
    this.emitReply(l, from, r, renderTellReply(r), reply);
    for (let i = 0; i < MAX_FOLLOWS && this.d.onFollow && retryable(r); i++) {
      const next = await this.d.onFollow(name, text);
      if (!next) { this.emitReply(l, from, null, '等了一阵还没轮到它，之后有结果会进收件箱。', reply); return; }
      r = next;
      const body = i === MAX_FOLLOWS - 1 && retryable(r)
        ? `${renderTellReply(r)}（已连续跟进 ${MAX_FOLLOWS} 次仍未轮成，后续结果会进收件箱。）`
        : renderTellReply(r);
      this.emitReply(l, from, r, `补上了：${body}`, reply);
    }
  }

  private emitReply(l: Live, from: string | null, r: TellReply | { state: 'sent' } | null, out: string, reply: (t: string) => void): void {
    const now = Date.now();
    const sender = from ?? '';
    const wakeKey = r && (r.state === 'done' || r.state === 'failed') && r.wakeId ? `${sender}|wake:${r.state}:${r.wakeId}` : null;
    if (wakeKey) {
      if (l.replied.has(wakeKey)) return;
      rememberMap(l.replied, wakeKey, now, MAX_REPLIED);
      reply(out);
      return;
    }
    const msgKey = `${sender}|msg:${out}`;
    const prev = l.replied.get(msgKey);
    if (prev !== undefined && now - prev < DEDUP_MSG_MS) return;
    rememberMap(l.replied, msgKey, now, MAX_REPLIED);
    reply(out);
  }

  private focus(l: Live, focused: boolean): void {
    if (this.stopped) return;
    if (l.status.focused === focused) return;
    l.status.focused = focused;
    const ts = new Date().toISOString();
    this.d.store.insertAttention({ ts, state: focused ? 'focused' : 'gap', source: focused ? `plugin:${l.status.name}` : 'plugin.focus_ended', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null });
  }

  private health(l: Live, status: 'ok' | 'needs_auth' | 'error', detail: string, hint: string | null): void {
    l.status.health = status; l.status.detail = detail; l.status.hint = hint;
    if (status === 'ok') { if (clearNotice(this.d.store, l.status.name, new Date())) this.d.onInbox(); }
    else if (raiseNotice(this.d.store, { name: l.status.name, label: l.status.label, detail: detail || (status === 'needs_auth' ? '缺授权' : '出错'), hint }, new Date())) this.d.onInbox();
    this.write(true);
  }

  private state(l: Live, alive: boolean, note: string | null): void {
    if (this.stopped) return;   // 停的时候子进程退出事件也会来：不再写库
    l.status.alive = alive;
    if (alive) { if (l.status.health !== 'needs_auth') { l.status.health = 'starting'; l.status.detail = ''; } this.write(true); return; }
    l.crashes++;
    this.focus(l, false);
    l.status.health = 'error'; l.status.detail = note ?? '退出了';
    if (l.crashes >= CRASHES_BEFORE_NOTICE) this.health(l, 'error', `插件连着退出 ${l.crashes} 次：${note ?? ''}`, `看 daemon.log 里 [plugin:${l.status.name}] 的行`);
    else this.write(true);
  }

  private fail(l: Live, why: string): void {
    this.d.log(`[plugins] ${l.status.name} 停掉：${why}`);
    l.runner?.stop();
    this.health(l, 'error', why, null);
  }

  private bad(l: Live, why: string): void {
    l.bad++;
    if (l.bad <= 3 || l.bad % 100 === 0) this.d.log(`[plugins] ${l.status.name} 说了不合规的话（第 ${l.bad} 次）：${why}`);
  }

  private write(force: boolean): void {
    const t = Date.now();
    if (!force && t - this.lastWrite < 10_000) return;
    this.lastWrite = t;
    try { mkdirSync(join(this.d.home, 'state'), { recursive: true }); writeFileSync(pluginStateFile(this.d.home), JSON.stringify({ plugins: this.snapshot(), writtenAt: new Date(t).toISOString() })); } catch { /* 下次再写 */ }
  }
}
