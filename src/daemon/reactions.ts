import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { SignalBus } from './bus.ts';
import type { InboxItem, ItemStatus } from '../shared/types.ts';
import { allowedReaction } from '../shared/react-syntax.ts';
import { land, discard, parseLanding } from './landing.ts';
import type { ReactRequest } from './sources/spool.ts';

// 反应的执行（architecture-v3 §8.3）。确定性，不调模型；daemon 是唯一调用者。

export interface ReactOutcome { itemId: string; title: string; reaction: string; ok: boolean; detail: string }

const OPEN: ItemStatus[] = ['pending', 'published', 'held'];
const FINDING_LABEL: Record<string, string> = { A: '已知', B: '没用', C: '有用', D: '有用，多来点' };

export function applyReactions(store: Store, bus: SignalBus, memoryDir: string, req: ReactRequest): ReactOutcome[] {
  const now = new Date().toISOString();
  const out: ReactOutcome[] = [];
  for (const p of req.picks) {
    const item = store.getItem(p.itemId);
    const base = { itemId: p.itemId, title: item?.title ?? '', reaction: p.reaction };
    if (!item) { out.push({ ...base, ok: false, detail: '条目不存在' }); continue; }
    if (!OPEN.includes(item.status)) { out.push({ ...base, ok: false, detail: `已经处理过（${item.reaction ?? item.status}）` }); continue; }
    if (!allowedReaction(item.type, p.reaction, item.options?.length ?? 0)) {
      out.push({ ...base, ok: false, detail: `这类条目（${item.type}）不接受 ${p.reaction}` });
      continue;
    }
    if (item.rLevel === 'R3' && p.reaction === 'Y') {
      out.push({ ...base, ok: false, detail: 'R3 需要单独确认，批量 Y 不执行' });
      continue;
    }
    out.push({ ...base, ...applyOne(store, memoryDir, item, p, now) });
  }

  if (req.note.trim()) appendLine(join(memoryDir, 'world.md'), '时机反馈', `- ${now.slice(0, 16)} ${req.note.trim()}`);

  const done = out.filter((o) => o.ok);
  if (done.length || req.note.trim()) {
    bus.emit({
      id: `react-${req.id}`, ts: now, source: 'user', type: 'user.reacted',
      summary: [...done.map((o) => `${o.reaction}「${o.title.slice(0, 40)}」`), req.note.trim() ? `反馈：${req.note.trim()}` : '']
        .filter(Boolean).join('；').slice(0, 2000),
      salience: 2,
    });
  }
  return out;
}

function applyOne(
  store: Store, memoryDir: string, item: InboxItem, p: ReactRequest['picks'][number], now: string,
): { ok: boolean; detail: string } {
  const close = (reaction: string, extra: Partial<InboxItem> = {}) =>
    store.updateItem(item.id, { status: 'reacted', reaction, reactedAt: now, ...extra });

  if (item.type === 'decide') {
    const landing = parseLanding(item.landing);
    if (p.reaction === 'L') {
      store.updateItem(item.id, { status: 'held', reaction: 'L', reactedAt: now });
      return { ok: true, detail: '以后再说，chief 会另找时间' };
    }
    if (p.reaction === 'Y') {
      if (!landing) return { ok: false, detail: '这条没有落地说明，无法执行' };
      const r = land(landing);
      if (!r.ok) {
        store.updateItem(item.id, { detail: `${item.detail ?? ''}\n\n落地失败（${now.slice(0, 16)}）：${r.why}` });
        return { ok: false, detail: `落地失败：${r.why}` };
      }
      close('Y', { undo: JSON.stringify(r.undo) });
      bumpRecord(store, item.goalId, 'Y', now);
      return { ok: true, detail: `已落地，${r.detail}` };
    }
    if (p.reaction === 'N') {
      if (landing) discard(landing.repo, landing.worktree, landing.branch);
      close('N');
      bumpRecord(store, item.goalId, 'N', now);
      return { ok: true, detail: '已丢弃，worktree 和分支已删除' };
    }
    // E：交给用户，worktree 保留
    close('E');
    bumpRecord(store, item.goalId, 'E', now);
    return { ok: true, detail: landing ? `交给你：cd ${landing.worktree}（分支 ${landing.branch}）` : '交给你' };
  }

  if (item.type === 'finding') {
    appendLine(join(memoryDir, 'known.md'), '发现的反应', `- [${p.reaction} ${FINDING_LABEL[p.reaction]}] ${item.title}`);
    close(p.reaction);
    return { ok: true, detail: `记为「${FINDING_LABEL[p.reaction]}」` };
  }

  if (item.type === 'candidate') {
    if (p.reaction === 'N') appendLine(join(memoryDir, 'world.md'), '不要的方向', `- ${item.title}`);
    close(p.reaction);
    return { ok: true, detail: p.reaction === 'Y' ? '已确认，chief 下次醒来会建目标' : '已记下不要这个方向' };
  }

  // question：=k 选第 k 项，=0 自己说
  const k = Number(p.reaction.slice(1));
  const answer = k === 0 ? (p.text ?? '').trim() : (item.options?.[k - 1] ?? '');
  if (!answer) return { ok: false, detail: '=0 后面要跟你的答案' };
  appendLine(join(memoryDir, 'world.md'), '你的回答', `- 问：${item.title} → 答：${answer}`);
  close(k === 0 ? `=0:${answer.slice(0, 200)}` : p.reaction);
  return { ok: true, detail: `答：${answer}` };
}

function bumpRecord(store: Store, goalId: string | null, key: 'Y' | 'N' | 'E', now: string): void {
  if (!goalId) return;
  const g = store.getGoal(goalId);
  if (!g) return;
  store.updateGoal(goalId, {
    record: { ...g.record, [key]: g.record[key] + 1 },
    ...(key === 'Y' ? { lastAcceptedAt: now } : {}),
  });
}

// 在 markdown 的某个二级标题下追加一行；没有这个标题就在文末新建
export function appendLine(file: string, section: string, line: string): void {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const header = `## ${section}`;
  const at = text.split('\n').findIndex((l) => l.trim() === header);
  if (at < 0) {
    writeFileSync(file, `${text.replace(/\n*$/, '')}\n\n${header}\n\n${line}\n`);
    return;
  }
  const lines = text.split('\n');
  let end = lines.findIndex((l, i) => i > at && l.startsWith('## '));
  if (end < 0) end = lines.length;
  while (end > at + 1 && lines[end - 1]!.trim() === '') end--;
  lines.splice(end, 0, line);
  writeFileSync(file, lines.join('\n'));
}
