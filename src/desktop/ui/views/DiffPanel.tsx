import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { call } from '../bridge.ts';
import { Button, Loading, Notice } from '../components.tsx';
import { Dialog } from '../overlays.tsx';
import { cx } from '../format.ts';
import { IconCheck, IconChevronDown, IconChevronRight, IconCopy, IconDiff, IconExpand } from '../icons.tsx';
import type { DiffData } from '../../api.ts';

// 改动预览组件：把 git diff 拆成按文件折叠、带行号和增删统计的阅读视图，支持详情内联展开与全屏弹窗。

interface DiffLine {
  kind: 'add' | 'del' | 'hunk' | 'meta' | 'ctx';
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

interface DiffFile {
  path: string;
  added: number;
  removed: number;
  lines: DiffLine[];
}

function parseDiff(raw: string): DiffFile[] {
  if (!raw.trim()) return [];
  const all = raw.split('\n');
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;

  const ensure = (path = '改动内容') => {
    if (!cur) { cur = { path, added: 0, removed: 0, lines: [] }; files.push(cur); }
    return cur;
  };

  for (const line of all) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      cur = { path: m ? m[2]! : line.slice(11), added: 0, removed: 0, lines: [] };
      files.push(cur);
      continue;
    }
    const f = ensure();
    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) { oldNo = Number(m[1]); newNo = Number(m[2]); }
      f.lines.push({ kind: 'hunk', oldNo: null, newNo: null, text: line });
    } else if (/^(index |new file|deleted file|similarity|rename |old mode|new mode|\+\+\+ |--- )/.test(line)) {
      if (line.startsWith('+++ b/') && f.path === '改动内容') f.path = line.slice(6);
      // 跳过纯 git 元数据行，保持界面干净
    } else if (line.startsWith('+')) {
      f.added++;
      f.lines.push({ kind: 'add', oldNo: null, newNo: newNo++, text: line });
    } else if (line.startsWith('-')) {
      f.removed++;
      f.lines.push({ kind: 'del', oldNo: oldNo++, newNo: null, text: line });
    } else {
      f.lines.push({ kind: 'ctx', oldNo: oldNo ? oldNo++ : null, newNo: newNo ? newNo++ : null, text: line });
    }
  }
  return files;
}

function DiffFiles({ files, defaultOpenAll }: { files: DiffFile[]; defaultOpenAll: boolean }) {
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  if (!files.length) return <div className="px-4 py-3 text-sm text-mute">没有可展示的文件差异。</div>;
  return (
    <div className="space-y-2.5">
      {files.map((f, idx) => {
        const key = `${idx}:${f.path}`;
        const isOpen = closed[key] !== undefined ? !closed[key] : (defaultOpenAll || files.length <= 3 || idx === 0);
        return (
          <div key={key} className="overflow-hidden rounded-xl border border-line bg-raise">
            <button
              type="button"
              onClick={() => setClosed((c) => ({ ...c, [key]: isOpen }))}
              className="no-drag flex w-full items-center gap-2 bg-paper/70 px-3.5 py-2 text-left transition-colors hover:bg-hover"
            >
              {isOpen ? <IconChevronDown size={13} className="shrink-0 text-mute" /> : <IconChevronRight size={13} className="shrink-0 text-mute" />}
              <span className="selectable min-w-0 flex-1 truncate font-mono text-xs font-medium text-ink">{f.path}</span>
              <span className="shrink-0 space-x-1.5 font-mono text-2xs tabular-nums">
                {f.added > 0 && <span className="text-ok">+{f.added}</span>}
                {f.removed > 0 && <span className="text-bad">-{f.removed}</span>}
              </span>
            </button>
            {isOpen && (
              <div className="overflow-x-auto border-t border-line py-1 font-mono text-xs leading-[1.65]">
                {f.lines.map((l, k) => (
                  <div
                    key={k}
                    className={cx(
                      'flex min-w-max pr-4',
                      l.kind === 'add' ? 'bg-add text-ink' : l.kind === 'del' ? 'bg-del text-ink' : l.kind === 'hunk' ? 'bg-info-soft/50 text-info' : 'text-ink-soft',
                    )}
                  >
                    <span className="w-10 shrink-0 select-none pr-2 text-right text-2xs tabular-nums text-faint">{l.oldNo ?? ''}</span>
                    <span className="w-10 shrink-0 select-none border-r border-line/70 pr-2 text-right text-2xs tabular-nums text-faint">{l.newNo ?? ''}</span>
                    <span className="selectable whitespace-pre pl-3">{l.text || ' '}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function InlineDiffSection({ itemId, onOpenFull }: { itemId: string; onOpenFull: () => void }) {
  const [state, setState] = useState<{ loading: boolean; data: DiffData | null; error: string | null }>({ loading: true, data: null, error: null });
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let alive = true;
    setState({ loading: true, data: null, error: null });
    setExpanded(false);
    call('inbox.diff', { itemId }).then(
      (data) => { if (alive) setState({ loading: false, data, error: null }); },
      (e: Error) => { if (alive) setState({ loading: false, data: null, error: e.message }); },
    );
    return () => { alive = false; };
  }, [itemId]);

  const files = useMemo(() => parseDiff(state.data?.text ?? ''), [state.data]);
  const totals = useMemo(() => files.reduce((a, f) => ({ add: a.add + f.added, del: a.del + f.removed }), { add: 0, del: 0 }), [files]);

  if (state.error) return null;

  return (
    <div className="mt-5 overflow-hidden rounded-2xl border border-line bg-raise shadow-card">
      <div className="flex items-center gap-2.5 px-4 py-3">
        <IconDiff size={15} className="shrink-0 text-mute" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium text-ink">
            <span>改动文件</span>
            {state.loading
              ? <span className="text-xs font-normal text-mute">读取中…</span>
              : (
                <span className="font-mono text-xs font-normal tabular-nums text-mute">
                  {files.length} 个文件
                  {totals.add > 0 && <span className="ml-1.5 text-ok">+{totals.add}</span>}
                  {totals.del > 0 && <span className="ml-1 text-bad">-{totals.del}</span>}
                </span>
              )}
          </div>
        </div>
        <Button small variant="ghost" disabled={state.loading} onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起代码' : '展开预览'}
        </Button>
        <Button small variant="ghost" onClick={onOpenFull} title="放大查看改动 (D)">
          <IconExpand size={13} />全屏
        </Button>
      </div>
      {!state.loading && files.length > 0 && !expanded && (
        <div className="border-t border-line/70 px-4 py-2.5">
          <div className="space-y-1">
            {files.slice(0, 6).map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => setExpanded(true)}
                className="no-drag flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-hover"
              >
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-soft">{f.path}</span>
                <span className="shrink-0 space-x-1.5 font-mono text-2xs tabular-nums">
                  {f.added > 0 && <span className="text-ok">+{f.added}</span>}
                  {f.removed > 0 && <span className="text-bad">-{f.removed}</span>}
                </span>
              </button>
            ))}
            {files.length > 6 && <div className="px-2 pt-0.5 text-2xs text-mute">还有 {files.length - 6} 个文件…</div>}
          </div>
        </div>
      )}
      {!state.loading && expanded && state.data && (
        <div className="max-h-[26rem] space-y-2.5 overflow-auto border-t border-line/70 bg-paper/50 p-3">
          {state.data.truncated && <Notice tone="warn">改动太大，只显示了前面一部分。</Notice>}
          <DiffFiles files={files} defaultOpenAll={files.length <= 4} />
        </div>
      )}
    </div>
  );
}

export function DiffDialog({ itemId, onClose, footerAction }: { itemId: string; onClose: () => void; footerAction?: ReactNode }) {
  const [state, setState] = useState<{ data: DiffData | null; error: string | null }>({ data: null, error: null });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    call('inbox.diff', { itemId }).then(
      (data) => setState({ data, error: null }),
      (e: Error) => setState({ data: null, error: e.message }),
    );
  }, [itemId]);

  const files = useMemo(() => parseDiff(state.data?.text ?? ''), [state.data]);
  const copy = () => {
    if (!state.data?.text) return;
    void navigator.clipboard?.writeText(state.data.text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); });
  };

  return (
    <Dialog
      wide
      title={state.data?.title ?? '查看改动'}
      onClose={onClose}
      footer={
        <>
          {state.data?.text && (
            <Button variant="ghost" className="mr-auto" onClick={copy}>
              {copied ? <><IconCheck size={13} className="text-ok" />已复制补丁</> : <><IconCopy size={13} />复制 Diff</>}
            </Button>
          )}
          <Button onClick={onClose}>关闭</Button>
          {footerAction}
        </>
      }
    >
      {state.error ? <Notice tone="bad" title="看不了改动">{state.error}</Notice> : !state.data ? <Loading /> : (
        <div className="space-y-3">
          {state.data.summary && <pre className="selectable whitespace-pre-wrap rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{state.data.summary}</pre>}
          {state.data.truncated && <Notice tone="warn">改动太大，只显示了前面一部分。</Notice>}
          <DiffFiles files={files} defaultOpenAll />
        </div>
      )}
    </Dialog>
  );
}
