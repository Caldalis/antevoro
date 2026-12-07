import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { cx } from './format.ts';
import { useT } from './i18n/index.ts';
import { IconAlert, IconCheck, IconCheckCircle, IconChevronDown, IconClose, IconInfo } from './icons.tsx';

// 基础控件。尺寸按 rem 写以跟随字号偏好，布局骨架栏则用 px 避免大字号挤压内容区。

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info';
export const SOFT: Record<Tone, string> = { neutral: 'bg-fill text-ink-soft', ok: 'bg-ok-soft text-ok', warn: 'bg-warn-soft text-warn', bad: 'bg-bad-soft text-bad', info: 'bg-info-soft text-info' };

export function Badge({ tone = 'neutral', children, title, className }: { tone?: Tone; children: ReactNode; title?: string; className?: string }) {
  return <span title={title} className={cx('inline-flex h-5 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-2xs font-medium', SOFT[tone], className)}>{children}</span>;
}

const DOT = { neutral: 'bg-faint', ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad', info: 'bg-info', brand: 'bg-brand' };
export function Dot({ tone = 'neutral', hollow, live }: { tone?: keyof typeof DOT; hollow?: boolean; live?: boolean }) {
  if (hollow) return <span className="inline-block size-[0.4375rem] shrink-0 rounded-full shadow-[inset_0_0_0_1.5px_var(--faint)]" />;
  return (
    <span className={cx('relative inline-block size-[0.4375rem] shrink-0 rounded-full', DOT[tone])}>
      {live && <span className={cx('absolute inset-0 animate-ring rounded-full', DOT[tone])} />}
    </span>
  );
}

export function Spinner() {
  return <span className="inline-block size-3.5 animate-turn rounded-full border-[1.5px] border-current border-t-transparent opacity-70" />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-flex min-w-[1.125rem] items-center justify-center rounded-[0.3rem] border border-line bg-paper/70 px-1 font-sans text-2xs leading-4 text-mute">{children}</kbd>;
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dangerSoft';
const VARIANT: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink shadow-xs enabled:hover:opacity-90',
  secondary: 'border border-line bg-fill/80 text-ink enabled:hover:border-line-strong enabled:hover:bg-press',
  ghost: 'text-mute enabled:hover:bg-hover enabled:hover:text-ink',
  danger: 'bg-danger text-white shadow-xs enabled:hover:opacity-90',
  dangerSoft: 'text-bad enabled:hover:bg-bad-soft',
};

// 处理中的按钮保持原宽度，字换成转圈避免布局跳动
export function Button({ variant = 'secondary', busy, small, className, children, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean; small?: boolean }) {
  return (
    <button type="button" {...rest} disabled={disabled || busy} aria-busy={busy || undefined}
      className={cx('no-drag relative inline-flex shrink-0 items-center justify-center whitespace-nowrap font-medium transition-[background-color,border-color,color,opacity,transform] duration-150 enabled:active:scale-[0.98]', !busy && 'disabled:opacity-40', small ? 'h-7 rounded-lg px-2.5 text-xs' : 'h-8 rounded-lg px-3.5 text-sm', VARIANT[variant], className)}>
      <span className={cx('inline-flex items-center gap-1.5', busy && 'opacity-0')}>{children}</span>
      {busy && <span className="absolute inset-0 flex items-center justify-center"><Spinner /></span>}
    </button>
  );
}

export function TextButton({ onClick, children, className }: { onClick: () => void; children: ReactNode; className?: string }) {
  return <button type="button" onClick={onClick} className={cx('no-drag rounded-sm text-ink underline decoration-line-strong underline-offset-[3px] transition-[text-decoration-color,opacity] hover:decoration-ink active:opacity-75', className)}>{children}</button>;
}

export function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('text-xs font-medium text-mute', className)}>{children}</div>;
}

export function Section({ title, hint, actions, children, flush }: { title?: ReactNode; hint?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
  return (
    <section>
      {(title || actions) && (
        <header className="mb-2.5 flex min-h-7 items-end gap-4 px-1">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-ink">{title}</h3>
            {hint && <p className="mt-0.5 text-xs leading-relaxed text-mute">{hint}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className={cx('rounded-2xl border border-line bg-raise shadow-card', !flush && 'px-5 py-3.5')}>{children}</div>
    </section>
  );
}

export function Row({ label, hint, children, stack }: { label: ReactNode; hint?: ReactNode; children: ReactNode; stack?: boolean }) {
  return (
    <div className={cx('border-b border-line py-3.5 first:pt-0.5 last:border-b-0 last:pb-0.5', stack ? 'space-y-2.5' : 'flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5')}>
      <div className="min-w-44 flex-1">
        <div className="text-base text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-xs leading-relaxed text-mute">{hint}</div>}
      </div>
      <div className={stack ? '' : 'flex max-w-full shrink-0 items-center gap-2'}>{children}</div>
    </div>
  );
}

export const FIELD = 'no-drag h-8 rounded-lg border border-transparent bg-fill px-2.5 text-sm text-ink transition-[background-color,border-color,box-shadow] duration-150 placeholder:text-faint enabled:hover:bg-press focus:border-ring focus:bg-raise focus:shadow-xs focus:outline-none disabled:opacity-50';

export function TextInput({ value, onChange, onEnter, className, mono, inputRef, ...rest }: { value: string; onChange: (v: string) => void; onEnter?: () => void; mono?: boolean; className?: string; placeholder?: string; type?: string; disabled?: boolean; autoFocus?: boolean; inputRef?: Ref<HTMLInputElement> }) {
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && onEnter) onEnter(); };
  return <input ref={inputRef} {...rest} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onKey} spellCheck={false} className={cx(FIELD, mono && 'font-mono text-xs', className ?? 'w-56')} />;
}

export function NumberInput({ value, onChange, min, max, step, className }: { value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number; className?: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => { const n = Number(text); if (text.trim() !== '' && Number.isFinite(n)) onChange(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n))); else setText(String(value)); };
  return <input value={text} inputMode="decimal" step={step} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} className={cx(FIELD, 'text-right tabular-nums', className ?? 'w-24')} />;
}

// 自定义下拉列表：跟随深浅色、字体和字号，通过 portal 挂载避免被圆角卡片裁切
export function Select<T extends string>({ value, onChange, options, className, disabled }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: string }>; className?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; up: boolean } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const selectedIdx = Math.max(0, options.findIndex((o) => o.value === value));
  const current = options[selectedIdx];

  useLayoutEffect(() => {
    if (!open || !trigger.current) return;
    const place = () => {
      const r = trigger.current?.getBoundingClientRect();
      if (!r) return;
      const est = Math.min(280, options.length * 34 + 10);
      const up = window.innerHeight - r.bottom < est && r.top > est;
      const width = Math.max(r.width, 136);
      const left = Math.min(r.left, Math.max(8, window.innerWidth - width - 8));
      setPos({ top: up ? r.top - 4 : r.bottom + 4, left, width, up });
    };
    place();
    const closeOnScroll = (e: Event) => {
      if (menu.current && e.target instanceof Node && menu.current.contains(e.target)) return;
      setOpen(false);
    };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', closeOnScroll, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', closeOnScroll, true); };
  }, [open, options.length]);

  useEffect(() => {
    if (open) setActive(selectedIdx);
  }, [open, selectedIdx]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!trigger.current?.contains(t) && !menu.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); trigger.current?.focus(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => (i + 1) % options.length); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => (i - 1 + options.length) % options.length); }
      else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
      else if (e.key === 'End') { e.preventDefault(); setActive(options.length - 1); }
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const pick = options[active];
        if (pick) onChange(pick.value);
        setOpen(false);
        trigger.current?.focus();
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true); };
  }, [open, active, options, onChange]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={cx(FIELD, 'inline-flex items-center justify-between gap-2 text-left', open && 'border-ring bg-raise shadow-xs', className ?? 'w-56')}
      >
        <span className="min-w-0 flex-1 truncate">{current?.label ?? value}</span>
        <IconChevronDown size={13} className={cx('shrink-0 text-mute transition-transform duration-150', open && 'rotate-180 text-ink')} />
      </button>
      {open && pos && createPortal(
        <div
          ref={menu}
          role="listbox"
          style={{ left: pos.left, width: pos.width, ...(pos.up ? { bottom: window.innerHeight - pos.top } : { top: pos.top }) }}
          className="no-drag fixed z-50 max-h-72 animate-pop overflow-auto rounded-xl border border-line bg-raise p-1 shadow-float"
        >
          {options.map((o, idx) => {
            const chosen = o.value === value;
            return (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={chosen}
                onMouseEnter={() => setActive(idx)}
                onClick={() => { onChange(o.value); setOpen(false); trigger.current?.focus(); }}
                className={cx('flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors duration-100', idx === active ? 'bg-fill text-ink' : 'text-ink-soft', chosen && 'font-medium text-ink')}
              >
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
                {chosen && <IconCheck size={13} className="shrink-0 text-accent" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}

export function Toggle({ value, onChange, disabled }: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={value} disabled={disabled} onClick={() => onChange(!value)} className={cx('no-drag relative h-5 w-9 shrink-0 rounded-full transition-[background-color,opacity,transform] duration-200 enabled:hover:opacity-88 enabled:active:scale-[0.96] disabled:opacity-45', value ? 'bg-accent' : 'bg-line-strong')}>
      <span className={cx('absolute left-0.5 top-0.5 size-4 rounded-full shadow-xs transition-transform duration-200 ease-swift', value ? 'translate-x-4 bg-accent-ink' : 'bg-white')} />
    </button>
  );
}

export function Segmented<T extends string | number>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: ReactNode }> }) {
  return (
    <div role="radiogroup" className="no-drag inline-flex rounded-lg bg-fill p-0.5">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)} className={cx('h-7 rounded-[0.42rem] px-3 text-xs font-medium transition-[background-color,color,box-shadow,transform] duration-150 active:scale-[0.98]', value === o.value ? 'bg-thumb text-ink shadow-xs' : 'text-mute hover:bg-hover hover:text-ink')}>{o.label}</button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: ReactNode; count?: number }> }) {
  return (
    <div role="tablist" className="no-drag flex h-full items-stretch gap-5">
      {options.map((o) => (
        <button key={o.value} type="button" role="tab" aria-selected={value === o.value} onClick={() => onChange(o.value)} className={cx('relative inline-flex items-center gap-1.5 text-sm font-medium transition-colors duration-150', value === o.value ? 'text-ink' : 'text-mute hover:text-ink')}>
          {o.label}
          {o.count !== undefined && <span className={cx('rounded-full px-1.5 text-2xs font-medium tabular-nums leading-4', value === o.value ? 'bg-fill text-ink' : 'text-mute')}>{o.count}</span>}
          <span className={cx('absolute inset-x-0 -bottom-px h-0.5 rounded-t-full transition-colors duration-150', value === o.value ? 'bg-ink' : 'bg-transparent')} />
        </button>
      ))}
    </div>
  );
}

export function ListInput({ value, onChange, placeholder, mono, onPick, pickLabel }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; mono?: boolean; onPick?: () => Promise<string | null>; pickLabel?: string }) {
  const c = useT().common;
  const [draft, setDraft] = useState('');
  const [picking, setPicking] = useState(false);
  const add = (raw = draft) => { const t = raw.trim(); if (t && !value.includes(t)) onChange([...value, t]); if (raw === draft) setDraft(''); };
  const pick = async () => {
    if (!onPick || picking) return;
    setPicking(true);
    try { const chosen = await onPick(); if (chosen) add(chosen); } finally { setPicking(false); }
  };
  return (
    <div className="space-y-1.5">
      {value.map((v) => (
        <div key={v} className="group flex items-center gap-2 rounded-lg bg-fill/80 py-1.5 pl-3 pr-1.5 transition-colors hover:bg-fill">
          <span className={cx('selectable min-w-0 flex-1 truncate text-sm text-ink', mono && 'font-mono text-xs')}>{v}</span>
          <button type="button" aria-label={c.removeItem(v)} title={c.remove} onClick={() => onChange(value.filter((x) => x !== v))} className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-faint transition-[background-color,color,transform] hover:bg-bad-soft hover:text-bad active:scale-[0.95]">
            <IconClose size={12} />
          </button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2 pt-0.5">
        <TextInput value={draft} onChange={setDraft} onEnter={() => add()} placeholder={placeholder} mono={mono} className="min-w-44 flex-1" />
        <Button onClick={() => add()} disabled={!draft.trim()}>{c.add}</Button>
        {onPick && <Button busy={picking} onClick={() => void pick()}>{pickLabel ?? c.chooseFolder}</Button>}
      </div>
    </div>
  );
}

const NOTICE_ICON: Record<Tone, typeof IconInfo> = { neutral: IconInfo, info: IconInfo, ok: IconCheckCircle, warn: IconAlert, bad: IconAlert };
export function Notice({ tone, title, children, action }: { tone: Tone; title?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  const Icon = NOTICE_ICON[tone];
  return (
    <div className={cx('flex items-start gap-2.5 rounded-xl px-4 py-3 text-sm leading-relaxed', SOFT[tone])}>
      <Icon size={15} className="mt-[0.2rem] shrink-0 opacity-85" />
      <div className="min-w-0 flex-1">{title && <div className="font-semibold">{title}</div>}{children && <div className="selectable opacity-90">{children}</div>}</div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

export function Empty({ title, children, action, icon }: { title: string; children?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex h-full min-h-56 animate-rise flex-col items-center justify-center px-8 text-center">
      {icon && <div className="mb-3 flex size-10 items-center justify-center rounded-2xl bg-fill text-mute">{icon}</div>}
      <div className="text-md font-medium text-ink-soft">{title}</div>
      {children && <div className="mt-1.5 max-w-sm text-sm leading-relaxed text-mute">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Loading() {
  const c = useT().common;
  return (
    <div aria-label={c.loading} className="mx-auto w-full max-w-2xl animate-[fade_0.2s_ease-out_0.15s_both] space-y-3 px-8 py-8">
      <div className="skeleton h-4 w-1/3" /><div className="skeleton h-3 w-full" /><div className="skeleton h-3 w-5/6" /><div className="skeleton h-3 w-2/3" />
    </div>
  );
}

export function Stat({ label, value, sub, tone, interactive, title }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone; interactive?: boolean; title?: string }) {
  return (
    <div title={title} className={cx('flex h-full flex-col rounded-2xl border border-line bg-raise px-4 py-3.5 shadow-card', interactive && 'transition-[border-color,box-shadow,transform] duration-150 group-hover:-translate-y-px group-hover:border-line-strong group-hover:shadow-float')}>
      <div className="flex items-center gap-1.5 text-xs text-mute">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {interactive && <span aria-hidden="true" className="text-faint transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-hover:text-ink-soft">→</span>}
      </div>
      <div className={cx('mt-1.5 text-2xl font-semibold tabular-nums tracking-tight', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ink')}>{value}</div>
      {sub && <div className="mt-auto pt-1.5 text-xs leading-relaxed text-mute">{sub}</div>}
    </div>
  );
}

export function Meter({ value, max }: { value: number; max: number }) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0;
  return <div className="h-1.5 w-full overflow-hidden rounded-full bg-fill"><div className={cx('h-full rounded-full transition-[width] duration-500 ease-swift', ratio > 0.9 ? 'bg-bad' : ratio > 0.7 ? 'bg-warn' : 'bg-ink-soft')} style={{ width: `${Math.max(ratio * 100, value > 0 ? 2 : 0)}%` }} /></div>;
}

export function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <header className="drag flex h-12 shrink-0 items-center gap-5 border-b border-line bg-paper/85 px-6 backdrop-blur-xs">
      <h1 className="shrink-0 text-md font-semibold tracking-tight text-ink">{title}</h1>
      {children}
    </header>
  );
}

export function Page({ title, hint, actions, children, narrow }: { title: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode; narrow?: boolean }) {
  return (
    <div className="flex h-full flex-col">
      <PageHeader title={title}>
        <div className="min-w-0 flex-1 truncate text-xs text-mute">{hint}</div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className={cx('mx-auto animate-rise space-y-6 px-7 py-6', narrow ? 'max-w-3xl' : 'max-w-5xl')}>{children}</div>
      </div>
    </div>
  );
}
