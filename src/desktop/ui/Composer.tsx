import { useLayoutEffect, useRef } from 'react';
import { Button, Dot, Kbd } from './components.tsx';
import { TYPE_LABEL, cx } from './format.ts';
import { tellSummary, type TellState } from './tell.ts';
import type { ItemType } from '../api.ts';

// 对它说一句：一个跟着内容长高的输入框。回车发出去，Shift+回车换行；输入法选字时按的回车不算。

export function Composer({ draft, setDraft, onSay, waiting, daemonUp, autoFocus, flat }: { draft: string; setDraft: (v: string) => void; onSay: (text: string) => void; waiting: boolean; daemonUp: boolean; autoFocus?: boolean; flat?: boolean }) {
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);
  const send = () => { const t = draft.trim(); if (!t || waiting) return; onSay(t); setDraft(''); };
  return (
    <div
      onMouseDown={(e) => { if (!(e.target as HTMLElement).closest('button, textarea')) { e.preventDefault(); box.current?.focus(); } }}
      className={cx('rounded-2xl border bg-raise transition-[border-color,box-shadow] duration-150 focus-within:border-ring', flat ? 'border-line-strong' : 'border-line shadow-float')}
    >
      <textarea ref={box} value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus={autoFocus} rows={1} spellCheck={false} placeholder="对它说一句，比如：看看依赖有没有过期的"
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
        className="no-drag block max-h-56 w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-base leading-relaxed text-ink placeholder:text-faint focus:outline-none" />
      <div className="flex items-center gap-3 pb-2.5 pl-4 pr-2.5 pt-1">
        <span className="min-w-0 flex-1 truncate text-xs text-mute">{waiting ? '它还在想上一句' : daemonUp ? '发出去它会立刻醒来想一次，通常一到几分钟' : 'antevoro 没在运行：话会留着，它启动后看到'}</span>
        <span className="flex shrink-0 items-center gap-1.5 text-2xs text-faint"><Kbd>↵</Kbd>发送<Kbd>⇧↵</Kbd>换行</span>
        <Button variant="primary" small disabled={!draft.trim() || waiting} onClick={send}>发送</Button>
      </div>
    </div>
  );
}

// 说完之后的回音：你的话在右边，它的回答跟在琥珀点后面
export function TellEcho({ state, go }: { state: TellState; go: (to: string) => void }) {
  const r = state.result;
  if (!state.waiting && !r) return null;
  return (
    <div className="animate-rise space-y-3">
      <div className="flex justify-end"><div className="selectable max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-fill px-3.5 py-2 text-base leading-relaxed text-ink">{state.text}</div></div>
      <div className="flex items-start gap-3">
        <span className="mt-[0.5rem]"><Dot tone="brand" live={state.waiting} /></span>
        <div className="min-w-0 flex-1">
          {state.waiting && <div className="text-base leading-relaxed text-mute">在想。不用守着：关掉这里不影响它，有了结果会提示你。</div>}
          {r && <div className="selectable whitespace-pre-wrap text-base leading-relaxed text-ink-soft">{tellSummary(r)}</div>}
          {r?.state === 'done' && r.items.length > 0 && (
            <div className="mt-2 space-y-0.5">
              {r.items.map((i) => (
                <button key={i.id} type="button" onClick={() => go(`inbox/${i.id}`)} className="no-drag flex w-full items-baseline gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover active:bg-press">
                  <span className="shrink-0 text-xs text-mute">{TYPE_LABEL[i.type as ItemType] ?? i.type}</span>
                  <span className="min-w-0 flex-1 truncate text-sm text-ink">{i.title}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
