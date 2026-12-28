import { createHash } from 'node:crypto';
import { localTime } from '../shared/time.ts';
import { textSimilarity } from '../shared/similarity.ts';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
  via?: string;                     // 顺着这条的标签带出来的相关条目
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
  volatile?: boolean;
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
      const only = { layer: wantMemory.length === 1 ? wantMemory[0] : undefined, status: statuses, since: q.since, until: q.until };
      const ranked = new Map(q.query?.trim() ? this.store.searchMemory(q.query, limit * 5, only).map((r) => [r.id, r.rank]) : []);
      const candidates = q.query?.trim()
        ? [...ranked.keys()].map((id) => this.store.getMemory(id)).filter((m): m is MemoryEntry => !!m)
        : this.store.listMemory({ ...only, limit: limit * 5 });
      for (const m of candidates) {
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
        ? this.store.searchEpisodes(q.query, limit * 3, { since: q.since, until: q.until }).map((r) => this.store.getEpisode(r.id)).filter((e): e is Episode => !!e)
        : this.store.listEpisodes({ since: q.since, until: q.until, limit: limit * 3 });
      for (const e of eps) hits.push({ id: e.id, layer: 'episode', text: e.text, ts: e.ts, kind: e.kind, score: 0.3 + 0.7 * recency(e.ts) });
    }
    if (layers.includes('goal')) {
      const needle = (q.query ?? '').trim().toLowerCase();
      for (const g of this.store.listGoals()) {
        if (needle && !`${g.statement} ${g.hypothesis ?? ''} ${g.tags.join(' ')}`.toLowerCase().includes(needle)) continue;
        hits.push({ id: g.id, layer: 'goal', text: describeGoal(g), ts: g.createdAt, status: g.state, score: 0.8 });
      }
    }
    if (q.query?.trim()) this.expandRelated(hits, wantMemory, statuses, inRange);
    hits.sort((a, b) => b.score - a.score);
    const out: RecallHit[] = [];
    for (const h of hits) {
      if (out.length >= limit) break;
      if ((h.layer === 'fact' || h.layer === 'experience') && out.some((k) => k.layer === h.layer && k.status === h.status && textSimilarity(k.text, h.text) >= 0.9)) continue;
      out.push(h);
    }
    const ts = now.toISOString();
    for (const h of out) {
      if (opts.touch !== false && (h.layer === 'fact' || h.layer === 'experience')) {
        this.store.updateMemory(h.id, { recallCount: (h.recallCount ?? 0) + 1, lastRecalledAt: ts });
      }
    }
    return out;
  }

  // 顺着标签把相关条目带出来：想起一个主题时，和它同主题的别的条目常也有用
  private expandRelated(hits: RecallHit[], layers: MemoryLayer[], statuses: MemoryEntry['status'][], inRange: (ts: string) => boolean): void {
    const seeds = hits.filter((h) => h.layer === 'fact' || h.layer === 'experience').slice(0, 3);
    if (!seeds.length) return;
    const seen = new Set(hits.map((h) => h.id));
    const all = this.store.listMemory({ status: statuses });
    for (const seed of seeds) {
      const tags = new Set(seed.tags ?? []);
      if (!tags.size) continue;
      for (const m of all) {
        if (seen.has(m.id) || !layers.includes(m.layer) || !statuses.includes(m.status) || !inRange(m.createdAt)) continue;
        const shared = m.tags.filter((t) => tags.has(t)).length;
        if (!shared) continue;
        seen.add(m.id);
        hits.push({
          id: m.id, layer: m.layer, text: m.text, ts: m.createdAt, source: { type: m.sourceType, ref: m.sourceRef },
          confidence: m.confidence, status: m.status, tags: m.tags, recallCount: m.recallCount, supersedes: m.supersedes,
          via: seed.id, score: seed.score * 0.4 * Math.min(1, shared / tags.size),
        });
      }
    }
  }

  // ---- 记住 ----

  remember(input: RememberInput, by: MemoryEntry['by'], now: Date = new Date()): { ok: true; id: string; superseded: string | null } | Rejected {
    if (input.layer !== 'fact' && input.layer !== 'experience') return reject('layer 只能是 fact 或 experience');
    const text = (input.text ?? '').trim();
    if (!text) return reject('text 不能为空');
    if ([...text].length > MAX_TEXT) return reject(`text 超过 ${MAX_TEXT} 字`);
    // 缺来源缺可信度不拒（模型常忘，拒了只是白费一轮）：按推断处理，可信度封顶 0.7
    const sourced = !!input.source && SOURCE_TYPES.includes(input.source.type);
    const source = sourced ? input.source! : { type: 'inferred' as const, ref: null };
    const rawConf = typeof input.confidence === 'number' && input.confidence >= 0 && input.confidence <= 1 ? input.confidence : 0.6;
    const confidence = sourced ? rawConf : Math.min(rawConf, 0.7);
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
      volatile: !!input.volatile, verifiedAt: null,
    });
    if (superseded) this.store.updateMemory(superseded, { status: 'superseded', supersededBy: id });
    this.markViewsDirty();
    return { ok: true, id, superseded };
  }

  // 拿证据核对过、当时仍成立：记下核对时刻，长久被核对的不会被当成可疑的反复报
  verify(id: string, now: Date = new Date()): { ok: true } | Rejected {
    const m = this.store.getMemory(id);
    if (!m) return reject(`${id} 不存在`);
    if (m.status !== 'active') return reject(`${id} 已是 ${m.status}，不能核对`);
    this.store.updateMemory(id, { verifiedAt: now.toISOString() });
    return { ok: true };
  }

  // 整理时发现一条事实会随时间变（版本、PR 状态、临时结论）：标成易过期，之后按账重核；确认稳定了可以取消
  setVolatile(id: string, volatile: boolean): { ok: true; volatile: boolean } | Rejected {
    const m = this.store.getMemory(id);
    if (!m) return reject(`${id} 不存在`);
    if (m.status !== 'active') return reject(`${id} 已是 ${m.status}，不能改标记`);
    this.store.updateMemory(id, { volatile });
    this.markViewsDirty();
    return { ok: true, volatile };
  }

  // 每次醒来自动预取：只按"为什么醒"里出现的标签和英文标识符匹配，故意保守——宁可少给，不要拿噪音占住注意力
  prefetch(reasons: string[], limit = 5): MemoryEntry[] {
    const text = reasons.join(' ');
    if (!text.trim()) return [];
    const active = this.store.listMemory({ status: ['active'] });
    const freq = new Map<string, number>();
    for (const m of active) for (const t of new Set(m.tags)) freq.set(t, (freq.get(t) ?? 0) + 1);
    const ascii = [...new Set((text.match(/[A-Za-z][\w.+#-]{1,30}/g) ?? []).map((w) => w.toLowerCase()))].filter((w) => w.length >= 2);
    const scored: Array<{ m: MemoryEntry; score: number }> = [];
    for (const m of active) {
      let score = 0;
      for (const t of new Set(m.tags)) {
        if (t.length < 2 || !text.includes(t)) continue;
        score += 1 / Math.log(2 + (freq.get(t) ?? 1));   // 越少见的标签越有指向性
      }
      const lower = m.text.toLowerCase();
      for (const w of ascii) if (lower.includes(w)) score += 0.8;
      if (score >= PREFETCH_MIN) scored.push({ m, score });
    }
    scored.sort((a, b) => b.score - a.score || b.m.confidence - a.m.confidence || b.m.createdAt.localeCompare(a.m.createdAt));
    return scored.slice(0, limit).map((x) => x.m);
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

  // ---- 视图：索引、主题页、用户改动检测（§3.5）----

  private viewPath(f: string): string { return join(this.memoryDir, f); }

  markViewsDirty(): void { this.store.setChief('views_dirty', '1'); }

  // 已经渲染过的主题页（相对路径）。用户没碰过的旧页面在重新渲染时删掉，碰过的等心智收下再删
  private renderedPages(): string[] {
    try {
      const a = JSON.parse(this.store.getChief('view_pages') ?? '[]') as unknown;
      return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  }

  private viewFiles(): string[] { return ['world.md', 'known.md', ...this.renderedPages()]; }

  // 返回被用户改过、尚未被心智收下的视图。改动存进经历并由调用方发 memory.edited 信号。
  detectUserEdits(now: Date = new Date()): Array<{ file: string; diff: string; episodeId: string }> {
    const out: Array<{ file: string; diff: string; episodeId: string }> = [];
    for (const f of this.viewFiles()) {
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
    for (const f of this.viewFiles()) this.store.setChief(`view_pending:${f}`, null);
  }

  // 没有未收下的用户改动、且内容有变化时才写文件
  renderViews(now: Date = new Date()): string[] {
    const texts = this.renderAll(now);
    // 主题没了：先删掉我们渲染过、用户没动过的旧页再写新的（只换了大小写的旧名，在 macOS 上就是新页那个文件）；用户动过的等收下后再删
    const next = [...texts.keys()].filter((f) => f.startsWith(`${PAGE_DIR}/`));
    const keepPending: string[] = [];
    for (const f of this.renderedPages()) {
      if (next.includes(f)) continue;
      if (this.store.getChief(`view_pending:${f}`)) { keepPending.push(f); continue; }
      rmSync(this.viewPath(f), { force: true });
      this.store.setChief(`view_hash:${f}`, null);
      this.store.setChief(`view_text:${f}`, null);
    }
    const written: string[] = [];
    for (const [f, text] of texts) {
      if (this.store.getChief(`view_pending:${f}`) || keepPending.some((p) => foldName(p) === foldName(f))) continue;
      const path = this.viewPath(f);
      const h = sha(text);
      if (existsSync(path) && this.store.getChief(`view_hash:${f}`) === h && sha(readFileSync(path, 'utf8')) === h) continue;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      this.store.setChief(`view_hash:${f}`, h);
      this.store.setChief(`view_text:${f}`, text);
      written.push(f);
    }
    this.store.setChief('view_pages', JSON.stringify([...next, ...keepPending]));
    this.store.setChief('views_dirty', null);
    return written;
  }

  viewsDirty(): boolean { return this.store.getChief('views_dirty') === '1'; }

  private header(title: string, now: Date): string {
    return `# ${title}\n\n> 由 antevoro 渲染于 ${localTime(now)}。你可以直接改：改动会作为你说的话（来源 user_edited）被心智整理进记忆，之后这个文件会重新渲染。每条末尾是来源、可信度和编号。\n`;
  }

  // 某一刻的视图文本（回放用）：那时还活着的记忆、那时之前的反应；不写文件
  renderViewsAsOf(at: Date): Record<string, string> & { 'world.md': string; 'known.md': string } {
    const all = this.renderAll(at, at.toISOString());
    return {
      'world.md': all.get('world.md')!,
      'known.md': all.get('known.md')!,
      ...Object.fromEntries([...all].filter(([f]) => f !== 'world.md' && f !== 'known.md')),
    };
  }

  // 摘要里的记忆索引：顶层小，细节在主题页和 recall 里
  index(): MemoryIndex {
    const facts = this.store.listMemory({ layer: 'fact', status: ['active'] });
    const exps = this.store.listMemory({ layer: 'experience', status: ['active'] });
    const counts = new Map<string, { facts: number; experiences: number }>();
    const add = (tag: string, layer: 'facts' | 'experiences') => {
      const c = counts.get(tag) ?? { facts: 0, experiences: 0 };
      c[layer]++; counts.set(tag, c);
    };
    for (const m of facts) add(sectionOf(m), 'facts');
    for (const m of exps) add(sectionOf(m), 'experiences');
    const sections = [...counts.entries()].map(([tag, c]) => ({ tag, ...c }))
      .sort((a, b) => b.facts + b.experiences - (a.facts + a.experiences) || a.tag.localeCompare(b.tag, 'zh'));
    return { facts: facts.length, experiences: exps.length, core: pickCore(facts).slice(0, 5), sections };
  }

  private renderAll(now: Date, asOf: string | null = null): Map<string, string> {
    const { facts, exps } = this.loadActive(asOf);
    const pages = pageNames(neededPageTags(facts, exps));
    const out = new Map<string, string>();
    out.set('world.md', this.renderWorld(now, facts, pages));
    out.set('known.md', this.renderKnown(now, exps, pages));
    for (const [tag, page] of pages) {
      const f = facts.filter((m) => tagsOf(m).includes(tag));
      const e = exps.filter((m) => tagsOf(m).includes(tag));
      if (f.length || e.length) out.set(page, this.renderPage(tag, now, f, e, pages));
    }
    return out;
  }

  private loadActive(asOf: string | null): { facts: MemoryEntry[]; exps: MemoryEntry[] } {
    const load = (layer: MemoryLayer) => {
      const rows = asOf
        ? this.store.listMemory({ layer, status: ['active', 'superseded', 'archived'] }).filter((m) => statusAsOf(this.store, m, asOf) === 'active')
        : this.store.listMemory({ layer, status: ['active'] });
      return rows;
    };
    return { facts: load('fact'), exps: load('experience') };
  }

  private factLine(m: MemoryEntry, pages: Map<string, string>, max = 0): string {
    const mark = m.sourceType === 'user_said' || m.sourceType === 'user_edited' ? '' : ' ⚑';
    const page = pages.get(sectionOf(m));
    const chars = [...m.text];
    const text = max > 0 && chars.length > max ? `${chars.slice(0, max).join('')}…` : m.text;
    return `- ${text}${mark} （${m.sourceType} ${m.confidence}，${m.id}${page ? `，[主题页](${page})` : ''}）`;
  }

  private renderWorld(now: Date, facts: MemoryEntry[], pages: Map<string, string>): string {
    const L = [this.header('world.md：我对你的世界的理解', now)];
    L.push('> 这是索引：核心事实在「核心」，每个主题只列几条；完整内容在 pages/ 下按主题分页，或者用 recall 查具体条目。\n');
    if (pages.size) L.push(`主题页：${[...pages.entries()].map(([tag, page]) => `[${tag}](${page})`).join('、')}\n`);
    const core = pickCore(facts);
    if (core.length) {
      L.push('\n## 核心\n');
      for (const m of sortedEntries(core)) L.push(this.factLine(m, pages, 200));
    }
    const sections = groupBySection(facts);
    L.push(`\n## 主题（${sections.size}）\n`);
    if (!facts.length) L.push('（还没有事实。冷启动之后这里会有内容。）');
    for (const [sec, ms] of sortGroups(sections)) {
      const page = pages.get(sec);
      if (ms.length <= SECTION_INLINE || !page) {
        L.push(`\n### ${sec}\n`);
        for (const m of sortedEntries(ms)) L.push(this.factLine(m, pages, 160));
      } else {
        L.push(`\n### [${sec}](${page})（${ms.length} 条）\n`);
        for (const m of sortedEntries(ms).slice(0, SECTION_TOP)) L.push(this.factLine(m, pages, 160));
        L.push(`- …还有 ${ms.length - SECTION_TOP} 条，见 [主题页](${page})，或 recall 查「${sec}」`);
      }
    }
    L.push('\n⚑ 标记的来自观察、手、网页或推断，不是你亲口说的。\n');
    return L.join('\n');
  }

  private renderKnown(now: Date, exps: MemoryEntry[], pages: Map<string, string>): string {
    const L = [this.header('known.md：什么对你有效', now)];
    const sections = groupBySection(exps);
    L.push(`\n## 经验（${exps.length} 条）\n`);
    if (!exps.length) L.push('（还没有经验。）');
    for (const [sec, ms] of sortGroups(sections)) {
      if (sections.size > 1) L.push(`\n### ${sec}\n`);
      for (const m of sortedEntries(ms)) L.push(this.factLine(m, pages, 180));
    }
    const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const reacted = this.store.listItems({ status: ['reacted'] }).filter((i) => (i.reactedAt ?? '') >= since).slice(0, 40);
    L.push('\n## 最近 30 天你的反应\n');
    if (!reacted.length) L.push('（无）');
    for (const i of reacted) L.push(`- ${(i.reactedAt ?? '').slice(0, 10)} ${i.reaction} 「${i.title.slice(0, 60)}」`);
    L.push('');
    return L.join('\n');
  }

  private renderPage(tag: string, now: Date, facts: MemoryEntry[], exps: MemoryEntry[], pages: Map<string, string>): string {
    const L = [this.header(`主题：${tag}`, now)];
    L.push(`> world.md 索引里「${tag}」的完整内容。\n`);
    // 日志型主题按时间倒序，只留最近几条；其余主题按可信度/召回排，页面上限挡住无限膨胀
    const log = LOG_TAGS.has(tag);
    const order = log
      ? [...facts, ...exps].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      : [...sortedEntries(facts), ...sortedEntries(exps)];
    const cap = log ? LOG_KEEP : PAGE_MAX_ENTRIES;
    const pickedF: MemoryEntry[] = []; const pickedE: MemoryEntry[] = [];
    let omitted = 0; let chars = 0;
    for (const m of order) {
      const line = this.factLine(m, pages);
      const count = pickedF.length + pickedE.length;
      if (count >= cap || (count > 0 && chars + line.length > PAGE_MAX_CHARS)) { omitted++; continue; }
      chars += line.length;
      (m.layer === 'fact' ? pickedF : pickedE).push(m);
    }
    L.push(`\n## 事实（${facts.length}）\n`);
    if (!pickedF.length) L.push('（无）');
    for (const m of pickedF) L.push(this.factLine(m, pages));
    L.push(`\n## 经验（${exps.length}）\n`);
    if (!pickedE.length) L.push('（无）');
    for (const m of pickedE) L.push(this.factLine(m, pages));
    if (omitted) L.push(`\n- …还有 ${omitted} 条没列出（${log ? `日志只留最近 ${LOG_KEEP} 条` : `页面最多列 ${PAGE_MAX_ENTRIES} 条或约 ${Math.round(PAGE_MAX_CHARS / 1000)}KB`}）：用 recall 查「${tag}」`);
    const related = relatedTags([...facts, ...exps], tag, pages);
    if (related.length) {
      L.push('\n## 相关主题\n');
      for (const r of related) L.push(`- [${r.tag}](${pages.get(r.tag)})（一起出现 ${r.n} 次）`);
    }
    const goals = relatedGoals(this.store, [...facts, ...exps]);
    if (goals.length) {
      L.push('\n## 相关目标\n');
      for (const g of goals) L.push(`- ${describeGoal(g)}`);
    }
    L.push('');
    return L.join('\n');
  }
}

export interface MemoryIndex {
  facts: number;
  experiences: number;
  core: MemoryEntry[];
  sections: Array<{ tag: string; facts: number; experiences: number }>;
}

const PAGE_DIR = 'pages';
const SECTION_INLINE = 5;
const SECTION_TOP = 3;
const CORE_LIMIT = 12;
// 主题页是"按需读细节"的地方，不是档案馆：一个主题长到几万 token 就失去按需的价值（文章里 wiki 膨胀到语料 1.77 倍的反例）
const PAGE_MAX_ENTRIES = 40;
const PAGE_MAX_CHARS = 16_000;
// 日志型主题（交接）：按时间流水，旧的不再回到页面，只留最近几条指回 recall
const LOG_TAGS = new Set(['交接']);
const LOG_KEEP = 12;
const PREFETCH_MIN = 0.35;

const tagsOf = (m: MemoryEntry): string[] => (m.tags.length ? m.tags : ['其他']);
const sectionOf = (m: MemoryEntry): string => tagsOf(m)[0]!;

function sortedEntries(ms: MemoryEntry[]): MemoryEntry[] {
  return [...ms].sort((a, b) => b.confidence - a.confidence || b.recallCount - a.recallCount || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

function pickCore(facts: MemoryEntry[]): MemoryEntry[] {
  return sortedEntries(facts.filter((m) => m.tags.includes('核心') || ((m.sourceType === 'user_said' || m.sourceType === 'user_edited') && m.confidence >= 0.8))).slice(0, CORE_LIMIT);
}

function groupBySection(ms: MemoryEntry[]): Map<string, MemoryEntry[]> {
  const out = new Map<string, MemoryEntry[]>();
  for (const m of ms) {
    const t = sectionOf(m);
    if (!out.has(t)) out.set(t, []);
    out.get(t)!.push(m);
  }
  return out;
}

function sortGroups(groups: Map<string, MemoryEntry[]>): Array<[string, MemoryEntry[]]> {
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], 'zh'));
}

// 主题页只为"长大"的主题或跨多条的主题建：小主题留在 world.md 里，避免一页一条的碎片
function neededPageTags(facts: MemoryEntry[], exps: MemoryEntry[]): string[] {
  const count = new Map<string, number>();
  const sectionCount = new Map<string, number>();
  for (const m of [...facts, ...exps]) {
    for (const t of tagsOf(m)) count.set(t, (count.get(t) ?? 0) + 1);
    const s = sectionOf(m);
    sectionCount.set(s, (sectionCount.get(s) ?? 0) + 1);
  }
  return [...count.keys()].filter((t) => (sectionCount.get(t) ?? 0) > SECTION_INLINE || (count.get(t) ?? 0) >= 3).sort((a, b) => a.localeCompare(b, 'zh'));
}

function sanitizeTag(s: string): string {
  return s.trim().replace(/[\/\\:：]+/g, '-').replace(/\s+/g, '-').replace(/[^\p{L}\p{N}._-]/gu, '').replace(/^\.+/, '').slice(0, 60);
}

// macOS 的文件名不分大小写、也不分 Unicode 的组合写法：API.md 和 api.md 是同一个文件
const foldName = (name: string): string => name.normalize('NFC').toLowerCase();

function pageNames(tags: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const tag of [...new Set(tags)].sort((a, b) => a.localeCompare(b, 'zh'))) {
    const base = sanitizeTag(tag) || '其他';
    let name = base;
    if (used.has(foldName(name))) name = `${base}-${sha(tag).slice(0, 6)}`;
    while (used.has(foldName(name))) name = `${base}-${sha(`${tag}:${name}`).slice(0, 6)}`;
    used.add(foldName(name));
    out.set(tag, `${PAGE_DIR}/${name}.md`);
  }
  return out;
}

function relatedTags(ms: MemoryEntry[], tag: string, pages: Map<string, string>): Array<{ tag: string; n: number }> {
  const count = new Map<string, number>();
  for (const m of ms) for (const t of tagsOf(m)) if (t !== tag) count.set(t, (count.get(t) ?? 0) + 1);
  return [...count.entries()]
    .filter(([t]) => pages.has(t))
    .map(([t, n]) => ({ tag: t, n }))
    .sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag, 'zh'))
    .slice(0, 8);
}

function relatedGoals(store: Store, ms: MemoryEntry[]): Goal[] {
  const ids = [...new Set(ms.map((m) => m.goalId).filter((x): x is string => !!x))].slice(0, 6);
  return ids.map((id) => store.getGoal(id)).filter((g): g is Goal => !!g);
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
