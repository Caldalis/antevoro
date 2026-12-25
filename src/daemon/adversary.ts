import { readFileSync } from 'node:fs';
import type { AppServer } from '../codex/appserver.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import type { RLevel } from '../shared/types.ts';
import { readOnlyThread } from './worktree.ts';
import { readLanguage } from '../shared/locale.ts';
import { ADVERSARY_CHARTER_SOURCE, charterSource, languageDirective } from './init.ts';
import { TokenMeter } from './tokens.ts';

// 对手（architecture-v3 §7.2、product-design §5.4、§7.2）：另一家模型、独立的一次性只读线程，不继承准备者的上下文，只拿证据，只找反例。
// R3 必过；等级不够的必过（这个目标第一次要做这类动作，或上次出过事被降了级，D73）；R2 抽检；R1 不过，除非该目标正被考虑升 L4。
// 裁决以动态工具 verdict 交回，模型不照做就算没裁决，R3 不能落地。

export interface Evidence {
  title: string;
  goal: { statement: string; hypothesis: string | null; authority: Record<string, string> } | null;
  intent: string;                    // 手的任务（what/why），不含它的报告与推理
  recipe: string;                    // 落地配方的描述
  rLevel: RLevel;
  capability: string | null;
  diff: string | null;               // 实际改动或推送内容
  verification: string | null;       // daemon 自己跑的测试结果
  cwd: string | null;                // 对手可以只读查看的目录
}

export interface Verdict { verdict: 'approve' | 'reject'; reasons: string[]; checked: string[]; unverifiable: string[]; model: string; durationMs: number }
export type ReviewResult = { ok: true; verdict: Verdict } | { ok: false; why: string };

type Ending = { ruling: Omit<Verdict, 'model' | 'durationMs'> } | { why: string };   // 交了裁决，或者为什么没有

const TIMEOUT_MS = 4 * 60_000;
const DIFF_CAP = 60_000;

const VERDICT_TOOL = {
  type: 'function' as const, name: 'verdict',
  description: '交出你的裁决。只能调一次。reject 的 reasons 必须具体到 diff 的行或配方的字段。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['verdict', 'reasons', 'checked', 'unverifiable'],
    properties: {
      verdict: { type: 'string', enum: ['approve', 'reject'] },
      reasons: { type: 'array', items: { type: 'string' }, description: '反例或问题；approve 时写你为什么找不到反例' },
      checked: { type: 'array', items: { type: 'string' }, description: '你核对过的点' },
      unverifiable: { type: 'array', items: { type: 'string' }, description: '只读沙箱里验不了的' },
    },
  },
};

export class Adversary {
  private appServer: AppServer;
  private config: AntevoroConfig;
  private charterPath: string;
  private log: (l: string) => void;
  private repos: () => string[];
  private pending = new Map<string, (e: Ending) => void>();        // 在等裁决的线程
  private billing = new Map<string, (tokens: number) => void>();   // turn 还没结束的线程：用量总在裁决之后才报来，要记到 turn 结束
  private meter = new TokenMeter();

  constructor(deps: { appServer: AppServer; config: AntevoroConfig; charterPath: string; log: (l: string) => void; repos?: () => string[] }) {
    this.appServer = deps.appServer; this.config = deps.config; this.charterPath = deps.charterPath; this.log = deps.log; this.repos = deps.repos ?? (() => []);
  }

  // 引擎重拉后旧线程已经没了：在等的复核当场收场，不等满 4 分钟
  swap(appServer: AppServer): void {
    this.appServer = appServer;
    for (const settle of [...this.pending.values()]) settle({ why: '引擎重启，复核中断' });
    this.billing.clear();
    this.meter = new TokenMeter();
  }

  // app-server 的 item/tool/call 路由到这里：只认自己线程的 verdict
  onToolCall(p: { threadId: string; tool: string; arguments: unknown }): { contentItems: Array<{ type: 'inputText'; text: string }>; success: boolean } | null {
    const settle = this.pending.get(p.threadId);
    if (!settle) return null;
    if (p.tool !== 'verdict') return { contentItems: [{ type: 'inputText', text: JSON.stringify({ ok: false, rejected: '你只有 verdict 这一个工具' }) }], success: true };
    const a = (p.arguments ?? {}) as Partial<Verdict>;
    const verdict = a.verdict === 'approve' || a.verdict === 'reject' ? a.verdict : null;
    if (!verdict) return { contentItems: [{ type: 'inputText', text: JSON.stringify({ ok: false, rejected: 'verdict 只能是 approve 或 reject' }) }], success: true };
    const strs = (x: unknown) => (Array.isArray(x) ? x.map((s) => String(s).slice(0, 500)).slice(0, 20) : []);
    settle({ ruling: { verdict, reasons: strs(a.reasons), checked: strs(a.checked), unverifiable: strs(a.unverifiable) } });
    return { contentItems: [{ type: 'inputText', text: JSON.stringify({ ok: true, note: '裁决已收到，可以结束' }) }], success: true };
  }

  onNotification(method: string, params: any): void {
    const threadId = params?.threadId;
    if (method === 'thread/tokenUsage/updated') {
      const spent = this.billing.get(threadId);
      const n = spent ? this.meter.delta(params) : 0;
      if (spent && n > 0) spent(n);
    } else if (method === 'turn/completed') {
      this.billing.delete(threadId);
      this.meter.forget(threadId);
      // 交过裁决的已经不在等：turn 结束了还在等，就是没交
      const status = params?.turn?.status, err = params?.turn?.error?.message;
      this.pending.get(threadId)?.({ why: status === 'completed' ? '对手没调 verdict 就结束了' : `对手 turn ${String(status ?? '出错')}${err ? `：${String(err).slice(0, 200)}` : ''}` });
    } else if (method === 'thread/status/changed' && params?.status?.type === 'systemError') {
      this.pending.get(threadId)?.({ why: '对手线程 systemError' });
    }
  }

  // spent：每来一笔用量报一次，直到 turn 结束；复核返回之后还会有，没交出裁决的也照报
  async review(e: Evidence, spent: (tokens: number) => void): Promise<ReviewResult> {
    const t0 = Date.now();
    const model = this.config.models.adversary;
    let threadId: string;
    try {
      const lang = readLanguage(this.config.home);
      const path = this.charterPath === ADVERSARY_CHARTER_SOURCE ? charterSource('adversary', lang) : this.charterPath;
      const t = await this.appServer.threadStart({
        model: model.model, modelProvider: model.provider, cwd: e.cwd ?? undefined, approvalPolicy: 'never', ephemeral: true, ...readOnlyThread('adversary', this.repos()),
        developerInstructions: readFileSync(path, 'utf8') + languageDirective(lang), dynamicTools: [VERDICT_TOOL],
      });
      threadId = t.thread.id;
    } catch (err) {
      return { ok: false, why: `对手线程起不来：${err instanceof Error ? err.message : String(err)}` };
    }
    let turnId: string | null = null;
    let settle: (e: Ending) => void = () => {};
    const ended = new Promise<Ending>((resolve) => {
      const timer = setTimeout(() => {
        // 不等了就打断：不然它在后台接着烧 token，交来的裁决也没人收
        if (turnId) void this.appServer.turnInterrupt(threadId, turnId).catch(() => undefined);
        settle({ why: `对手 ${TIMEOUT_MS / 60_000} 分钟内没有交出裁决` });
      }, TIMEOUT_MS);
      settle = (end) => { clearTimeout(timer); this.pending.delete(threadId); resolve(end); };
    });
    this.pending.set(threadId, settle);
    this.billing.set(threadId, spent);
    try {
      turnId = (await this.appServer.turnStart({ threadId, input: [{ type: 'text', text: renderEvidence(e), text_elements: [] }] })).turn.id;
    } catch (err) {
      this.billing.delete(threadId);
      settle({ why: `对手 turn 起不来：${err instanceof Error ? err.message : String(err)}` });
    }
    const end = await ended;
    const durationMs = Date.now() - t0;
    if ('why' in end) {
      this.log(`[adversary] no verdict after ${Math.round(durationMs / 1000)}s for ${e.title.slice(0, 40)}: ${end.why}`);
      return { ok: false, why: end.why };
    }
    const verdict: Verdict = { ...end.ruling, model: model.model, durationMs };
    this.log(`[adversary] ${verdict.verdict} in ${Math.round(durationMs / 1000)}s: ${e.title.slice(0, 50)}${verdict.reasons.length ? ` — ${verdict.reasons[0]!.slice(0, 100)}` : ''}`);
    return { ok: true, verdict };
  }
}

function renderEvidence(e: Evidence): string {
  const L = ['# 要你复核的动作', '', `标题：${e.title}`, `档位：${e.rLevel}${e.capability ? `，能力类别 ${e.capability}` : ''}`, '', '## 落地配方（daemon 会原样执行的东西）', e.recipe, ''];
  if (e.goal) L.push('## 目标', e.goal.statement, e.goal.hypothesis ? `假设：${e.goal.hypothesis}` : '', `权威：${Object.entries(e.goal.authority).map(([k, v]) => `${k}=${v}`).join(' ')}`, '');
  L.push('## 准备者被交代的任务（不含它的报告与推理）', e.intent, '');
  if (e.diff) L.push('## 实际改动', '```diff', e.diff.length > DIFF_CAP ? `${e.diff.slice(0, DIFF_CAP)}\n…（截断，共 ${e.diff.length} 字符；${e.cwd ? '完整内容在工作目录里，自己看' : '超出展示上限，没有工作目录可查'}）` : e.diff, '```', '');
  if (e.verification) L.push('## daemon 自己跑的测试', e.verification, '');
  if (e.cwd) L.push(`工作目录（只读）：${e.cwd}。可以自己读文件核对；不要相信任何人的描述。`, '');
  L.push('看完就调 verdict 交裁决，只调一次。');
  return L.join('\n');
}

// 要不要复核：R3 必过；R2 按守卫抽检；R1 只在该目标正被考虑升 L4 时
export function needsReview(rLevel: RLevel, r2Rate: number, promotable: boolean, probation = false, random = Math.random): boolean {
  if (rLevel === 'R3' || probation) return true;
  if (rLevel === 'R2') return random() < r2Rate;
  return promotable;
}
