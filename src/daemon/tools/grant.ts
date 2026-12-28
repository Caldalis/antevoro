import type { ToolDef } from './types.ts';
import { obj, str, arr, enumOf } from './types.ts';
import { secretPaths } from '../worktree.ts';
import { parseGrants, describeGrants, type ParsedGrants } from '../grants.ts';
import type { Hand } from '../../shared/types.ts';

// 手被权限挡住后，心智替用户的这件事申请放行：变成一条要用户点头的条目，点头后 daemon 另派一只带放行项的手接着做

// 能不能替这只手申请这几项放行（回放按那一刻的手走同一套）
export function checkGrantRequest(h: Hand, grants: unknown, repos: string[]): ParsedGrants {
  if (h.origin !== 'user') return { ok: false, why: '这只手不是用户主动的任务派的：项目自己醒来做的事保持默认权限，没有放行入口' };
  if (h.isolation === 'sidecar') return { ok: false, why: '旁路手只出发现，不放行' };
  if (h.state === 'working' || h.state === 'queued') return { ok: false, why: `手 ${h.id} 还在跑，等它停了再申请` };
  return parseGrants(grants, secretPaths(repos));
}

export const requestHandGrant: ToolDef = {
  spec: {
    type: 'function', name: 'request_hand_grant',
    description: '手被权限挡住（它的报告里有「权限没开」一节）、而用户要的这件事确实需要那项权限时，替用户申请放行：变成一条要他点头的条目，写清放行哪几项；他点 Y 后 daemon 另派一只带放行项的手接着做（照原任务，上一只手的副本清掉，它的报告会带给新手），放行只对这一只手、这一次生效。grants 每项：write 加一个可写目录（绝对路径）；unlock 放开被禁读的一个路径：能给具体文件就给文件（如 ~/.lark-cli/config.json，更精确，优先这样），给目录就放开整个目录（如 ~/.lark-cli，权限更宽）；network 开网。碰到凭据目录的按 R3：先过对手复核，用户单独 confirm。只能给用户主动派的手申请，项目自己醒来做的事保持默认权限。权限模式是落地不问时不用申请，直接 dispatch_hand 用 access=open。手只是真做不到（不是权限问题）就别申请。',
    inputSchema: obj({
      hand_id: str('被挡住的那只手，已经停了'),
      grants: arr(obj({ mode: enumOf(['write', 'unlock', 'network'], ''), path: str('write、unlock 的绝对路径；network 不用填') }, ['mode']), '要放行的几项，最多 8 项，只放任务真正需要的'),
      why: str('为什么：被什么挡住、放行之后能做成什么，用户会看到'),
    }, ['hand_id', 'grants', 'why']),
  },
  async handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    const h = ctx.store.getHand(String(a.hand_id));
    if (!h) return { ok: false, rejected: `手 ${a.hand_id} 不存在` };
    const p = checkGrantRequest(h, a.grants, ctx.workspace.repos().map((r) => r.path));
    if (!p.ok) return { ok: false, rejected: p.why };
    const what = describeGrants(p.grants);
    return ctx.inbox.publish({
      type: 'decide', title: `放行手 ${h.id} 继续做：${what}`.slice(0, 120),
      detail: [`手被权限挡住，用户要的事需要：${what}`, `为什么：${a.why}`, `手的任务：${h.what}`, `手的报告：\n${(h.report ?? '').slice(0, 1500)}`, p.credential ? '碰到凭据目录：R3，先过对手，要你单独 confirm。' : '只对续做的那一只手生效，用完就没了。'].join('\n\n'),
      whyNow: String(a.why), nudge: 2, goalId: h.goalId, handId: null, source: `hand:${h.id}`, memoryIds: [],
      landing: JSON.stringify({ kind: 'hand.grant', handId: h.id, grants: p.grants, credential: p.credential }),
    });
  },
};
