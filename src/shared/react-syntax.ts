import type { ItemType } from './types.ts';

// `antevoro react "1Y 2E 3A 4=2 5=0 我其实在做别的"` 的语法（architecture-v3 §8.2）。
// 序号对应 `antevoro inbox` 打印的顺序；n=k 是问题类条目选第 k 项；n=0 之后的文字是你自己说的答案。
// 不属于任何 n 的尾巴文字是这一轮的时机反馈。

export interface ReactPick { n: number; reaction: string; text?: string }
export interface ParsedReact { picks: ReactPick[]; note: string }

export function parseReact(input: string): ParsedReact {
  const tokens = input.trim().split(/\s+/).filter(Boolean);
  const picks: ReactPick[] = [];
  let i = 0;
  for (; i < tokens.length; i++) {
    const m = /^(\d+)(=\d+|[YNELABCD])$/i.exec(tokens[i]!);
    if (!m) break;
    const pick: ReactPick = { n: Number(m[1]), reaction: m[2]!.toUpperCase() };
    picks.push(pick);
    if (pick.reaction === '=0') {
      // =0 吃掉后面的全部文字当作答案
      pick.text = tokens.slice(i + 1).join(' ');
      return { picks, note: '' };
    }
  }
  return { picks, note: tokens.slice(i).join(' ') };
}

// 每类条目接受的反应（product-design §6.2）
export function allowedReaction(type: ItemType, reaction: string, optionCount: number): boolean {
  switch (type) {
    case 'decide': return ['Y', 'N', 'E', 'L'].includes(reaction);
    case 'finding': return ['A', 'B', 'C', 'D'].includes(reaction);
    case 'candidate': return ['Y', 'N'].includes(reaction);
    case 'question': {
      const m = /^=(\d+)$/.exec(reaction);
      return !!m && Number(m[1]) <= optionCount;
    }
    case 'status': return false;
  }
}
