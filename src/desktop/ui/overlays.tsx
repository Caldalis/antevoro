import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Dot, type Tone } from './components.tsx';
import { cx } from './format.ts';

// 浮在页面上面的两样：对话框和右上角的提示

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

// 对话框。打开时焦点进来，Tab 只在里面转，Esc 或点外面关掉，关掉后焦点回到原来的地方
export function Dialog({ title, onClose, children, footer, wide, top }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; top?: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // 打开之前焦点在哪：要在渲染时记，等到挂载完成，里面带 autoFocus 的输入框已经把焦点拿走了
  const opener = useRef(document.activeElement as HTMLElement | null);
  useEffect(() => {
    const before = opener.current;
    const el = panel.current;
    if (el && !el.contains(document.activeElement)) el.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); close.current(); return; }
      if (e.key !== 'Tab' || !el) return;
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) { e.preventDefault(); return; }
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === el)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); if (before && document.contains(before)) before.focus(); };
  }, []);
  return (
    <div className={cx('no-drag fixed inset-0 z-40 flex animate-fade justify-center bg-shade p-8', top ? 'items-start pt-[14vh]' : 'items-center')} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panel} role="dialog" aria-modal="true" tabIndex={-1} className={cx('flex max-h-full w-full animate-pop flex-col overflow-hidden rounded-2xl border border-line bg-raise shadow-dialog outline-none', wide ? 'max-w-4xl' : 'max-w-lg')}>
        <header className="flex items-center gap-4 px-6 pb-1 pt-5">
          <h2 className="min-w-0 flex-1 truncate text-lg font-semibold tracking-tight text-ink">{title}</h2>
          <button type="button" onClick={onClose} title="关闭 (Esc)" className="-mr-2 rounded-md px-2 py-1 text-xs text-mute transition-colors duration-150 hover:bg-hover hover:text-ink active:bg-press">关闭</button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-6 py-4">{children}</div>
        {footer && <footer className="flex items-center justify-end gap-2 px-6 pb-5 pt-2">{footer}</footer>}
      </div>
    </div>
  );
}

export interface Toast { id: number; tone: Tone; title: string; detail?: string; action?: { label: string; run: () => void } }
const ToastContext = createContext<(t: Omit<Toast, 'id'>) => void>(() => {});
export const useToast = () => useContext(ToastContext);

// 提示自己会走；鼠标停在上面时不走，方便把字看完或点上面的动作
export function Toasts({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const next = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const drop = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.delete(id);
    setList((l) => l.filter((x) => x.id !== id));
  }, []);
  const arm = useCallback((id: number, ms: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.set(id, setTimeout(() => drop(id), ms));
  }, [drop]);
  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = next.current++;
    setList((l) => [...l.slice(-3), { ...t, id }]);
    arm(id, t.tone === 'bad' ? 12_000 : t.action ? 9000 : 6000);
  }, [arm]);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="no-drag pointer-events-none fixed right-5 top-16 z-50 flex w-88 flex-col gap-2">
        {list.map((t) => (
          <div key={t.id} role="status" onMouseEnter={() => { const x = timers.current.get(t.id); if (x) clearTimeout(x); }} onMouseLeave={() => arm(t.id, 3000)}
            className="pointer-events-auto flex animate-slide items-start gap-3 rounded-xl border border-line bg-raise py-3 pl-4 pr-3 shadow-float">
            <span className="mt-[0.45rem]"><Dot tone={t.tone} /></span>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-ink">{t.title}</div>
              {t.detail && <div className="selectable mt-0.5 break-words text-xs leading-relaxed text-mute">{t.detail}</div>}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {t.action && <button type="button" onClick={() => { t.action?.run(); drop(t.id); }} className="rounded-md px-2 py-1 text-xs font-medium text-ink transition-colors hover:bg-fill active:bg-press">{t.action.label}</button>}
              <button type="button" onClick={() => drop(t.id)} className="rounded-md px-2 py-1 text-xs text-faint transition-colors hover:bg-hover hover:text-ink active:bg-press">知道了</button>
            </div>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
