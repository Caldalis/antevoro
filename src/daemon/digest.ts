import type { Store } from '../store/repo.ts';
import type { Attention, Goal, Hand, InboxItem } from '../shared/types.ts';
import type { GuardContext } from './guard.ts';
import type { GuardValues } from '../shared/types.ts';
import { describeToolCalls } from './tools/index.ts';
import type { RepoSnapshot } from './sources/workspace.ts';
import type { Workspace } from './workspace.ts';
import { describeGoalForDigest, type GoalReview } from './goals-review.ts';
import { ceilingAt, describeCeiling } from './record.ts';
import { describeVerification } from './verify.ts';

// 态势摘要（architecture-v3 §5.2）：一到两千 token 的 markdown，不带原始日志，不放"你应该做什么"。

export interface WakeFlags { bootstrap?: boolean; consolidation?: boolean; rebuilt?: boolean; heartbeat?: boolean; urgent?: boolean }

export interface DigestInput {
  wakeId: string;
  now: Date;
  reasons: string[];                 // 内建唤醒与触发器的 why
  flags: WakeFlags;
  attention: { state: Attention; idleMinutes: number | null };
  guardCtx: GuardContext;
  guard: GuardValues;
  terminalAttached: boolean;
  workspace: Workspace;
  repos?: RepoSnapshot[];
  goalReview?: GoalReview;
}

export function renderDigest(store: Store, d: DigestInput): string {
  const L: string[] = [];
  const last = store.listWakes(2).find((w) => w.id !== d.wakeId) ?? null;
  const since = last ? d.now.getTime() - new Date(last.ts).getTime() : null;
  L.push(`# 唤醒 ${d.wakeId}，${local(d.now)}${since !== null ? `，距上次 ${humanMs(since)}` : '，这是第一次唤醒'}`);
  L.push(`标志：${['bootstrap', 'consolidation', 'rebuilt', 'heartbeat', 'urgent'].map((k) => `${k}=${!!(d.flags as Record<string, boolean | undefined>)[k]}`).join(' ')} terminalAttached=${d.terminalAttached}`);
  L.push(`工作区：${d.workspace.describe()}；仓库：${d.workspace.repos().map((r) => r.name).join('、') || '（没有 git 仓库）'}`);
  L.push('');
  L.push('## 为什么醒');
  for (const r of d.reasons) L.push(`- ${r}`);
  if (d.flags.bootstrap) L.push('- 这是安装后第一次正式唤醒：你对这个用户一无所知，先了解再说话（章程"冷启动"一节）');
  if (d.flags.consolidation) L.push('- 这是每日整理：回想今天的经历，压成事实与经验，标出矛盾，归档没用的，审视目标，最后给明天的自己写交接（章程"整理"一节）');
  if (d.flags.rebuilt) L.push('- 你是重建的线程，没有之前的对话记忆：先 recall，世界模型在 world.md、known.md 里');
  L.push('');

  L.push('## 上次唤醒');
  if (!last) L.push('（没有）');
  else {
    const calls = store.listToolCalls(last.id);
    L.push(`${local(new Date(last.ts))}，${last.endedWith === 'sleep' ? '以 sleep 收尾' : last.endedWith === 'no_sleep' ? '没有调 sleep 就结束了' : last.endedWith === 'error' ? '出错结束' : '还在进行或未记录'}。你调了：${describeToolCalls(calls)}`);
    if (last.selfNote) L.push(`你留给自己的话：${last.selfNote.slice(0, 600)}`);
  }
  L.push('');

  const plain = d.workspace.plainDirs();
  if (d.repos?.length || plain.length) {
    L.push(`## 工作区（${d.repos?.length ?? 0} 个仓库${plain.length ? `，${plain.length} 个普通目录` : ''}）`);
    for (const w of d.repos ?? []) {
      L.push(`- ${w.name}（${w.repo}）：分支 ${w.branch}，HEAD ${w.head} "${w.headSubject.slice(0, 60)}"，未提交的文件 ${w.dirtyFiles} 个。${w.commitsSince.length ? `自上次唤醒的提交（含你落地的）：${w.commitsSince.map((c) => `${c.hash} ${c.subject.slice(0, 50)}（${c.when}）`).join('；')}` : '自上次唤醒没有新提交'}`);
    }
    if (plain.length) L.push(`- 不是仓库的目录（派 copy 的手去改，成果经 fs.apply 搬回）：${plain.slice(0, 8).map((p) => p.replace(/^.*\//, '')).join('、')}${plain.length > 8 ? ' …' : ''}`);
    L.push('');
  }

  const goals = store.listGoals().filter((g) => g.state !== 'archived' && g.state !== 'done');
  L.push(`## 目标（${goals.length}）`);
  const ceiling = ceilingAt(d.guard, d.now);
  if (ceiling) L.push(`守卫的${describeCeiling(ceiling)}：下面每个目标的等级都按它截，这是用户设的阶段门，不是战绩，申请升级也越不过它。${ceiling.level === 'L1' ? '现在能做的：只读的手、发现、候选目标、记忆、约醒；派 worktree 或 copy 的手、端 decide 都会被拒。' : ceiling.level === 'L0' ? '现在只能看。' : ''}`);
  if (!goals.length) L.push('（没有目标）');
  for (const g of goals) L.push(`- ${goalLine(g, store)}`);
  if (d.goalReview?.lines.length) {
    L.push('目标的账，身体算出来给你核对：');
    for (const l of d.goalReview.lines) L.push(`- ${l}`);
  }
  L.push('');

  const hands = store.listHands({ limit: 12 }).filter((h) => h.state === 'working' || h.state === 'queued' || !h.disposed);
  L.push(`## 手（${hands.length}）`);
  if (!hands.length) L.push('（没有在跑或待处置的手）');
  for (const h of hands) L.push(`- ${handLine(h)}`);
  L.push('');

  L.push('## 用户');
  const lastRead = store.listAttention(50).find((a) => a.inboxReadAt)?.inboxReadAt ?? null;
  L.push(`注意 ${d.attention.state}${d.attention.idleMinutes !== null ? `，空闲 ${d.attention.idleMinutes} 分钟` : '（没有空闲感知）'}，上次看收件箱 ${lastRead ? humanMs(d.now.getTime() - new Date(lastRead).getTime()) + '前' : '未知'}。`);
  const sinceTs = last?.ts ?? new Date(0).toISOString();
  const reacted = store.listItems({ status: ['reacted'] }).filter((i) => (i.reactedAt ?? '') > sinceTs).slice(0, 12);
  if (reacted.length) {
    L.push('自上次唤醒的反应：');
    for (const i of reacted) L.push(`- ${reactionLine(i)}`);
  } else L.push('自上次唤醒没有反应。');
  const notes = store.listEpisodes({ since: sinceTs, kinds: ['reaction'], limit: 10 }).filter((e) => e.meta?.note);
  for (const n of notes) L.push(`- 时机反馈："${String(n.meta.note).slice(0, 200)}"`);
  const edits = store.listEpisodes({ since: sinceTs, kinds: ['edit'], limit: 5 });
  for (const e of edits) L.push(`- 用户直接改了 ${e.refId}（经历 ${e.id}，用 recall 看差异）`);
  const told = store.listEpisodes({ since: sinceTs, kinds: ['signal'], limit: 20 }).filter((e) => e.meta?.type === 'user.told');
  for (const e of told) L.push(`- 用户说："${e.text.replace(/^用户说：/, '').slice(0, 300)}"`);
  L.push('');

  // 没有叫醒你、但自上次以来发生过的信号：CI、文件改动、外部看护进程投递的东西
  const SHOWN = new Set(['user.told', 'user.reacted', 'inbox.read', 'system.started', 'git.committed', 'tick']);
  const others = store.drainSignals(sinceTs).filter((s) => s.salience >= 1 && !SHOWN.has(s.type) && !s.type.startsWith('hand.'));
  if (others.length) {
    L.push(`## 其他信号（自上次唤醒，${others.length} 条）`);
    const byType = new Map<string, typeof others>();
    for (const s of others) { if (!byType.has(s.type)) byType.set(s.type, []); byType.get(s.type)!.push(s); }
    for (const [type, list] of byType) {
      const last = list[list.length - 1]!;
      L.push(`- ${last.source}/${type} ×${list.length}（显著度 ${last.salience}）：${last.summary.slice(0, 200)}`);
    }
    L.push('');
  }

  const open = store.listItems({ status: ['pending', 'published', 'held'] });
  const pending = open.filter((i) => i.status === 'pending').length;
  const published = open.filter((i) => i.status === 'published').length;
  const held = open.filter((i) => i.status === 'held').length;
  L.push('## 收件箱');
  L.push(`pending ${pending}，published 未读 ${published}，held ${held}。今天候选目标还能发 ${Math.max(0, d.guard.maxCandidatesPerDay - d.guardCtx.candidatesToday)} 条，第 3 档还能用 ${Math.max(0, d.guard.maxNudgesPerDay[3] - d.guardCtx.nudgesToday[3])} 次，第 4 档 ${Math.max(0, d.guard.maxNudgesPerDay[4] - d.guardCtx.nudgesToday[4])} 次（只给窗口会在用户下次看收件箱之前关上的事）；当前注意状态下最高允许第 ${d.guard.maxNudgeTierByAttention[d.attention.state]} 档。`);
  const unread = open.filter((i) => i.status !== 'held').slice(0, 8);
  for (const i of unread) L.push(`- [${i.type}${i.rLevel ? ` ${i.rLevel}` : ''}${i.adversary ? `，对手${i.adversary.verdict === 'approve' ? '✓' : '✗'}` : ''}${i.badges.includes('落地失败') ? '，用户 Y 过但落地失败' : ''}] ${i.title.slice(0, 70)}（${i.id}${i.handId ? `，手 ${i.handId}` : ''}${i.rLevel === 'R3' ? '，等用户 confirm' : ''}）`);
  L.push('');

  L.push('## 预算与守卫');
  L.push(`今日 token ${fmt(d.guardCtx.dayTokensUsed)} / ${fmt(d.guard.dailyTokens)}；本月 ${fmt(d.guardCtx.monthTokensUsed)} / ${fmt(d.guard.monthlyTokens)}；本小时唤醒 ${d.guardCtx.wakesThisHour} / ${d.guard.maxChiefWakesPerHour}；这次唤醒最多 ${d.guard.maxToolCallsPerWake} 次工具调用。`);
  const triggers = store.listTriggers({ state: 'active' });
  const mine = triggers.filter((t) => t.by === 'chief');
  L.push(`你约过的醒：${mine.length ? mine.map((t) => `${t.id} ${JSON.stringify(t.when)} "${t.why.slice(0, 40)}"`).join('；') : '（无）'}。系统触发器：${triggers.filter((t) => t.by === 'system').map((t) => `${t.id} ${JSON.stringify(t.when)}`).join('；') || '（无）'}。`);
  L.push('');
  L.push('细节用 recall、hand_status 取。读 world.md、known.md 看全貌。做完调 sleep，带上为什么。');
  return L.join('\n');
}

function goalLine(g: Goal, store: Store): string {
  const lastHand = store.listHands({ goalId: g.id, limit: 1 })[0];
  const line = describeGoalForDigest(g);
  return lastHand?.startedAt ? `${line} —— 最近派手 ${humanMs(Date.now() - new Date(lastHand.startedAt).getTime())}前` : line;
}

function handLine(h: Hand): string {
  const c = h.changes;
  const changed = c ? `${c.modified.length + c.created.length + c.deleted.length} 个文件，${c.commits.length} 个提交` : '';
  const risk = h.risk ? `，风险 ${String(h.risk.level)}` : '';
  const verified = h.worktree && c && (c.commits.length || c.modified.length + c.created.length + c.deleted.length) ? `，${describeVerification(h.verification)}` : '';
  return `${h.id} [${h.state}${h.state !== 'working' && !h.disposed ? '，未处置' : ''}]${h.goalId ? ` ${h.goalId}` : ''}${h.repo ? ` ${h.repo.split('/').pop()}` : h.dir ? ` 目录 ${h.dir.split('/').pop()}` : ''}：${h.what.slice(0, 70)}${changed ? ` —— ${changed}${risk}${verified}` : ''}${h.report ? `。报告 ${[...h.report].length} 字，用 hand_status 看` : ''}`;
}

function reactionLine(i: InboxItem): string {
  return `${i.reaction} 「${i.title.slice(0, 60)}」（${i.type}，${i.id}）`;
}

const local = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
const p2 = (n: number) => String(n).padStart(2, '0');
const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
export function humanMs(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} 小时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天`;
}
