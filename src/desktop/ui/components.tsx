import { createContext, useCallback, useContext, useEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './format.ts';

// 基础零件。只有文字、线和留白，没有图标。

type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info';
const TONE: Record<Tone, string> = { neutral: 'bg-sunken text-ink-soft', ok: 'bg-ok-soft text-ok', warn: 'bg-warn-soft text-warn', bad: 'bg-bad-soft text-bad', info: 'bg-info-soft text-info' };

export function Badge({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return <span title={title} className={cx('inline-flex h-[20px] items-center whitespace-nowrap rounded px-1.5 text-[11px] font-medium', TONE[tone])}>{children}</span>;
}

export function Dot({ tone }: { tone: Tone }) {
  const color = { neutral: 'bg-mute', ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad', info: 'bg-info' }[tone];
  return <span className={cx('inline-block h-[7px] w-[7px] shrink-0 rounded-full', color)} />;
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dangerSoft';
const VARIANT: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink hover:opacity-85',
  secondary: 'border border-line-strong bg-paper text-ink hover:bg-sunken',
  ghost: 'text-ink-soft hover:bg-sunken hover:text-ink',
  danger: 'bg-bad text-white hover:opacity-85',
  dangerSoft: 'border border-line-strong bg-paper text-bad hover:bg-bad-soft',
};

export function Button({ variant = 'secondary', busy, small, className, children, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean; small?: boolean }) {
  return (
    <button {...rest} disabled={disabled || busy} className={cx('no-drag inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-md font-medium transition-[background-color,opacity] disabled:pointer-events-none disabled:opacity-45', small ? 'h-6 px-2 text-[12px]' : 'h-[30px] px-3 text-[13px]', VARIANT[variant], className)}>
      {busy ? '处理中…' : children}
    </button>
  );
}

export function Section({ title, hint, actions, children, flush }: { title?: ReactNode; hint?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
  return (
    <section className="rounded-lg border border-line bg-paper">
      {(title || actions) && (
        <header className="flex items-start gap-4 border-b border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-[13px] font-semibold text-ink">{title}</h3>
            {hint && <p className="mt-0.5 text-[12px] leading-relaxed text-mute">{hint}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={flush ? '' : 'px-4 py-3'}>{children}</div>
    </section>
  );
}

// 设置页里的一行：左边名字和说明，右边控件
export function Row({ label, hint, children, stack }: { label: ReactNode; hint?: ReactNode; children: ReactNode; stack?: boolean }) {
  return (
    <div className={cx('border-b border-line py-3 last:border-b-0', stack ? 'space-y-2' : 'flex items-center gap-6')}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[12px] leading-relaxed text-mute">{hint}</div>}
      </div>
      <div className={stack ? '' : 'flex shrink-0 items-center gap-2'}>{children}</div>
    </div>
  );
}

const FIELD = 'no-drag h-[30px] rounded-md border border-line-strong bg-paper px-2.5 text-[13px] text-ink placeholder:text-mute focus:border-ink focus:outline-none disabled:opacity-50';

export function TextInput({ value, onChange, onEnter, className, mono, ...rest }: { value: string; onChange: (v: string) => void; onEnter?: () => void; mono?: boolean; className?: string; placeholder?: string; type?: string; disabled?: boolean; autoFocus?: boolean }) {
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && onEnter) onEnter(); };
  return <input {...rest} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onKey} spellCheck={false} className={cx(FIELD, mono && 'font-mono text-[12px]', className ?? 'w-56')} />;
}

export function NumberInput({ value, onChange, min, max, step, className }: { value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number; className?: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => { const n = Number(text); if (text.trim() !== '' && Number.isFinite(n)) onChange(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n))); else setText(String(value)); };
  return <input value={text} inputMode="decimal" step={step} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} className={cx(FIELD, 'text-right tabular-nums', className ?? 'w-24')} />;
}

export function Select<T extends string>({ value, onChange, options, className, disabled }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: string }>; className?: string; disabled?: boolean }) {
  return (
    <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)} className={cx(FIELD, 'pr-7', className ?? 'w-56')}>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
}

export function Toggle({ value, onChange, disabled }: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={value} disabled={disabled} onClick={() => onChange(!value)} className={cx('no-drag relative h-[20px] w-[34px] shrink-0 rounded-full transition-colors disabled:opacity-45', value ? 'bg-ok' : 'bg-line-strong')}>
      <span className={cx('absolute top-[2px] h-[16px] w-[16px] rounded-full bg-white shadow-sm transition-[left]', value ? 'left-[16px]' : 'left-[2px]')} />
    </button>
  );
}

export function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: ReactNode }> }) {
  return (
    <div className="no-drag inline-flex rounded-md bg-sunken p-[2px]">
      {options.map((o) => (
        <button key={o.value} type="button" onClick={() => onChange(o.value)} className={cx('h-[26px] rounded-[5px] px-2.5 text-[12px] font-medium transition-colors', value === o.value ? 'bg-paper text-ink shadow-sm' : 'text-mute hover:text-ink')}>{o.label}</button>
      ))}
    </div>
  );
}

// 一组短文字：目录、应用名、主机名。回车加一条
export function ListInput({ value, onChange, placeholder, mono }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; mono?: boolean }) {
  const [draft, setDraft] = useState('');
  const add = () => { const t = draft.trim(); if (t && !value.includes(t)) onChange([...value, t]); setDraft(''); };
  return (
    <div className="space-y-1.5">
      {value.map((v) => (
        <div key={v} className="flex items-center gap-2 rounded-md bg-sunken px-2.5 py-1">
          <span className={cx('selectable min-w-0 flex-1 truncate text-[12px] text-ink', mono && 'font-mono')}>{v}</span>
          <button type="button" onClick={() => onChange(value.filter((x) => x !== v))} className="text-[12px] text-mute hover:text-bad">移除</button>
        </div>
      ))}
      <div className="flex gap-2">
        <TextInput value={draft} onChange={setDraft} onEnter={add} placeholder={placeholder} mono={mono} className="min-w-0 flex-1" />
        <Button onClick={add} disabled={!draft.trim()}>添加</Button>
      </div>
    </div>
  );
}

export function Notice({ tone, title, children, action }: { tone: Tone; title?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className={cx('flex items-start gap-3 rounded-lg px-3.5 py-2.5 text-[12.5px] leading-relaxed', TONE[tone])}>
      <div className="min-w-0 flex-1">{title && <div className="font-semibold">{title}</div>}{children && <div className="selectable opacity-90">{children}</div>}</div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-8 text-center">
      <div className="text-[14px] font-medium text-ink-soft">{title}</div>
      {children && <div className="mt-1.5 max-w-sm text-[12.5px] leading-relaxed text-mute">{children}</div>}
    </div>
  );
}

export function Loading() { return <div className="flex h-full min-h-[160px] items-center justify-center text-[12.5px] text-mute">读取中…</div>; }

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone }) {
  return (
    <div className="h-full rounded-lg border border-line bg-paper px-4 py-3">
      <div className="text-[12px] text-mute">{label}</div>
      <div className={cx('mt-1 text-[22px] font-semibold leading-tight tabular-nums', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ink')}>{value}</div>
      {sub && <div className="mt-1 text-[12px] text-mute">{sub}</div>}
    </div>
  );
}

export function Meter({ value, max }: { value: number; max: number }) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0;
  return <div className="h-[5px] w-full overflow-hidden rounded-full bg-sunken"><div className={cx('h-full rounded-full', ratio > 0.9 ? 'bg-bad' : ratio > 0.7 ? 'bg-warn' : 'bg-ink-soft')} style={{ width: `${Math.max(ratio * 100, value > 0 ? 2 : 0)}%` }} /></div>;
}

export function Dialog({ title, onClose, children, footer, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="no-drag fixed inset-0 z-40 flex items-center justify-center bg-black/35 p-8" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={cx('flex max-h-full w-full flex-col overflow-hidden rounded-xl border border-line bg-paper shadow-2xl', wide ? 'max-w-4xl' : 'max-w-lg')}>
        <header className="flex items-center gap-4 border-b border-line px-5 py-3.5">
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">{title}</h2>
          <button type="button" onClick={onClose} className="text-[12px] text-mute hover:text-ink">关闭</button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">{children}</div>
        {footer && <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

export function Page({ title, hint, actions, children, narrow }: { title: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode; narrow?: boolean }) {
  return (
    <div className="flex h-full flex-col">
      <header className="drag flex h-[52px] shrink-0 items-center gap-4 border-b border-line px-6">
        <div className="min-w-0 flex-1"><h1 className="truncate text-[15px] font-semibold text-ink">{title}</h1></div>
        {hint && <div className="hidden truncate text-[12px] text-mute lg:block">{hint}</div>}
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className={cx('mx-auto space-y-4 px-6 py-5', narrow ? 'max-w-3xl' : 'max-w-5xl')}>{children}</div>
      </div>
    </div>
  );
}

export interface Toast { id: number; tone: Tone; title: string; detail?: string }
const ToastContext = createContext<(t: Omit<Toast, 'id'>) => void>(() => {});
export const useToast = () => useContext(ToastContext);

export function Toasts({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = next.current++;
    setList((l) => [...l.slice(-3), { ...t, id }]);
    setTimeout(() => setList((l) => l.filter((x) => x.id !== id)), t.tone === 'bad' ? 12_000 : 6000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="no-drag pointer-events-none fixed right-5 top-[62px] z-50 flex w-[360px] flex-col gap-2">
        {list.map((t) => (
          <div key={t.id} className="pointer-events-auto flex items-start gap-2.5 rounded-lg border border-line bg-paper px-3.5 py-3 shadow-lg" onClick={() => setList((l) => l.filter((x) => x.id !== t.id))}>
            <span className="mt-[6px]"><Dot tone={t.tone} /></span>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-ink">{t.title}</div>
              {t.detail && <div className="selectable mt-0.5 break-words text-[12px] leading-relaxed text-ink-soft">{t.detail}</div>}
            </div>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
