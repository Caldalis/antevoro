import { useEffect, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { cx } from './format.ts';

// 基础零件。只有文字、线和留白，没有图标。尺寸都按 rem 写，跟着设置里的字号一起变。

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info';
export const SOFT: Record<Tone, string> = { neutral: 'bg-fill text-ink-soft', ok: 'bg-ok-soft text-ok', warn: 'bg-warn-soft text-warn', bad: 'bg-bad-soft text-bad', info: 'bg-info-soft text-info' };

export function Badge({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return <span title={title} className={cx('inline-flex h-5 items-center whitespace-nowrap rounded-md px-1.5 text-2xs font-medium', SOFT[tone])}>{children}</span>;
}

// 状态点：实心是"有"，空心是"没有"。live 时外面荡开一圈，表示这件事正在发生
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
  return <kbd className="rounded-[0.3rem] border border-line px-1 font-sans text-2xs leading-4 text-mute">{children}</kbd>;
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dangerSoft';
const VARIANT: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink enabled:hover:opacity-88',
  secondary: 'bg-fill text-ink enabled:hover:bg-press',
  ghost: 'text-mute enabled:hover:bg-hover enabled:hover:text-ink',
  danger: 'bg-danger text-white enabled:hover:opacity-88',
  dangerSoft: 'text-bad enabled:hover:bg-bad-soft',
};

// 处理中的按钮保持原来的宽度，字换成一个转圈：周围的东西不跳
export function Button({ variant = 'secondary', busy, small, className, children, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean; small?: boolean }) {
  return (
    <button type="button" {...rest} disabled={disabled || busy} aria-busy={busy || undefined}
      className={cx('no-drag relative inline-flex shrink-0 items-center justify-center whitespace-nowrap font-medium transition-[background-color,opacity,transform] duration-150 enabled:active:scale-[0.98]', !busy && 'disabled:opacity-40', small ? 'h-7 rounded-md px-2.5 text-xs' : 'h-8 rounded-lg px-3.5 text-sm', VARIANT[variant], className)}>
      <span className={cx('inline-flex items-center gap-1.5', busy && 'opacity-0')}>{children}</span>
      {busy && <span className="absolute inset-0 flex items-center justify-center"><Spinner /></span>}
    </button>
  );
}

// 文字里的动作：一条下划线，不占按钮的分量
export function TextButton({ onClick, children, className }: { onClick: () => void; children: ReactNode; className?: string }) {
  return <button type="button" onClick={onClick} className={cx('no-drag rounded-sm text-ink underline decoration-line-strong underline-offset-[3px] transition-[text-decoration-color,opacity] hover:decoration-ink active:opacity-75', className)}>{children}</button>;
}

export function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('text-xs font-medium text-mute', className)}>{children}</div>;
}

// 一组内容：标题在外面，内容在一张卡片里
export function Section({ title, hint, actions, children, flush }: { title?: ReactNode; hint?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
  return (
    <section>
      {(title || actions) && (
        <header className="mb-2 flex min-h-7 items-end gap-4 px-1">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-ink">{title}</h3>
            {hint && <p className="mt-0.5 text-xs leading-relaxed text-mute">{hint}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className={cx('rounded-xl border border-line bg-raise', !flush && 'px-4 py-3')}>{children}</div>
    </section>
  );
}

// 设置页里的一行：左边名字和说明，右边控件
export function Row({ label, hint, children, stack }: { label: ReactNode; hint?: ReactNode; children: ReactNode; stack?: boolean }) {
  return (
    <div className={cx('border-b border-line py-3 first:pt-0.5 last:border-b-0 last:pb-0.5', stack ? 'space-y-2.5' : 'flex items-center gap-6')}>
      <div className="min-w-0 flex-1">
        <div className="text-base text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-xs leading-relaxed text-mute">{hint}</div>}
      </div>
      <div className={stack ? '' : 'flex shrink-0 items-center gap-2'}>{children}</div>
    </div>
  );
}

export const FIELD = 'no-drag h-8 rounded-lg border border-transparent bg-fill px-2.5 text-sm text-ink transition-[background-color,border-color] duration-150 placeholder:text-faint enabled:hover:bg-press focus:border-ring focus:bg-paper focus:outline-none disabled:opacity-50';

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

export function Select<T extends string>({ value, onChange, options, className, disabled }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: string }>; className?: string; disabled?: boolean }) {
  return (
    <span className={cx('chevron relative inline-flex', className ?? 'w-56')}>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)} className={cx(FIELD, 'w-full appearance-none pr-7')}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </span>
  );
}

export function Toggle({ value, onChange, disabled }: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={value} disabled={disabled} onClick={() => onChange(!value)} className={cx('no-drag relative h-5 w-9 shrink-0 rounded-full transition-[background-color,opacity,transform] duration-200 enabled:hover:opacity-88 enabled:active:scale-[0.96] disabled:opacity-45', value ? 'bg-accent' : 'bg-line-strong')}>
      <span className={cx('absolute left-0.5 top-0.5 size-4 rounded-full shadow-sm transition-transform duration-200 ease-swift', value ? 'translate-x-4 bg-accent-ink' : 'bg-white')} />
    </button>
  );
}

// 几个里选一个，选项少、都要摆在眼前的时候用
export function Segmented<T extends string | number>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: ReactNode }> }) {
  return (
    <div role="radiogroup" className="no-drag inline-flex rounded-lg bg-fill p-0.5">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)} className={cx('h-7 rounded-md px-3 text-xs font-medium transition-[background-color,color,box-shadow,transform] duration-150 active:scale-[0.98]', value === o.value ? 'bg-thumb text-ink shadow-[0_1px_2px_rgb(0_0_0/0.14)]' : 'text-mute hover:bg-hover hover:text-ink')}>{o.label}</button>
      ))}
    </div>
  );
}

// 页面里的分栏：纯文字，当前那个下面一条线
export function Tabs<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: ReactNode; count?: number }> }) {
  return (
    <div role="tablist" className="no-drag flex h-full items-stretch gap-5">
      {options.map((o) => (
        <button key={o.value} type="button" role="tab" aria-selected={value === o.value} onClick={() => onChange(o.value)} className={cx('relative inline-flex items-center gap-1.5 text-sm font-medium transition-colors duration-150', value === o.value ? 'text-ink' : 'text-mute hover:text-ink')}>
          {o.label}
          {o.count !== undefined && <span className="text-xs font-normal tabular-nums text-mute">{o.count}</span>}
          <span className={cx('absolute inset-x-0 -bottom-px h-0.5 rounded-t-full transition-colors duration-150', value === o.value ? 'bg-ink' : 'bg-transparent')} />
        </button>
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
        <div key={v} className="flex items-center gap-2 rounded-lg bg-fill py-1.5 pl-3 pr-2">
          <span className={cx('selectable min-w-0 flex-1 truncate text-sm text-ink', mono && 'font-mono text-xs')}>{v}</span>
          <button type="button" onClick={() => onChange(value.filter((x) => x !== v))} className="rounded-md px-2 py-1 text-xs text-mute transition-[background-color,color,transform] hover:bg-bad-soft hover:text-bad active:scale-[0.97]">移除</button>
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
    <div className={cx('flex items-center gap-3 rounded-xl px-4 py-2.5 text-sm leading-relaxed', SOFT[tone])}>
      <div className="min-w-0 flex-1">{title && <div className="font-semibold">{title}</div>}{children && <div className="selectable opacity-90">{children}</div>}</div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex h-full min-h-56 animate-rise flex-col items-center justify-center px-8 text-center">
      <div className="text-md font-medium text-ink-soft">{title}</div>
      {children && <div className="mt-1.5 max-w-sm text-sm leading-relaxed text-mute">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

// 读取中：几条占位。读得快就不露面（晚 150 毫秒才淡入），免得闪一下
export function Loading() {
  return (
    <div aria-label="读取中" className="mx-auto w-full max-w-2xl animate-[fade_0.2s_ease-out_0.15s_both] space-y-3 px-8 py-8">
      <div className="skeleton h-4 w-1/3" /><div className="skeleton h-3 w-full" /><div className="skeleton h-3 w-5/6" /><div className="skeleton h-3 w-2/3" />
    </div>
  );
}

export function Stat({ label, value, sub, tone, interactive }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone; interactive?: boolean }) {
  return (
    <div className={cx('h-full rounded-xl border border-line bg-raise px-4 py-3.5', interactive && 'transition-[border-color,box-shadow] duration-150 group-hover:border-line-strong group-hover:shadow-[0_1px_2px_rgb(0_0_0/0.05)]')}>
      <div className="flex items-center gap-1 text-xs text-mute">
        <span className="min-w-0 flex-1">{label}</span>
        {interactive && <span aria-hidden="true" className="text-faint transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-hover:text-ink-soft">→</span>}
      </div>
      <div className={cx('mt-1 text-2xl font-semibold tabular-nums tracking-tight', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ink')}>{value}</div>
      {sub && <div className="mt-1 text-xs leading-relaxed text-mute">{sub}</div>}
    </div>
  );
}

export function Meter({ value, max }: { value: number; max: number }) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0;
  return <div className="h-1 w-full overflow-hidden rounded-full bg-fill"><div className={cx('h-full rounded-full transition-[width] duration-500 ease-swift', ratio > 0.9 ? 'bg-bad' : ratio > 0.7 ? 'bg-warn' : 'bg-ink-soft')} style={{ width: `${Math.max(ratio * 100, value > 0 ? 2 : 0)}%` }} /></div>;
}

// 页面顶上那一条：标题在左，分栏或操作跟在后面。整条可以拖动窗口
export function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <header className="drag flex h-12 shrink-0 items-center gap-6 border-b border-line px-6">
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
        <div className={cx('mx-auto animate-rise space-y-7 px-8 py-7', narrow ? 'max-w-3xl' : 'max-w-5xl')}>{children}</div>
      </div>
    </div>
  );
}
