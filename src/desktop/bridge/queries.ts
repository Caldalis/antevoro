import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../../store/repo.ts';
import { loadConfig, type AntevoroConfig } from '../../shared/config.ts';
import { DEFAULT_GUARD, type InboxItem, type Trigger } from '../../shared/types.ts';
import { Guard } from '../../daemon/guard.ts';
import { deriveAttention } from '../../daemon/attention.ts';
import { readHalt } from '../../daemon/halt.ts';
import { readPending } from '../../daemon/pending.ts';
import { computeMetrics } from '../../daemon/metrics.ts';
import { reviewMemory } from '../../daemon/memory-review.ts';
import { isLive, nextDue, parseDuration } from '../../daemon/triggers.ts';
import { Workspace } from '../../daemon/workspace.ts';
import { parseRecipe, describeRecipe, pushPreview, type Recipe } from '../../daemon/landing/index.ts';
import { levelNeeded, levelRank } from '../../daemon/record.ts';
import { listReplays, renderReplay } from '../../daemon/replay/index.ts';
import { listSecrets } from '../../daemon/secrets.ts';
import * as launchd from '../../daemon/launchd.ts';
import { readPerception, describePerception } from '../../cli/status.ts';
import { readPlugins, describePlugin, describePlugins, anyFocused } from '../../daemon/plugins/state.ts';
import { nextWake, cruiseOf } from '../../cli/overview.ts';
import { collectChecks } from '../../cli/doctor.ts';
import { renderWebCall } from '../../cli/web.ts';
import type { WebData, WebCallView, PluginsData } from '../api.ts';
import type { ActivityData, CeilingView, CheckView, DiffData, GoalsData, GuardData, InboxData, ItemView, LarkData, MemoryDetail, MemoryEntry, MemoryReviewView, MetricsView, Overview, PerceptionData, RunningApp, SecretRow, ServiceData, TriggerView, WakeDetail } from '../api.ts';

// 桌面端的读：和 CLI 一样只读地开库，把库里的东西整理成界面要的形状。不写库、不调模型。

const TYPE_ORDER = ['decide', 'question', 'finding', 'candidate', 'status'];
// 状态描述复用 CLI 的那几句；界面上不说 daemon，也不让人去敲命令（授权在界面上有按钮）
const plain = (s: string): string => s.replace(/daemon/g, 'antevoro');
const DIFF_LIMIT = 400_000;

// 不可撤销的动作确认前要看的全貌：和 antevoro confirm 打印的是同一份内容，按段给界面
function confirmParts(r: Recipe): Array<{ label: string; text: string }> {
  const parts = [{ label: '它会原样执行', text: describeRecipe(r) }];
  if (r.kind === 'git.push') parts.push({ label: '要推的提交', text: pushPreview(r) });
  if (r.kind === 'shell') parts.push({ label: '命令', text: `目录：${r.cwd}\n$ ${r.cmd}\n${r.undoCmd ? `撤销：$ ${r.undoCmd}` : '没有撤销命令'}` });
  if (r.kind === 'http') parts.push({ label: '请求', text: `${r.method} ${r.url}\n${r.body ?? '（无请求体）'}` });
  if (r.kind === 'lark.send') parts.push({ label: '消息', text: `收件人：${r.toName}（${r.to}）\n${r.text}` });
  if (r.kind === 'agent') parts.push({ label: '桌面操作', text: `应用：${r.appName}（${r.app}）\n任务：${r.task}\n做成的标志：界面上出现含「${r.expect}」的${r.expectRole ?? '元素'}\n上限：${r.maxSteps} 步、${r.timeoutSec} 秒` });
  return parts;
}

export class Queries {
  private workspace: { key: string; ws: Workspace } | null = null;
  private readonly home: string;
  constructor(home: string) { this.home = home; }

  get dbPath(): string { return join(this.home, 'store.sqlite'); }
  get hasData(): boolean { return existsSync(this.dbPath); }

  // config.toml 写坏了也要能开界面：读不了就按默认值走，配置页会把错误显示出来
  config(): AntevoroConfig {
    try { return loadConfig(this.home); } catch { return loadConfig(join(this.home, '.unreadable-config')); }
  }

  private read<T>(fn: (store: Store) => T, empty: T): T {
    if (!this.hasData) return empty;
    const store = new Store(this.dbPath, { readonly: true });
    try { return fn(store); } finally { store.close(); }
  }

  private repos(roots: string[]): string[] {
    const key = roots.join('\n');
    if (this.workspace?.key !== key) this.workspace = { key, ws: new Workspace(roots) };
    return roots.length ? this.workspace.ws.repos().map((r) => r.name) : [];
  }

  overview(daemon: { up: boolean; pid: number | null }): Overview {
    const cfg = this.config();
    const now = new Date();
    const perception = readPerception(this.home);
    const plugins = readPlugins(this.home);
    const empty: Overview = {
      home: this.home, hasData: false, daemon, halt: null, ceiling: null,
      attention: { state: 'away', idleMinutes: null },
      chief: { thread: null, rotations: 0, awake: false, lastWake: null },
      pending: [], hands: { running: [], undisposed: 0 },
      inbox: { open: 0, held: 0, byType: {}, oldestPublishedAt: null },
      budget: { dayTokens: 0, dailyTokens: DEFAULT_GUARD.dailyTokens, monthTokens: 0, monthlyTokens: DEFAULT_GUARD.monthlyTokens, wakesThisHour: 0, maxWakesPerHour: DEFAULT_GUARD.maxChiefWakesPerHour },
      nextWake: null,
      week: { wakes: 0, wakesWithoutDecision: 0, wakesPerUsefulDecision: null, published: 0, reacted: 0, landed: 0, undone: 0, streakDays: 0, tokensChief: 0, tokensHands: 0 },
      goals: { top: 0, small: 0, trial: 0 },
      perception: plain(describePerception(perception)), plugins: describePlugins(plugins, false).map((l) => plain(l)), repos: [],
    };
    return this.read((store) => {
      const guard = new Guard(store, cfg.guard);
      const attention = deriveAttention(store, now, perception, anyFocused(plugins));
      const ctx = guard.context(now, attention.state);
      const v = guard.values();
      const halt = readHalt(store);
      const lastWake = store.listWakes(1)[0];
      const open = store.listItems({ status: ['published', 'held'] });
      const published = open.filter((i) => i.status === 'published');
      const byType: Overview['inbox']['byType'] = {};
      for (const i of published) byType[i.type] = (byType[i.type] ?? 0) + 1;
      const next = nextWake(store, now, halt ? null : cruiseOf(v, attention.state));
      const m = computeMetrics(store, new Date(now.getTime() - 7 * 86_400_000).toISOString(), now.toISOString());
      const goals = store.listGoals().filter((g) => g.state !== 'archived' && g.state !== 'done');
      return {
        ...empty, hasData: true,
        halt: halt ? { at: halt.at, why: halt.why } : null,
        ceiling: guard.ceiling(now),
        attention,
        chief: {
          thread: store.getChief('thread_id'), rotations: Number(store.getChief('rotations') ?? 0),
          awake: daemon.up && !!lastWake && lastWake.endedWith === null,
          lastWake: lastWake ? { id: lastWake.id, ts: lastWake.ts, endedWith: lastWake.endedWith, outcome: lastWake.outcome?.slice(0, 400) ?? null } : null,
        },
        pending: readPending(store).queue.map((e) => ({ reason: e.reason.slice(0, 200), notBefore: new Date(e.notBefore).toISOString(), tries: e.tries, why: e.why.slice(0, 160) })),
        hands: {
          running: store.listHands({ state: ['working', 'queued'] }).map((h) => ({ id: h.id, state: h.state, what: h.what, where: h.repo ? basename(h.repo) : h.dir ?? null, startedAt: h.startedAt })),
          undisposed: store.listHands({ disposed: false }).filter((h) => h.state !== 'working' && h.state !== 'queued').length,
        },
        inbox: { open: published.length, held: open.length - published.length, byType, oldestPublishedAt: published.map((i) => i.publishedAt).filter((t): t is string => !!t).sort()[0] ?? null },
        budget: { dayTokens: ctx.dayTokensUsed, dailyTokens: v.dailyTokens, monthTokens: ctx.monthTokensUsed, monthlyTokens: v.monthlyTokens, wakesThisHour: ctx.wakesThisHour, maxWakesPerHour: v.maxChiefWakesPerHour },
        nextWake: next ? { at: new Date(next.at).toISOString(), why: next.why } : null,
        week: { wakes: m.wakes, wakesWithoutDecision: m.wakesWithoutDecision, wakesPerUsefulDecision: m.wakesPerUsefulDecision, published: m.items.published, reacted: m.items.reacted, landed: m.landed, undone: m.undone, streakDays: m.consolidation.streakDays, tokensChief: m.tokens.chief, tokensHands: m.tokens.hands },
        goals: { top: goals.filter((g) => g.kind === 'top').length, small: goals.filter((g) => g.kind === 'small').length, trial: goals.filter((g) => g.state === 'trial').length },
        repos: this.repos(cfg.workspaces.roots),
      };
    }, empty);
  }

  private itemView(i: InboxItem, goals: Map<string, string>, ceiling: CeilingView | null): ItemView {
    const recipe = i.type === 'decide' ? parseRecipe(i.landing ?? null) : null;
    const open = i.status === 'published' || i.status === 'held';
    const gated = recipe && i.capability && i.rLevel && ceiling && levelRank(ceiling.level) < levelRank(levelNeeded(i.rLevel));
    return {
      id: i.id, type: i.type, status: i.status, title: i.title, whyNow: i.whyNow, detail: i.detail, badges: i.badges, rLevel: i.rLevel, capability: i.capability, options: i.options,
      goalId: i.goalId, goal: i.goalId ? goals.get(i.goalId) ?? null : null,
      publishedAt: i.publishedAt, heldUntil: i.heldUntil ?? null, reaction: i.reaction, reactedAt: i.reactedAt, undoneAt: i.undoneAt ?? null,
      recipe: recipe ? { kind: recipe.kind, describe: describeRecipe(recipe), canDiff: recipe.kind === 'git.merge' || recipe.kind === 'fs.apply', desktop: recipe.kind === 'agent' } : null,
      gatedBy: open && gated ? ceiling.level : null,
      adversary: i.adversary ?? null,
      confirm: open && recipe && i.rLevel === 'R3' ? confirmParts(recipe) : null,
      canUndo: i.status === 'reacted' && ['Y', 'auto'].includes(i.reaction ?? '') && !!i.undo && !i.undoneAt,
    };
  }

  inbox(): InboxData {
    const cfg = this.config();
    return this.read((store) => {
      const ceiling = new Guard(store, cfg.guard).ceiling(new Date());
      const goals = new Map(store.listGoals().map((g) => [g.id, g.statement]));
      // 等着的在前、压后的在后；各自按类型排，要你决定的最前
      const open = store.listItems({ status: ['published', 'held'] }).sort((a, b) => Number(a.status === 'held') - Number(b.status === 'held') || TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt));
      const recent = store.listItems({ status: ['reacted'] }).filter((i) => i.reactedAt && i.reaction !== 'seen').sort((a, b) => (b.reactedAt ?? '').localeCompare(a.reactedAt ?? '')).slice(0, 40);
      return { open: open.map((i) => this.itemView(i, goals, ceiling)), recent: recent.map((i) => this.itemView(i, goals, ceiling)) };
    }, { open: [], recent: [] });
  }

  // 一条"要你决定"的全部改动：手的分支相对目标分支；普通目录的手是副本相对原目录
  diff(itemId: string): DiffData {
    const item = this.read((store) => store.getItem(itemId), null);
    if (!item) throw new Error('这条已经不存在');
    const recipe = parseRecipe(item.landing ?? null);
    const git = (args: string[]) => spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }).stdout ?? '';
    let summary = '', text = '';
    if (recipe?.kind === 'git.merge') {
      summary = git(['-C', recipe.repo, 'diff', '--stat', `${recipe.into}...${recipe.branch}`]);
      text = git(['-C', recipe.repo, 'diff', `${recipe.into}...${recipe.branch}`]);
    } else if (recipe?.kind === 'fs.apply') {
      summary = git(['diff', '--no-index', '--stat', '--', recipe.to, recipe.from]);
      text = git(['diff', '--no-index', '--', recipe.to, recipe.from]);
    } else throw new Error(recipe ? `这条不是文件改动。点头后：${describeRecipe(recipe)}` : '这条没有可看的改动');
    return { title: item.title, summary: summary.trimEnd(), text: text.slice(0, DIFF_LIMIT), truncated: text.length > DIFF_LIMIT };
  }

  goals(): GoalsData {
    const cfg = this.config();
    return this.read((store) => ({ goals: store.listGoals(), ceiling: new Guard(store, cfg.guard).ceiling(new Date()) }), { goals: [], ceiling: null });
  }

  private triggerView(t: Trigger, nowMs: number): TriggerView {
    const live = isLive(t, nowMs);
    const w = t.when;
    const kind = 'at' in w ? '一次' : 'every' in w ? '周期' : 'signal' in w ? '信号' : 'state' in w ? '状态' : 'script' in w ? '脚本' : 'cron';
    let nextAt: number | null = null;
    if (live && 'at' in w) nextAt = new Date(w.at).getTime();
    else if (live && 'every' in w) { const every = parseDuration(w.every); if (every) nextAt = nextDue(every, w.anchor, t.lastFiredAt, t.createdAt); }
    return { trigger: t, live, kind, spent: t.state !== 'active' ? 'disabled' : live ? 'active' : t.maxFires !== null && t.fires >= t.maxFires ? '用完' : '过期', nextAt: nextAt !== null && nextAt > nowMs ? new Date(nextAt).toISOString() : null };
  }

  activity(): ActivityData {
    return this.read((store) => {
      const nowMs = Date.now();
      return { wakes: store.listWakes(80), hands: store.listHands({ limit: 60 }), triggers: store.listTriggers().map((t) => this.triggerView(t, nowMs)), toolCalls: store.listRecentToolCalls(80) };
    }, { wakes: [], hands: [], triggers: [], toolCalls: [] });
  }

  wake(id: string): WakeDetail | null {
    return this.read((store) => {
      const wake = store.getWake(id);
      if (!wake) return null;
      const digest = join(this.home, 'wakes', id, 'digest.md');
      const replays = listReplays(join(this.home, 'wakes'), id).map((r) => ({ ts: r.ts, verdict: r.comparison.verdict, model: r.model, calls: r.calls.length, originalCalls: r.original.length, tokens: r.tokens, endedWith: String(r.endedWith), text: renderReplay(r) }));
      return { wake, digest: existsSync(digest) ? readFileSync(digest, 'utf8') : null, toolCalls: store.listToolCalls(id), replays };
    }, null);
  }

  memory(query: string, layer: 'fact' | 'experience' | 'all', includeInactive: boolean): MemoryEntry[] {
    return this.read((store) => {
      const status: MemoryEntry['status'][] = includeInactive ? ['active', 'superseded', 'archived'] : ['active'];
      const q = query.trim();
      const rows = q
        ? store.searchMemory(q, 80).map((r) => store.getMemory(r.id)).filter((m): m is MemoryEntry => m !== null && status.includes(m.status))
        : store.listMemory({ status, limit: 300 });
      return rows.filter((m) => layer === 'all' || m.layer === layer);
    }, []);
  }

  memoryDetail(id: string): MemoryDetail | null {
    return this.read((store) => {
      const entry = store.getMemory(id);
      if (!entry) return null;
      const chain: MemoryEntry[] = [];
      for (let cur = entry.supersedes; cur && chain.length < 50;) { const o = store.getMemory(cur); if (!o) break; chain.push(o); cur = o.supersedes; }
      return { entry, chain };
    }, null);
  }

  memoryReview(): MemoryReviewView {
    const cfg = this.config();
    const empty: MemoryReviewView = { stale: [], dangling: [], conflicts: [], chains: [], volume: { facts: 0, experiences: 0, superseded: 0, archived: 0, neverRecalled: 0, episodes: 0, signals: 0, toolCalls: 0, activityMinutes: 0, dbMb: 0 }, lines: [] };
    return this.read((store) => reviewMemory(store, new Date(), cfg.workspaces.roots, null, join(cfg.home, 'wakes')), empty);
  }

  metrics(days: number | null): MetricsView {
    const zero: MetricsView = { since: new Date().toISOString(), wakes: 0, wakesWithoutDecision: 0, wakesPerUsefulDecision: null, urgentWakes: 0, noSleepWakes: 0, items: { published: 0, reacted: 0, ignoredOrDropped: 0 }, reactions: {}, nodsPerCompleted: null, landed: 0, undone: 0, aRatio: null, candidateConfirmRate: null, smallGoalsSupported: { supported: 0, total: 0 }, tiers: [], focusedLoudDeliveries: 0, sidecar: { findings: 0, reacted: 0, b: 0 }, consolidation: { streakDays: 0, lastOkAt: null, failed: 0 }, tokens: { chief: 0, hands: 0, adversary: 0, replay: 0 } };
    return this.read((store) => {
      const since = days ? new Date(Date.now() - days * 86_400_000).toISOString() : store.listWakes(100_000).at(-1)?.ts ?? new Date(0).toISOString();
      return computeMetrics(store, since);
    }, zero);
  }

  guard(): GuardData {
    const cfg = this.config();
    const fallback: GuardData = { values: { ...DEFAULT_GUARD, ...(cfg.guard as object) }, defaults: DEFAULT_GUARD, ceiling: null };
    return this.read((store) => { const g = new Guard(store, cfg.guard); return { values: g.values(), defaults: DEFAULT_GUARD, ceiling: g.ceiling(new Date()) }; }, fallback);
  }

  secrets(): SecretRow[] { return listSecrets(this.home); }

  service(): ServiceData {
    return { ...launchd.status(), plist: launchd.plistPath(), log: join(this.home, 'daemon.log') };
  }

  async doctor(): Promise<CheckView[]> {
    if (!this.hasData) return [{ ok: false, name: '数据', note: '还没有数据：antevoro 还没启动过', fix: '在"服务"里安装常驻服务' }];
    const store = new Store(this.dbPath, { readonly: true });
    try { return (await collectChecks(store, this.config())).map((c) => ({ ok: c.ok, name: c.name, note: c.note, fix: c.fix ?? null })); } finally { store.close(); }
  }

  perception(): PerceptionData {
    const p = readPerception(this.home);
    const browsers = p?.browsers ?? {};
    return { describe: plain(describePerception(p)), alive: !!p?.alive, browsers, accessibility: p?.accessibility ?? null, needsBrowserGrant: !!p?.alive && Object.values(browsers).some((s) => s === 'denied' || s === 'would-prompt') };
  }

  // 联网的账：daemon 还是旧版本时库里没有这张表，当作还没有记录
  web(): WebData {
    const cfg = this.config();
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const empty: WebData = { enabled: cfg.web.enabled, usedToday: 0, cap: cfg.web.maxCallsPerDay, calls: [] };
    return this.read((store) => {
      try {
        const calls: WebCallView[] = store.listWebCalls({ limit: 200 }).map((r) => {
          const d = r.detail as { why?: string; title?: string | null; sources?: unknown[]; via?: string };
          return { id: r.id, ts: r.ts, by: r.byKind, ref: r.byRef, kind: r.kind, input: r.input, status: r.status, cached: r.cached, why: d.why ?? null, title: d.title ?? null, sources: d.sources?.length ?? 0, via: d.via ?? null, ms: r.ms };
        });
        return { ...empty, usedToday: store.countWebCallsSince(dayStart.toISOString()), calls };
      } catch { return empty; }
    }, empty);
  }

  webCall(id: string): { text: string } | null {
    return this.read((store) => { try { const r = store.getWebCall(id); return r ? { text: renderWebCall(r, { chief: '思考', hand: '干活' }) } : null; } catch { return null; } }, null);
  }

  // 执行范围设置页的挑选器：跑感知助手的一次性模式列正在运行的普通应用。读不到就把原因说清楚，不抛
  runningApps(): { apps: RunningApp[]; error: string | null } {
    const bin = join(this.home, 'bin', 'antevoro-perception');
    if (!existsSync(bin)) return { apps: [], error: '感知助手还没编译：先启动一次 antevoro，之后再试' };
    const r = spawnSync(bin, ['--running-apps'], { encoding: 'utf8', timeout: 10_000 });
    if (r.error) {
      const old = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
      return { apps: [], error: old ? '感知助手是旧版本：重启 antevoro 后它会重新编译，再试' : `跑不起来：${r.error.message}` };
    }
    if (r.status !== 0) return { apps: [], error: `助手退出了：${String(r.stderr || '').slice(0, 200) || `状态码 ${r.status}`}` };
    try { return { apps: JSON.parse(r.stdout || '[]') as RunningApp[], error: null }; } catch { return { apps: [], error: '助手给的列表不是 JSON' }; }
  }

  plugins(): PluginsData {
    const list = readPlugins(this.home);
    return {
      lines: describePlugins(list, true),
      plugins: (list ?? []).map((p) => ({ name: p.name, label: p.label, health: p.health, line: p.line, enabled: p.enabled, queries: p.queries.map((q) => q.op), actions: p.actions.map((a) => a.op) })),
    };
  }

  lark(): LarkData {
    const p = readPlugins(this.home)?.find((x) => x.name === 'lark');
    const lines = p ? describePlugin(p, true).map((l) => plain(l)) : ['飞书插件没在跑（daemon 没起来过，或在设置里关了）'];
    return { lines, missingScopes: p?.health === 'needs_auth' ? [p.detail] : [] };
  }
}
