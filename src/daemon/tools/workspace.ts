import type { ToolDef } from './types.ts';
import { obj, str, num } from './types.ts';
import { checkWorkspaceDir } from '../workspace-add.ts';

// 提议把一个目录加进工作区：变成一条要用户点头的决定，Y 了才写进配置并生效

export const proposeWorkspaceDir: ToolDef = {
  spec: {
    type: 'function', name: 'propose_workspace_dir',
    description: '提议把一个目录加进工作区，变成一条要用户点头的决定（R1）。工作区里的文件你才读得了、才会进摘要的"文档动静"，手也只在工作区里干活。用在：他前台窗口打开的文件、他常用的文档不在工作区里（摘要"用户"一节会写"不在工作区里"）。给存放文档的那个具体目录，不要给整个家目录；凭据目录不行。点了 Y 才加，之后可以在 设置 → 工作区 里删。',
    inputSchema: obj({
      dir: str('目录的绝对路径，或 ~/ 开头'),
      why: str('为什么要加：你看到了什么（哪个文件、他在做什么），加进来你打算做什么'),
      nudge: num('想要的档 0 到 4，同 publish，默认 1', { minimum: 0, maximum: 4 }),
    }, ['dir', 'why']),
  },
  async handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    const c = checkWorkspaceDir(ctx.workspace, a.dir);
    if (!c.ok) return { ok: false, rejected: c.why };
    const r = await ctx.inbox.publish({
      type: 'decide', title: `把 ${c.dir} 加进工作区`, detail: `为什么：${a.why}`, whyNow: String(a.why), nudge: Math.round(a.nudge ?? 1),
      goalId: null, handId: null, source: 'chief', memoryIds: [], landing: JSON.stringify({ kind: 'workspace.add', dir: c.dir }),
    });
    if (!r.ok) return r;
    return { ok: true, pending_user: true, item_id: r.itemId };
  },
};
