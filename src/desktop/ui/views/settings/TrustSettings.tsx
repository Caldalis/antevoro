import { useState } from 'react';
import { call } from '../../bridge.ts';
import { Button, Loading, Notice, Section } from '../../components.tsx';
import { Dialog, useToast } from '../../overlays.tsx';
import { cx } from '../../format.ts';
import { useLang, useT } from '../../i18n/index.ts';
import { useGuardDraft } from './common.tsx';
import { trustCopy } from '../../../../shared/trust.ts';
import type { TrustMode } from '../../../../shared/types.ts';

const MODES: TrustMode[] = ['auto', 'open', 'bypass'];

export function TrustSettings() {
  const lang = useLang();
  const t = useT();
  const tt = t.trust;
  const copy = trustCopy(lang);
  const g = useGuardDraft();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [taskConfirm, setTaskConfirm] = useState(false);
  const [taskUnderstood, setTaskUnderstood] = useState(false);
  if (g.loading || !g.values) return <Loading />;
  const current = g.values.trustMode;
  const ceiling = g.values.authorityCeiling;
  const taskOpen = g.values.userTaskAccess === 'open';

  const apply = async (mode: TrustMode) => {
    setBusy(true);
    try {
      const r = await call('guard.set', { values: { trustMode: mode }, note: tt.setNote });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? tt.modeToast(copy.label[mode]) : r.queued ? t.common.queued : t.common.notApplied, detail: r.ok ? undefined : r.detail });
    } catch (e) { toast({ tone: 'bad', title: t.common.notApplied, detail: (e as Error).message }); }
    setBusy(false);
    setConfirm(false);
    setUnderstood(false);
    g.reload();
  };
  const applyTask = async (mode: 'default' | 'open') => {
    setBusy(true);
    try {
      const r = await call('guard.set', { values: { userTaskAccess: mode }, note: tt.setNote });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? (mode === 'open' ? tt.taskOnToast : tt.taskOffToast) : r.queued ? t.common.queued : t.common.notApplied, detail: r.ok ? undefined : r.detail });
    } catch (e) { toast({ tone: 'bad', title: t.common.notApplied, detail: (e as Error).message }); }
    setBusy(false);
    setTaskConfirm(false);
    setTaskUnderstood(false);
    g.reload();
  };
  const onTask = () => {
    if (busy) return;
    if (taskOpen) void applyTask('default');
    else { setTaskUnderstood(false); setTaskConfirm(true); }
  };
  const pick = (m: TrustMode) => {
    if (m === current || busy) return;
    if (m === 'bypass') { setUnderstood(false); setConfirm(true); } else void apply(m);
  };

  return (
    <>
      <Section title={tt.title} hint={tt.hint}>
        {current === 'bypass' && <div className="mb-3"><Notice tone="bad" title={tt.bypassBannerTitle} action={<Button small busy={busy} onClick={() => void apply('auto')}>{tt.bypassBannerAction}</Button>}>{tt.bypassBannerBody}</Notice></div>}
        {current === 'open' && ceiling && <div className="mb-3"><Notice tone="warn" title={tt.openCeilingTitle}>{tt.openCeilingBody(ceiling)}</Notice></div>}
        <div role="radiogroup" aria-label={tt.title} className="space-y-2">
          {MODES.map((m) => {
            const on = m === current;
            return (
              <button key={m} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => pick(m)} className={cx('no-drag flex w-full items-start gap-3 rounded-xl border px-4 py-3 text-left transition-colors duration-150 disabled:opacity-60', on ? 'border-line-strong bg-fill' : 'border-line hover:bg-hover')}>
                <span aria-hidden="true" className={cx('mt-1.5 size-2 shrink-0 rounded-full', on ? 'bg-accent' : 'border border-line-strong')} />
                <span className="min-w-0 flex-1">
                  <span className={cx('block text-sm font-medium', m === 'bypass' ? 'text-bad' : 'text-ink')}>{copy.label[m]}{m === 'bypass' ? tt.notRecommended : m === 'auto' ? tt.defaultSuffix : ''}</span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-mute">{copy.help[m]}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Section>
      <Section title={tt.taskTitle} hint={tt.taskHint}>
        {current === 'bypass' && <div className="mb-3"><Notice tone="warn" title={tt.bypassOverridesTitle}>{tt.bypassOverridesBody}</Notice></div>}
        <div className="flex items-start gap-3 rounded-xl border border-line px-4 py-3">
          <span className="min-w-0 flex-1">
            <span className={cx('block text-sm font-medium', taskOpen ? 'text-bad' : 'text-ink')}>{taskOpen ? tt.taskOn : tt.taskOff}</span>
            <span className="mt-0.5 block text-xs leading-relaxed text-mute">{copy.taskAccessHelp}</span>
          </span>
          <Button small variant={taskOpen ? 'secondary' : 'danger'} busy={busy} onClick={onTask}>{taskOpen ? tt.turnOff : tt.turnOn}</Button>
        </div>
      </Section>
      {taskConfirm && (
        <Dialog
          title={tt.taskDialogTitle}
          onClose={() => { if (!busy) setTaskConfirm(false); }}
          footer={<><Button onClick={() => setTaskConfirm(false)}>{tt.dontEnable}</Button><Button variant="danger" disabled={!taskUnderstood} busy={busy} onClick={() => void applyTask('open')}>{tt.enableAnyway}</Button></>}
        >
          <div className="space-y-3 text-sm leading-relaxed text-ink-soft">
            <p className="font-medium text-ink">{copy.taskAccessHelp}</p>
            <ul className="list-disc space-y-1.5 pl-5">{copy.taskAccessRisks.map((r) => <li key={r}>{r}</li>)}</ul>
            <label className="flex items-start gap-2 pt-1 text-ink"><input type="checkbox" checked={taskUnderstood} onChange={(e) => setTaskUnderstood(e.target.checked)} className="mt-1" />{tt.taskDialogCheck}</label>
          </div>
        </Dialog>
      )}
      {confirm && (
        <Dialog
          title={tt.bypassDialogTitle}
          onClose={() => { if (!busy) setConfirm(false); }}
          footer={<><Button onClick={() => setConfirm(false)}>{tt.dontEnable}</Button><Button variant="danger" disabled={!understood} busy={busy} onClick={() => void apply('bypass')}>{tt.enableAnyway}</Button></>}
        >
          <div className="space-y-3 text-sm leading-relaxed text-ink-soft">
            <p className="font-medium text-ink">{copy.help.bypass}</p>
            <ul className="list-disc space-y-1.5 pl-5">{copy.bypassRisks.map((r) => <li key={r}>{r}</li>)}</ul>
            <label className="flex items-start gap-2 pt-1 text-ink"><input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} className="mt-1" />{tt.bypassDialogCheck}</label>
          </div>
        </Dialog>
      )}
    </>
  );
}
