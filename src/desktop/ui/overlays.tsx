import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { motionOn } from './appearance.ts';
import type { Tone } from './components.tsx';
import { cx } from './format.ts';
import { useT } from './i18n/index.ts';
import { IconAlert, IconCheckCircle, IconClose, IconInfo } from './icons.tsx';

// 浮在页面上面的两样：对话框和右上角的提示，都带平滑的入场与退场动效

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Dialog({ title, onClose, children, footer, wide, top }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; top?: boolean }) {
  const c = useT().common;
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const closingRef = useRef(false);
  const [closing, setClosing] = useState(false);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (!motionOn()) { closeRef.current(); return; }
    setClosing(true);
    setTimeout(() => closeRef.current(), 130);
  }, []);

  const opener = useRef(document.activeElement as HTMLElement | null);
  useEffect(() => {
    const before = opener.current;
    const el = panel.current;
    if (el && !el.contains(document.activeElement)) el.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); requestClose(); return; }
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
  }, [requestClose]);

  return (
    <div
      className={cx('no-drag fixed inset-0 z-40 flex justify-center bg-shade p-6 backdrop-blur-[2px] sm:p-8', top ? 'items-start pt-[13vh]' : 'items-center', closing ? 'animate-fade-out' : 'animate-fade')}
      onMouseDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        className={cx('flex max-h-full w-full flex-col overflow-hidden rounded-2xl border border-line bg-raise shadow-dialog outline-none', wide ? 'max-w-4xl' : 'max-w-lg', closing ? 'animate-pop-out' : 'animate-pop')}
      >
        <header className="flex items-center gap-3 border-b border-line/70 px-6 py-4">
          <h2 className="min-w-0 flex-1 truncate text-md font-semibold tracking-tight text-ink">{title}</h2>
          <button type="button" onClick={requestClose} aria-label={c.close} title={c.closeEsc} className="-mr-1.5 inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-mute transition-colors duration-150 hover:bg-hover hover:text-ink active:bg-press">
            <IconClose size={15} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-6 py-4">{children}</div>
        {footer && <footer className="flex items-center justify-end gap-2 border-t border-line/70 bg-paper/45 px-6 py-3.5">{footer}</footer>}
      </div>
    </div>
  );
}

export interface Toast { id: number; tone: Tone; title: string; detail?: string; action?: { label: string; run: () => void } }
const ToastContext = createContext<(t: Omit<Toast, 'id'>) => void>(() => {});
export const useToast = () => useContext(ToastContext);

const TOAST_ICON: Record<Tone, { Icon: typeof IconInfo; cls: string }> = {
  neutral: { Icon: IconInfo, cls: 'text-mute' },
  info: { Icon: IconInfo, cls: 'text-info' },
  ok: { Icon: IconCheckCircle, cls: 'text-ok' },
  warn: { Icon: IconAlert, cls: 'text-warn' },
  bad: { Icon: IconAlert, cls: 'text-bad' },
};

export function Toasts({ children }: { children: ReactNode }) {
  const c = useT().common;
  const [list, setList] = useState<Array<Toast & { leaving?: boolean }>>([]);
  const next = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const drop = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.delete(id);
    if (!motionOn()) { setList((l) => l.filter((x) => x.id !== id)); return; }
    setList((l) => l.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
    setTimeout(() => setList((l) => l.filter((x) => x.id !== id)), 160);
  }, []);

  const arm = useCallback((id: number, ms: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.set(id, setTimeout(() => drop(id), ms));
  }, [drop]);

  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = next.current++;
    setList((l) => [...l.slice(-3), { ...t, id }]);
    arm(id, t.tone === 'bad' ? 12_000 : t.action ? 9000 : 5500);
  }, [arm]);

  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="no-drag pointer-events-none fixed right-5 top-14 z-50 flex w-88 flex-col gap-2">
        {list.map((t) => {
          const { Icon, cls } = TOAST_ICON[t.tone];
          return (
            <div
              key={t.id}
              role="status"
              onMouseEnter={() => { const x = timers.current.get(t.id); if (x) clearTimeout(x); }}
              onMouseLeave={() => arm(t.id, 3000)}
              className={cx('pointer-events-auto flex items-start gap-2.5 rounded-2xl border border-line bg-raise/95 py-3 pl-3.5 pr-2.5 shadow-float backdrop-blur-md', t.leaving ? 'animate-slide-out' : 'animate-slide')}
            >
              <Icon size={16} className={cx('mt-0.5 shrink-0', cls)} />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-ink">{t.title}</div>
                {t.detail && <div className="selectable mt-0.5 break-words text-xs leading-relaxed text-mute">{t.detail}</div>}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {t.action && <button type="button" onClick={() => { t.action?.run(); drop(t.id); }} className="rounded-lg px-2 py-1 text-xs font-medium text-ink transition-colors hover:bg-fill active:bg-press">{t.action.label}</button>}
                <button type="button" onClick={() => drop(t.id)} aria-label={c.closeToast} className="inline-flex size-6 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-ink active:bg-press">
                  <IconClose size={13} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
