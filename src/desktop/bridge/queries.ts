import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../../store/repo.ts';
import { loadConfig, type AntevoroConfig } from '../../shared/config.ts';
import { DEFAULT_GUARD, type Goal, type InboxItem, type Trigger } from '../../shared/types.ts';
import { readLanguage, type Lang } from '../../shared/locale.ts';
import { APP_VERSION } from '../../shared/version.ts';
import { DEFAULT_GOAL_ID, BOOTSTRAP_TRIGGER_ID, CONSOLIDATION_TRIGGER_ID, DEEP_CONSOLIDATION_TRIGGER_ID, defaultGoalStatement, defaultGoalNote, bootstrapWhy, dailyConsolidationWhy, deepConsolidationWhy } from '../../daemon/init.ts';
import { Guard } from '../../daemon/guard.ts';
import { deriveAttention } from '../../daemon/attention.ts';
import { readHalt } from '../../daemon/halt.ts';
import { readPending } from '../../daemon/pending.ts';
import { computeMetrics } from '../../daemon/metrics.ts';
import { reviewMemory } from '../../daemon/memory-review.ts';
import { isLive, nextDue, parseDuration } from '../../daemon/triggers.ts';
import { Workspace } from '../../daemon/workspace.ts';
import { parseRecipe, describeRecipe, pushPreview, formatPluginAction, type Recipe } from '../../daemon/landing/index.ts';
import { byUrgency, seenSinceAsk } from '../../daemon/delivery.ts';
import { levelNeeded, levelRank } from '../../daemon/record.ts';
import { listReplays, renderReplay } from '../../daemon/replay/index.ts';
import { listSecrets } from '../../daemon/secrets.ts';
import * as launchd from '../../daemon/launchd.ts';
import { readPerception, describePerception } from '../../cli/status.ts';
import { readPlugins, describePlugin, describePlugins, anyFocused, pluginDisplayLabel } from '../../daemon/plugins/state.ts';
import { nextWake, cruiseOf } from '../../cli/overview.ts';
import { collectChecks } from '../../cli/doctor.ts';
import { renderWebCall } from '../../cli/web.ts';
import type { WebData, WebCallView, PluginsData } from '../api.ts';
import type { ActivityData, CeilingView, CheckView, DiffData, GoalsData, GuardData, InboxData, ItemView, LarkData, MemoryDetail, MemoryEntry, MemoryReviewView, MetricsView, Overview, PerceptionData, RunningApp, SecretRow, ServiceData, TrayItem, TrayState, TriggerView, WakeDetail } from '../api.ts';

const TYPE_ORDER = ['decide', 'question', 'finding', 'candidate', 'status'];
const plain = (s: string): string => s.replace(/daemon(?!\.log\b)/g, 'antevoro');
const DIFF_LIMIT = 400_000;

function localizeGoal(g: Goal, lang: Lang): Goal {
  if (g.id !== DEFAULT_GOAL_ID) return g;
  const statement = g.statement === '帮助我' || g.statement === 'Help me' ? defaultGoalStatement(lang) : g.statement;
  const note = g.note === defaultGoalNote('zh') || g.note === defaultGoalNote('en') ? defaultGoalNote(lang) : g.note;
  return statement === g.statement && note === g.note ? g : { ...g, statement, note };
}

function localizeTrigger(t: Trigger, lang: Lang): Trigger {
  if (t.id === BOOTSTRAP_TRIGGER_ID && (t.why === bootstrapWhy('zh') || t.why === bootstrapWhy('en'))) return { ...t, why: bootstrapWhy(lang) };
  if (t.id === CONSOLIDATION_TRIGGER_ID && (t.why === dailyConsolidationWhy('zh') || t.why === dailyConsolidationWhy('en'))) return { ...t, why: dailyConsolidationWhy(lang) };
  if (t.id === DEEP_CONSOLIDATION_TRIGGER_ID && (t.why === deepConsolidationWhy('zh') || t.why === deepConsolidationWhy('en'))) return { ...t, why: deepConsolidationWhy(lang) };
  return t;
}

function confirmParts(r: Recipe, lang: Lang): Array<{ label: string; text: string }> {
  const zh = lang === 'zh';
  const parts = [{ label: zh ? '它会原样执行' : 'Exact action', text: describeRecipe(r, lang) }];
  if (r.kind === 'git.push') parts.push({ label: zh ? '要推的提交' : 'Commits to push', text: pushPreview(r) });
  if (r.kind === 'shell') {
    parts.push({
      label: zh ? '命令' : 'Command',
      text: zh
        ? `目录：${r.cwd}\n$ ${r.cmd}\n${r.undoCmd ? `撤销：$ ${r.undoCmd}` : '没有撤销命令'}`
        : `Directory: ${r.cwd}\n$ ${r.cmd}\n${r.undoCmd ? `Undo: $ ${r.undoCmd}` : 'No undo command'}`,
    });
  }
  if (r.kind === 'http') parts.push({ label: zh ? '请求' : 'Request', text: `${r.method} ${r.url}\n${r.body ?? (zh ? '（无请求体）' : '(no body)')}` });
  if (r.kind === 'lark.send') parts.push({ label: zh ? '消息' : 'Message', text: zh ? `收件人：${r.toName}（${r.to}）\n${r.text}` : `Recipient: ${r.toName} (${r.to})\n${r.text}` });
  if (r.kind === 'plugin.action') parts.push({ label: zh ? '插件动作' : 'Plugin action', text: formatPluginAction(r, lang) });
  if (r.kind === 'agent') {
    parts.push({
      label: zh ? '桌面操作' : 'Desktop action',
      text: zh
        ? `应用：${r.appName}（${r.app}）\n任务：${r.task}\n做成的标志：界面上出现含「${r.expect}」的${r.expectRole ?? '元素'}\n上限：${r.maxSteps} 步、${r.timeoutSec} 秒`
        : `App: ${r.appName} (${r.app})\nTask: ${r.task}\nPostcondition: ${r.expectRole ?? 'element'} containing "${r.expect}"\nLimits: ${r.maxSteps} steps, ${r.timeoutSec}s`,
    });
  }
  return parts;
}

export class Queries {
  private workspace: { key: string; ws: Workspace } | null = null;
  private readonly home: string;
  private readonly getLang: () => Lang;
  constructor(home: string, getLang: () => Lang = () => readLanguage(home)) { this.home = home; this.getLang = getLang; }

  private lang(): Lang { return this.getLang(); }

  get dbPath(): string { return join(this.home, 'store.sqlite'); }
  get hasData(): boolean { return existsSync(this.dbPath); }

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

  overview(daemon: { up: boolean; pid: number | null; version: string | null }): Overview {
    const lang = this.lang();
    const cfg = this.config();
    const now = new Date();
    const perception = readPerception(this.home);
    const plugins = readPlugins(this.home);
    const empty: Overview = {
      home: this.home, hasData: false, appVersion: APP_VERSION, daemon, halt: null, ceiling: null,
      attention: { state: 'away', idleMinutes: null },
      chief: { thread: null, rotations: 0, awake: false, lastWake: null },
      pending: [], hands: { running: [], undisposed: 0 },
      inbox: { open: 0, held: 0, byType: {}, oldestPublishedAt: null },
      budget: { dayTokens: 0, dailyTokens: DEFAULT_GUARD.dailyTokens, monthTokens: 0, monthlyTokens: DEFAULT_GUARD.monthlyTokens, wakesThisHour: 0, maxWakesPerHour: DEFAULT_GUARD.maxChiefWakesPerHour },
      nextWake: null,
      week: { wakes: 0, wakesWithoutDecision: 0, wakesPerUsefulDecision: null, published: 0, reacted: 0, landed: 0, undone: 0, streakDays: 0, tokensChief: 0, tokensHands: 0 },
      goals: { top: 0, small: 0, trial: 0 },
      perception: plain(describePerception(perception, lang)), plugins: describePlugins(plugins, false, lang).map((l) => plain(l)), repos: [],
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
      const next = nextWake(store, now, halt ? null : cruiseOf(v, attention.state), lang);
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

  private itemView(i: InboxItem, goals: Map<string, string>, ceiling: CeilingView | null, lang: Lang): ItemView {
    const recipe = i.type === 'decide' ? parseRecipe(i.landing ?? null) : null;
    const open = i.status === 'published' || i.status === 'held';
    const gated = recipe && i.capability && i.rLevel && ceiling && levelRank(ceiling.level) < levelRank(levelNeeded(i.rLevel));
    return {
      id: i.id, type: i.type, status: i.status, title: i.title, whyNow: i.whyNow, detail: i.detail, badges: i.badges, rLevel: i.rLevel, capability: i.capability, options: i.options,
      goalId: i.goalId, goal: i.goalId ? goals.get(i.goalId) ?? null : null,
      publishedAt: i.publishedAt, nudgedAt: i.nudgedAt ?? null, unseen: i.status === 'published' && !seenSinceAsk(i), heldUntil: i.heldUntil ?? null, reaction: i.reaction, reactedAt: i.reactedAt, undoneAt: i.undoneAt ?? null,
      recipe: recipe ? { kind: recipe.kind, describe: describeRecipe(recipe, lang), canDiff: recipe.kind === 'git.merge' || recipe.kind === 'fs.apply', desktop: recipe.kind === 'agent' } : null,
      gatedBy: open && gated ? ceiling.level : null,
      adversary: i.adversary ?? null,
      confirm: open && recipe && i.rLevel === 'R3' ? confirmParts(recipe, lang) : null,
      canUndo: i.status === 'reacted' && ['Y', 'auto'].includes(i.reaction ?? '') && !!i.undo && !i.undoneAt,
    };
  }

  inbox(): InboxData {
    const lang = this.lang();
    const cfg = this.config();
    return this.read((store) => {
      const ceiling = new Guard(store, cfg.guard).ceiling(new Date());
      const goals = new Map(store.listGoals().map((g) => [g.id, localizeGoal(g, lang).statement]));
      const open = store.listItems({ status: ['published', 'held'] }).sort((a, b) => Number(a.status === 'held') - Number(b.status === 'held') || TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt));
      const recent = store.listItems({ status: ['reacted'] }).filter((i) => i.reactedAt && i.reaction !== 'seen').sort((a, b) => (b.reactedAt ?? '').localeCompare(a.reactedAt ?? '')).slice(0, 40);
      return { open: open.map((i) => this.itemView(i, goals, ceiling, lang)), recent: recent.map((i) => this.itemView(i, goals, ceiling, lang)) };
    }, { open: [], recent: [] });
  }

  diff(itemId: string): DiffData {
    const lang = this.lang();
    const zh = lang === 'zh';
    const item = this.read((store) => store.getItem(itemId), null);
    if (!item) throw new Error(zh ? '这条已经不存在' : 'This item no longer exists');
    const recipe = parseRecipe(item.landing ?? null);
    const git = (args: string[]) => spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }).stdout ?? '';
    let summary = '', text = '';
    if (recipe?.kind === 'git.merge') {
      summary = git(['-C', recipe.repo, 'diff', '--stat', `${recipe.into}...${recipe.branch}`]);
      text = git(['-C', recipe.repo, 'diff', `${recipe.into}...${recipe.branch}`]);
    } else if (recipe?.kind === 'fs.apply') {
      summary = git(['diff', '--no-index', '--stat', '--', recipe.to, recipe.from]);
      text = git(['diff', '--no-index', '--', recipe.to, recipe.from]);
    } else {
      throw new Error(recipe
        ? (zh ? `这条不是文件改动。点头后：${describeRecipe(recipe, 'zh')}` : `This item is not a file change. On approval: ${describeRecipe(recipe, 'en')}`)
        : (zh ? '这条没有可看的改动' : 'No diff available for this item'));
    }
    return { title: item.title, summary: summary.trimEnd(), text: text.slice(0, DIFF_LIMIT), truncated: text.length > DIFF_LIMIT };
  }

  goals(): GoalsData {
    const lang = this.lang();
    const cfg = this.config();
    return this.read((store) => ({ goals: store.listGoals().map((g) => localizeGoal(g, lang)), ceiling: new Guard(store, cfg.guard).ceiling(new Date()) }), { goals: [], ceiling: null });
  }

  private triggerView(t: Trigger, nowMs: number, lang: Lang): TriggerView {
    const zh = lang === 'zh';
    const localized = localizeTrigger(t, lang);
    const live = isLive(localized, nowMs);
    const w = localized.when;
    const kind = 'at' in w ? (zh ? '一次' : 'once') : 'every' in w ? (zh ? '周期' : 'periodic') : 'signal' in w ? (zh ? '信号' : 'signal') : 'state' in w ? (zh ? '状态' : 'state') : 'script' in w ? (zh ? '脚本' : 'script') : 'cron';
    let nextAt: number | null = null;
    if (live && 'at' in w) nextAt = new Date(w.at).getTime();
    else if (live && 'every' in w) { const every = parseDuration(w.every); if (every) nextAt = nextDue(every, w.anchor, localized.lastFiredAt, localized.createdAt); }
    const spent: TriggerView['spent'] = localized.state !== 'active' ? 'disabled' : live ? 'active' : localized.maxFires !== null && localized.fires >= localized.maxFires ? (zh ? '用完' : 'exhausted') : (zh ? '过期' : 'expired');
    return { trigger: localized, live, kind, spent, nextAt: nextAt !== null && nextAt > nowMs ? new Date(nextAt).toISOString() : null };
  }

  activity(): ActivityData {
    const lang = this.lang();
    return this.read((store) => {
      const nowMs = Date.now();
      return { wakes: store.listWakes(80), hands: store.listHands({ limit: 60 }), triggers: store.listTriggers().map((t) => this.triggerView(t, nowMs, lang)), toolCalls: store.listRecentToolCalls(80) };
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

  trayState(daemonUp: boolean): TrayState {
    const lang = this.lang();
    const cfg = this.config();
    const serviceInstalled = existsSync(launchd.plistPath());
    const empty: TrayState = {
      daemonUp,
      serviceInstalled,
      halted: false,
      trust: 'auto',
      ceiling: null,
      ambient: 0,
      unread: 0,
      items: [],
      more: 0,
      held: [],
    };
    return this.read((store) => {
      const now = new Date();
      const guard = new Guard(store, cfg.guard);
      const values = guard.values();
      const ceiling = guard.ceiling(now);
      const halted = !!readHalt(store);
      const open = store.listItems({ status: ['published'] }).sort(byUrgency);
      const heldAll = store.listItems({ status: ['held'] }).sort(byUrgency);
      const ambient = open.filter((i) => (i.delivered ?? 0) >= 1).length;
      const unread = open.filter((i) => (i.delivered ?? 0) >= 1 && !seenSinceAsk(i)).length;
      const toTrayItem = (i: InboxItem): TrayItem => {
        const recipe = i.type === 'decide' ? parseRecipe(i.landing ?? null) : null;
        const gated = !!(recipe && i.capability && i.rLevel && ceiling && levelRank(ceiling.level) < levelRank(levelNeeded(i.rLevel)));
        return {
          id: i.id,
          type: i.type,
          title: i.title,
          whyNow: i.whyNow,
          badges: i.badges,
          delivered: i.delivered ?? 0,
          rLevel: i.rLevel,
          recipeDescribe: recipe ? describeRecipe(recipe, lang) : null,
          canDiff: !!(recipe && (recipe.kind === 'git.merge' || recipe.kind === 'fs.apply')),
          gatedBy: gated ? ceiling!.level : null,
          options: i.options,
          heldUntil: i.heldUntil ?? null,
        };
      };
      const shown = open.slice(0, 12);
      return {
        daemonUp,
        serviceInstalled,
        halted,
        trust: values.trustMode,
        ceiling,
        ambient,
        unread,
        items: shown.map(toTrayItem),
        more: Math.max(0, open.length - shown.length),
        held: heldAll.slice(0, 8).map(toTrayItem),
      };
    }, empty);
  }

  async doctor(): Promise<CheckView[]> {
    const lang = this.lang();
    if (!this.hasData) {
      return [lang === 'zh'
        ? { ok: false, name: '数据', note: '还没有数据：antevoro 还没启动过', fix: '在"运行"里安装常驻服务' }
        : { ok: false, name: 'Data', note: 'No data yet: Antevoro has not started yet', fix: 'Install and start the background service above' }];
    }
    const store = new Store(this.dbPath, { readonly: true });
    try { return (await collectChecks(store, this.config(), lang)).map((c) => ({ ok: c.ok, name: c.name, note: c.note, fix: c.fix ?? null })); } finally { store.close(); }
  }

  perception(): PerceptionData {
    const lang = this.lang();
    const p = readPerception(this.home);
    const browsers = p?.browsers ?? {};
    return { describe: plain(describePerception(p, lang)), alive: !!p?.alive, browsers, accessibility: p?.accessibility ?? null, needsBrowserGrant: !!p?.alive && Object.values(browsers).some((s) => s === 'denied' || s === 'would-prompt') };
  }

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
    const lang = this.lang();
    const names = lang === 'zh' ? { chief: '思考', hand: '干活' } : { chief: 'Chief', hand: 'Worker' };
    return this.read((store) => { try { const r = store.getWebCall(id); return r ? { text: renderWebCall(r, names, lang) } : null; } catch { return null; } }, null);
  }

  runningApps(): { apps: RunningApp[]; error: string | null } {
    const zh = this.lang() === 'zh';
    const bin = join(this.home, 'bin', 'antevoro-perception');
    if (!existsSync(bin)) return { apps: [], error: zh ? '感知助手还没编译：先启动一次 antevoro，之后再试' : 'Perception helper is not built yet: start Antevoro once, then try again' };
    const r = spawnSync(bin, ['--running-apps'], { encoding: 'utf8', timeout: 10_000 });
    if (r.error) {
      const old = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
      return { apps: [], error: old ? (zh ? '感知助手是旧版本：重启 antevoro 后它会重新编译，再试' : 'Perception helper is outdated: restart Antevoro to rebuild it, then try again') : (zh ? `跑不起来：${r.error.message}` : `Failed to run: ${r.error.message}`) };
    }
    if (r.status !== 0) return { apps: [], error: zh ? `助手退出了：${String(r.stderr || '').slice(0, 200) || `状态码 ${r.status}`}` : `Helper exited: ${String(r.stderr || '').slice(0, 200) || `code ${r.status}`}` };
    try { return { apps: JSON.parse(r.stdout || '[]') as RunningApp[], error: null }; } catch { return { apps: [], error: zh ? '助手给的列表不是 JSON' : 'Helper returned invalid JSON' }; }
  }

  plugins(): PluginsData {
    const lang = this.lang();
    const list = readPlugins(this.home);
    return {
      lines: describePlugins(list, true, lang),
      plugins: (list ?? []).map((p) => ({ name: p.name, label: pluginDisplayLabel(p, lang), health: p.health, line: p.line, enabled: p.enabled, queries: p.queries.map((q) => q.op), actions: p.actions.map((a) => a.op) })),
    };
  }

  lark(): LarkData {
    const lang = this.lang();
    const p = readPlugins(this.home)?.find((x) => x.name === 'lark');
    const lines = p
      ? describePlugin(p, true, lang).map((l) => plain(l))
      : [lang === 'zh' ? '飞书插件没在跑（antevoro 没起来过，或在设置里关了）' : 'Lark plugin is not running (service has not started or plugin is disabled)'];
    return { lines, missingScopes: p?.health === 'needs_auth' ? [p.detail] : [] };
  }
}
