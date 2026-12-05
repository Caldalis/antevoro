import type { ToolDef } from './types.ts';
import { obj, str, num } from './types.ts';

// 主动看（D77）：读用户此刻某个窗口里看得见的文字。由 daemon 经感知助手执行，每一类用户单独打开

export const look: ToolDef = {
  spec: {
    type: 'function', name: 'look',
    description: '摘要不够时，读用户屏幕上某个窗口里的文字：浏览器当前页的正文、终端最近的输出、编辑器里打开的文件、聊天窗口、别的应用。醒来的现场里已经自动带了当前页面正文时，不用再 look 一次；只想看"他整体在做什么"用 observe，不必逐个窗口读。读的是辅助功能树里看得见的文字，不截图、不操作、不切窗口，用户感觉不到。不给 app 就读最前面的那个。只有用户在设置里打开了的那几类能看，没打开的会被拒并告诉你哪几类开着。终端默认给最后一段（最近的输出），其余从头给；长的用 offset 翻。这是现成的一条路，不是唯一的路。',
    inputSchema: obj({
      app: str('应用名或 bundle id，如 Terminal、com.google.Chrome；不给就是最前面的应用'),
      max_chars: num('最多返回多少字，默认 8000，500 到 40000 之间'),
      offset: num('从第几个字开始；不给时终端从尾巴往前、其余从头'),
    }),
  },
  handle(a, ctx) {
    if (!ctx.look) return { ok: false, rejected: '主动看没有接上' };
    return ctx.look.look({ app: a.app ?? null, max_chars: a.max_chars ?? null, offset: a.offset ?? null });
  },
};
