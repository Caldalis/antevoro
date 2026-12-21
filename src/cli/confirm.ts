import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { InboxItem } from '../shared/types.ts';
import type { Lang } from '../shared/lang.ts';
import { parseRecipe, describeRecipe, pushPreview, formatPluginAction } from '../daemon/landing/index.ts';

// R3 的单独确认（architecture-v3 §8.3 confirm）：打印配方、改动或正文、对手意见与理由，再读一次 Y 才执行。不接受批量。

export function renderConfirm(item: InboxItem, lang: Lang = 'en'): string {
  const zh = lang === 'zh';
  const L: string[] = [];
  L.push(`${item.title}`, `[${item.badges.join('] [')}]`, '');
  const r = parseRecipe(item.landing);
  L.push(zh ? '## 落地配方（daemon 会原样执行）' : '## Landing recipe (executed verbatim by daemon)');
  L.push(r ? describeRecipe(r, lang) : (zh ? '（读不出配方）' : '(unreadable recipe)'), '');
  if (r?.kind === 'git.push') L.push(zh ? '## 要推的提交' : '## Commits to push', pushPreview(r), '');
  if (r?.kind === 'shell') L.push(zh ? '## 命令' : '## Command', `cwd: ${r.cwd}`, `$ ${r.cmd}`, r.undoCmd ? `${zh ? '撤销' : 'Undo'}: $ ${r.undoCmd}` : (zh ? '没有撤销命令' : 'No undo command'), '');
  if (r?.kind === 'http') L.push(zh ? '## 请求' : '## Request', `${r.method} ${r.url}`, r.body ?? (zh ? '（无请求体）' : '(no body)'), '');
  if (r?.kind === 'lark.send') L.push(zh ? '## 消息' : '## Message', `${zh ? '收件人：' : 'To: '}${r.toName} (${r.to})`, r.text, '');
  if (r?.kind === 'plugin.action') L.push(zh ? '## 插件动作' : '## Plugin action', formatPluginAction(r, lang), '');
  if (r?.kind === 'agent') {
    L.push(
      zh ? '## 桌面操作' : '## Desktop operation',
      `${zh ? '应用：' : 'App: '}${r.appName} (${r.app})`,
      `${zh ? '任务：' : 'Task: '}${r.task}`,
      zh ? `做成的标志：界面上出现含「${r.expect}」的${r.expectRole ?? '元素'}` : `Expected sign: ${r.expectRole ?? 'element'} containing "${r.expect}"`,
      zh
        ? `上限：${r.maxSteps} 步、${r.timeoutSec} 秒。确认后不会立刻跑：你在电脑前就排队，等你离开（键鼠 10 分钟没动，屏幕没锁）几分钟后再执行，你回来它就停手；现在就要跑：antevoro confirm <n> now（它会把这个应用带到前台按按钮、打字，你在旁边看着，antevoro stop 随时能停）。点过的东西收不回`
        : `Limit: ${r.maxSteps} steps, ${r.timeoutSec}s. Queues while you are at the computer and runs after you step away (aborts immediately on return). To run immediately: antevoro confirm <n> now. Clicks cannot be undone.`,
      '',
    );
  }
  const a = item.adversary;
  L.push(zh ? '## 对手' : '## Adversary review');
  if (!a) L.push(zh ? '（没有裁决：这条不能执行）' : '(no verdict: cannot execute)');
  else {
    L.push(zh
      ? `${a.verdict === 'approve' ? '通过' : '不通过'}（${a.model}，${Math.round(a.durationMs / 1000)} 秒）`
      : `${a.verdict === 'approve' ? 'Approved' : 'Rejected'} (${a.model}, ${Math.round(a.durationMs / 1000)}s)`);
    for (const x of a.reasons) L.push(`- ${x}`);
    if (a.checked.length) L.push(`${zh ? '核过：' : 'Checked: '}${a.checked.join(zh ? '；' : '; ')}`);
    if (a.unverifiable.length) L.push(`${zh ? '验不了：' : 'Unverifiable: '}${a.unverifiable.join(zh ? '；' : '; ')}`);
  }
  L.push('');
  if (item.whyNow) L.push(`${zh ? '为什么现在：' : 'Why now: '}${item.whyNow}`, '');
  if (item.detail) L.push(zh ? '## 细节' : '## Details', item.detail, '');
  return L.join('\n');
}

export async function readConfirmLetter(prompt?: string, lang: Lang = 'en'): Promise<boolean> {
  const p = prompt ?? (lang === 'zh'
    ? '这是 R3，没有撤销或撤销有代价。再输一次 Y 执行，其他放弃：'
    : 'This is R3 (irreversible or costly to undo). Type Y to execute, anything else to cancel: ');
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(p)).trim();
    return answer === 'Y';
  } finally {
    rl.close();
  }
}
