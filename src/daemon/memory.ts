import { createHash } from 'node:crypto';
import { localTime } from '../shared/time.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { MemoryEntry, MemoryLayer, SourceType, Episode, Goal, InboxItem } from '../shared/types.ts';
import { SOURCE_TYPES } from '../shared/types.ts';

// 记忆层（architecture-v3 §3）。存储方式固定在这里，内容由心智决定：
// 事实与经验带来源和可信度，取代不覆盖；经历只追加；world.md、known.md 是渲染视图，用户改它是一条信号。

export type RecallLayer = MemoryLayer | 'episode' | 'goal';

export interface RecallQuery {
  query?: string;
  layers?: RecallLayer[];
  since?: string;
  until?: string;
  limit?: number;
  includeSuperseded?: boolean;
  includeArchived?: boolean;
}

export interface RecallHit {
  id: string;
  layer: RecallLayer;
  text: string;
  ts: string;
  source?: { type: SourceType; ref: string | null };
  confidence?: number;
  status?: string;
  tags?: string[];
  recallCount?: number;
  supersedes?: string | null;
  kind?: string;                    // episode 的种类
  score: number;
}

export interface RememberInput {
  layer: MemoryLayer;
  text: string;
  source?: { type: SourceType; ref?: string | null };
  confidence?: number;
  supersedes?: string | null;
  tags?: string[];
  goalId?: string | null;
}

export type Rejected = { ok: false; rejected: string };
const reject = (why: string): Rejected => ({ ok: false, rejected: why });

const MAX_TEXT = 2000;
const RECENCY_HALF_LIFE_DAYS = 90;

export const VIEW_FILES = ['world.md', 'known.md'] as const;
export type ViewFile = (typeof VIEW_FILES)[number];

export class Memory {
  private store: Store;
  private memoryDir: string;
  constructor(store: Store, memoryDir: string) { this.store = store; this.memoryDir = memoryDir; }

  // ---- 回想 ----

  recall(q: RecallQuery, now: Date = new Date(), opts: { touch?: boolean } = {}): RecallHit[] {
    const limit = Math.max(1, Math.min(q.limit ?? 20, 100));
    const layers = q.layers?.length ? q.layers : (['fact', 'experience'] as RecallLayer[]);
    const hits: RecallHit[] = [];
    const nowMs = now.getTime();
    const recency = (ts: string) => Math.exp(-((nowMs - new Date(ts).getTime()) / 86_400_000) / RECENCY_HALF_LIFE_DAYS);
    const inRange = (ts: string) => (!q.since || ts >= q.since) && (!q.until || ts <= q.until);
    const statuses: MemoryEntry['status'][] = ['active', ...(q.includeSuperseded ? ['superseded' as const] : []), ...(q.includeArchived ? ['archived' as const] : [])];

    const wantMemory = layers.filter((l): l is MemoryLayer => l === 'fact' || l === 'experience');
    if (wantMemory.length) {
      const ranked = new Map<string, number>();
      if (q.query?.trim()) for (const r of this.store.searchMemory(q.query, limit * 5)) ranked.set(r.id, r.rank);
      const candidates = q.query?.trim()
        ? [...ranked.keys()].map((id) => this.store.getMemory(id)).filter((m): m is MemoryEntry => !!m)
        : this.store.listMemory({ status: statuses, limit: limit * 5 });
      for (const m of candidates) {
        if (!wantMemory.includes(m.layer) || !statuses.includes(m.status) || !inRange(m.createdAt)) continue;
        const rel = q.query?.trim() ? Math.max(0.05, -(ranked.get(m.id) ?? -0.05)) : 1;
        const score = rel * (0.4 + 0.6 * recency(m.createdAt)) * (0.5 + 0.5 * m.confidence) * (m.status === 'active' ? 1 : 0.6);
        hits.push({
          id: m.id, layer: m.layer, text: m.text, ts: m.createdAt, source: { type: m.sourceType, ref: m.sourceRef },
          confidence: m.confidence, status: m.status, tags: m.tags, recallCount: m.recallCount, supersedes: m.supersedes, score,
        });
      }
    }
    if (layers.includes('episode')) {
      const eps: Episode[] = q.query?.trim()
        ? this.store.searchEpisodes(q.query, limit * 3).map((r) => this.store.getEpisode(r.id)).filter((e): e is Episode => !!e)
        : this.store.listEpisodes({ since: q.since, until: q.until, limit: limit * 3 });
      for (const e of eps) {
        if (!inRange(e.ts)) continue;
        hits.push({ id: e.id, layer: 'episode', text: e.text, ts: e.ts, kind: e.kind, score: 0.3 + 0.7 * recency(e.ts) });
      }
    }
    if (layers.includes('goal')) {
      const needle = (q.query ?? '').trim().toLowerCase();
      for (const g of this.store.listGoals()) {
        if (needle && !`${g.statement} ${g.hypothesis ?? ''} ${g.tags.join(' ')}`.toLowerCase().includes(needle)) continue;
        hits.push({ id: g.id, layer: 'goal', text: describeGoal(g), ts: g.createdAt, status: g.state, score: 0.8 });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    const out = hits.slice(0, limit);
    const ts = now.toISOString();
    for (const h of out) {
      if (opts.touch !== false && (h.layer === 'fact' || h.layer === 'experience')) {
        this.store.updateMemory(h.id, { recallCount: (h.recallCount ?? 0) + 1, lastRecalledAt: ts });
      }
    }
    return out;
  }

  // ---- 记住 ----

  remember(input: RememberInput, by: MemoryEntry['by'], now: Date = new Date()): { ok: true; id: string; superseded: string | null } | Rejected {
    if (input.layer !== 'fact' && input.layer !== 'experience') return reject('layer 只能是 fact 或 experience');
    const text = (input.text ?? '').trim();
    if (!text) return reject('text 不能为空');
    if ([...text].length > MAX_TEXT) return reject(`text 超过 ${MAX_TEXT} 字`);
    // 缺来源缺可信度不拒（模型常忘，拒了只是白费一轮）：按推断处理，可信度封顶 0.7
    const source = input.source && SOURCE_TYPES.includes(input.source.type) ? input.source : { type: 'inferred' as const, ref: null };
    const rawConf = typeof input.confidence === 'number' && input.confidence >= 0 && input.confidence <= 1 ? input.confidence : 0.6;
    const confidence = (input.source ? rawConf : Math.min(rawConf, 0.7));
    let superseded: string | null = null;
    if (input.supersedes) {
      const old = this.store.getMemory(input.supersedes);
      if (!old) return reject(`supersedes 指向的 ${input.supersedes} 不存在`);
      if (old.status !== 'active') return reject(`${input.supersedes} 已是 ${old.status}，不能再被取代`);
      superseded = old.id;
    }
    if (input.goalId && !this.store.getGoal(input.goalId)) return reject(`goal_id ${input.goalId} 不存在`);
    const id = `mem-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.store.insertMemory({
      id, layer: input.layer, text, sourceType: source.type, sourceRef: source.ref ?? null,
      confidence: Math.round(confidence * 100) / 100, by, goalId: input.goalId ?? null,
      tags: (input.tags ?? []).map((t) => String(t).trim()).filter(Boolean).slice(0, 8),
      status: 'active', supersedes: superseded, supersededBy: null, createdAt: now.toISOString(),
      archivedAt: null, archivedWhy: null, recallCount: 0, lastRecalledAt: null,
    });
    if (superseded) this.store.updateMemory(superseded, { status: 'superseded', supersededBy: id });
    this.markViewsDirty();
    return { ok: true, id, superseded };
  }

  // ---- 遗忘：归档，不删 ----

  forget(id: string, why: string, now: Date = new Date()): { ok: true } | Rejected {
    const m = this.store.getMemory(id);
    if (!m) return reject(`${id} 不存在`);
    if (m.status === 'archived') return reject(`${id} 已经归档`);
    if (!why?.trim()) return reject('why 不能为空');
    this.store.updateMemory(id, { status: 'archived', archivedAt: now.toISOString(), archivedWhy: why.trim() });
    this.markViewsDirty();
    return { ok: true };
  }

  // ---- 视图：渲染、用户改动检测（§3.5）----

  private viewPath(f: ViewFile): string { return join(this.memoryDir, f); }

  markViewsDirty(): void { this.store.setChief('views_dirty', '1'); }

  // 返回被用户改过、尚未被心智收下的视图。改动存进经历并由调用方发 memory.edited 信号。
  detectUserEdits(now: Date = new Date()): Array<{ file: ViewFile; diff: string; episodeId: string }> {
    const out: Array<{ file: ViewFile; diff: string; episodeId: string }> = [];
    for (const f of VIEW_FILES) {
      const path = this.viewPath(f);
      if (!existsSync(path)) continue;
      const current = readFileSync(path, 'utf8');
      const rendered = this.store.getChief(`view_hash:${f}`);
      if (!rendered || sha(current) === rendered) continue;
      if (this.store.getChief(`view_pending:${f}`) === sha(current)) continue;   // 这版改动已经记过
      const base = this.store.getChief(`view_text:${f}`) ?? '';
      const diff = lineDiff(base, current);
      const episodeId = this.store.appendEpisode({
        ts: now.toISOString(), kind: 'edit', refId: f,
        text: `用户直接改了 ${f}：\n${diff}`.slice(0, 4000), meta: { file: f },
      });
      this.store.setChief(`view_pending:${f}`, sha(current));
      out.push({ file: f, diff, episodeId });
    }
    return out;
  }

  // 心智处理过一次唤醒之后调：清掉"等心智收下"的标记，允许重新渲染
  ackUserEdits(): void {
    for (const f of VIEW_FILES) this.store.setChief(`view_pending:${f}`, null);
  }

  // 没有未收下的用户改动、且内容有变化时才写文件
  renderViews(now: Date = new Date()): ViewFile[] {
    const written: ViewFile[] = [];
    const texts: Record<ViewFile, string> = { 'world.md': this.renderWorld(now), 'known.md': this.renderKnown(now) };
    for (const f of VIEW_FILES) {
      if (this.store.getChief(`view_pending:${f}`)) continue;
      const path = this.viewPath(f);
      const text = texts[f];
      const h = sha(text);
      if (existsSync(path) && this.store.getChief(`view_hash:${f}`) === h && sha(readFileSync(path, 'utf8')) === h) continue;
      writeFileSync(path, text);
      this.store.setChief(`view_hash:${f}`, h);
      this.store.setChief(`view_text:${f}`, text);
      written.push(f);
    }
    this.store.setChief('views_dirty', null);
    return written;
  }

  viewsDirty(): boolean { return this.store.getChief('views_dirty') === '1'; }

  private header(title: string, now: Date): string {
    return `# ${title}\n\n> 由 antevoro 渲染于 ${localTime(now)}。你可以直接改：改动会作为你说的话（来源 user_edited）被心智整理进记忆，之后这个文件会重新渲染。每条末尾是来源、可信度和编号。\n`;
  }

  // 某一刻的视图文本（回放用）：那时还活着的记忆、那时之前的反应；不写文件
  renderViewsAsOf(at: Date): Record<ViewFile, string> {
    return { 'world.md': this.renderWorld(at, at.toISOString()), 'known.md': this.renderKnown(at, at.toISOString()) };
  }

  private renderWorld(now: Date, asOf: string | null = null): string {
    const facts = asOf ? this.store.listMemory({ layer: 'fact', status: ['active', 'superseded', 'archived'] }).filter((m) => statusAsOf(this.store, m, asOf) === 'active') : this.store.listMemory({ layer: 'fact', status: ['active'] });
    const sections = new Map<string, MemoryEntry[]>();
    for (const m of facts) {
      const sec = m.tags[0] ?? '其他';
      if (!sections.has(sec)) sections.set(sec, []);
      sections.get(sec)!.push(m);
    }
    const L = [this.header('world.md：我对你的世界的理解', now)];
    if (!facts.length) L.push('\n（还没有事实。冷启动之后这里会有内容。）\n');
    for (const [sec, ms] of [...sections.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) {
      L.push(`\n## ${sec}\n`);
      for (const m of ms) L.push(`- ${m.text}${m.sourceType === 'user_said' || m.sourceType === 'user_edited' ? '' : ' ⚑'} （${m.sourceType} ${m.confidence}，${m.id}）`);
    }
    L.push('\n⚑ 标记的来自观察、手、网页或推断，不是你亲口说的。\n');
    return L.join('\n');
  }

  private renderKnown(now: Date, asOf: string | null = null): string {
    const exps = asOf ? this.store.listMemory({ layer: 'experience', status: ['active', 'superseded', 'archived'] }).filter((m) => statusAsOf(this.store, m, asOf) === 'active') : this.store.listMemory({ layer: 'experience', status: ['active'] });
    const L = [this.header('known.md：什么对你有效', now)];
    L.push('\n## 经验\n');
    if (!exps.length) L.push('（还没有经验。）');
    for (const m of exps) L.push(`- ${m.text} （${m.sourceType} ${m.confidence}，${m.id}）`);
    const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const reacted = this.store.listItems({ status: ['reacted'] }).filter((i) => (i.reactedAt ?? '') >= since && (!asOf || (i.reactedAt ?? '') <= asOf)).slice(0, 40);
    L.push('\n## 最近 30 天你的反应\n');
    if (!reacted.length) L.push('（无）');
    for (const i of reacted) L.push(`- ${(i.reactedAt ?? '').slice(0, 10)} ${i.reaction} 「${i.title.slice(0, 60)}」`);
    L.push('');
    return L.join('\n');
  }
}

export function describeGoal(g: Goal): string {
  const parts = [`${g.id} [${g.kind}, ${g.state}, by ${g.by}] ${g.statement}`];
  if (g.hypothesis) parts.push(`假设：${g.hypothesis}`);
  if (g.serves.length) parts.push(`服务于 ${g.serves.join('、')}`);
  parts.push(`战绩 Y${g.record.Y} N${g.record.N} E${g.record.E}`);
  return parts.join('；');
}

export function describeReaction(i: InboxItem): string {
  return `${i.reaction} 「${i.title.slice(0, 60)}」`;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// 够用的行级差异：只列删了哪些行、加了哪些行
export function lineDiff(a: string, b: string): string {
  const A = a.split('\n'); const B = b.split('\n');
  const setA = new Set(A); const setB = new Set(B);
  const removed = A.filter((l) => !setB.has(l) && l.trim());
  const added = B.filter((l) => !setA.has(l) && l.trim());
  return [...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)].join('\n') || '（只有空白变化）';
}

// 一条记忆在某一刻的状态：那时还没记的不存在；之后才被取代或归档的那时还活着
export function statusAsOf(store: Store, m: MemoryEntry, at: string): MemoryEntry['status'] | null {
  if (m.createdAt > at) return null;
  if (m.status === 'superseded' && m.supersededBy && (store.getMemory(m.supersededBy)?.createdAt ?? '') > at) return 'active';
  if (m.status === 'archived' && (m.archivedAt ?? '') > at) return 'active';
  return m.status;
}
