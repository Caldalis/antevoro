import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { InboxItem } from '../shared/types.ts';
import { parseRecipe, describeRecipe, pushPreview } from '../daemon/landing/index.ts';

// R3 的单独确认（architecture-v3 §8.3 confirm）：打印配方、改动或正文、对手意见与理由，再读一次 Y 才执行。不接受批量。

export function renderConfirm(item: InboxItem): string {
  const L: string[] = [];
  L.push(`${item.title}`, `[${item.badges.join('] [')}]`, '');
  const r = parseRecipe(item.landing);
  L.push('## 落地配方（daemon 会原样执行）');
  L.push(r ? describeRecipe(r) : '（读不出配方）', '');
  if (r?.kind === 'git.push') L.push('## 要推的提交', pushPreview(r), '');
  if (r?.kind === 'shell') L.push('## 命令', `cwd: ${r.cwd}`, `$ ${r.cmd}`, r.undoCmd ? `撤销：$ ${r.undoCmd}` : '没有撤销命令', '');
  if (r?.kind === 'http') L.push('## 请求', `${r.method} ${r.url}`, r.body ?? '（无请求体）', '');
  if (r?.kind === 'lark.send') L.push('## 消息', `收件人：${r.toName}（${r.to}）`, r.text, '');
  if (r?.kind === 'agent') L.push('## 桌面操作', `应用：${r.appName}（${r.app}）`, `任务：${r.task}`, `做成的标志：界面上出现含「${r.expect}」的${r.expectRole ?? '元素'}`, `上限：${r.maxSteps} 步、${r.timeoutSec} 秒。确认后不会立刻跑：你在电脑前就排队，等你离开（键鼠 10 分钟没动，屏幕没锁）几分钟后再执行，你回来它就停手；现在就要跑：antevoro confirm <n> now（它会把这个应用带到前台按按钮、打字，你在旁边看着，antevoro stop 随时能停）。点过的东西收不回`, '');
  const a = item.adversary;
  L.push('## 对手');
  if (!a) L.push('（没有裁决：这条不能执行）');
  else {
    L.push(`${a.verdict === 'approve' ? '通过' : '不通过'}（${a.model}，${Math.round(a.durationMs / 1000)} 秒）`);
    for (const x of a.reasons) L.push(`- ${x}`);
    if (a.checked.length) L.push(`核过：${a.checked.join('；')}`);
    if (a.unverifiable.length) L.push(`验不了：${a.unverifiable.join('；')}`);
  }
  L.push('');
  if (item.whyNow) L.push(`为什么现在：${item.whyNow}`, '');
  if (item.detail) L.push('## 细节', item.detail, '');
  return L.join('\n');
}

export async function readConfirmLetter(prompt = '这是 R3，没有撤销或撤销有代价。再输一次 Y 执行，其他放弃：'): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(prompt)).trim();
    return answer === 'Y';
  } finally {
    rl.close();
  }
}
