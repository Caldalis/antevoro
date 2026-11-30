import { useState } from 'react';
import { call } from '../../bridge.ts';
import { Button, Loading, Notice, Section } from '../../components.tsx';
import { Dialog, useToast } from '../../overlays.tsx';
import { cx } from '../../format.ts';
import { useGuardDraft } from './common.tsx';
import { BYPASS_RISKS, TASK_ACCESS_HELP, TASK_ACCESS_RISKS, TRUST_HELP, TRUST_LABEL } from '../../../../shared/trust.ts';
import type { TrustMode } from '../../../../shared/types.ts';

// 权限模式：自动 / 全部放开 / 落地不问。落地不问要先过一个说明风险的弹窗，勾选后才能开

const MODES: TrustMode[] = ['auto', 'open', 'bypass'];

export function TrustSettings() {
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
      const r = await call('guard.set', { values: { trustMode: mode }, note: '在桌面端设置' });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? `权限模式已设为${TRUST_LABEL[mode]}` : r.queued ? '已排队' : '没有生效', detail: r.ok ? undefined : r.detail });
    } catch (e) { toast({ tone: 'bad', title: '没有生效', detail: (e as Error).message }); }
    setBusy(false);
    setConfirm(false);
    setUnderstood(false);
    g.reload();
  };
  const applyTask = async (mode: 'default' | 'open') => {
    setBusy(true);
    try {
      const r = await call('guard.set', { values: { userTaskAccess: mode }, note: '在桌面端设置' });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? (mode === 'open' ? '用户任务不设限已开启' : '用户任务不设限已关闭') : r.queued ? '已排队' : '没有生效', detail: r.ok ? undefined : r.detail });
    } catch (e) { toast({ tone: 'bad', title: '没有生效', detail: (e as Error).message }); }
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
      <Section title="权限模式" hint="决定动作落地前要不要你点头。三档都受执行范围（允许的网站和应用）、对手复核和紧急停止管着。">
        {current === 'bypass' && <div className="mb-3"><Notice tone="bad" title="现在是落地不问" action={<Button small busy={busy} onClick={() => void apply('auto')}>改回自动</Button>}>会碰世界的动作不等你点头就落地，每一次都会通知你。</Notice></div>}
        {current === 'open' && ceiling && <div className="mb-3"><Notice tone="warn" title="权限上限暂停着">你设的上限 {ceiling} 现在不生效，切回自动后恢复。</Notice></div>}
        <div role="radiogroup" aria-label="权限模式" className="space-y-2">
          {MODES.map((m) => {
            const on = m === current;
            return (
              <button key={m} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => pick(m)} className={cx('no-drag flex w-full items-start gap-3 rounded-xl border px-4 py-3 text-left transition-colors duration-150 disabled:opacity-60', on ? 'border-line-strong bg-fill' : 'border-line hover:bg-hover')}>
                <span aria-hidden="true" className={cx('mt-1.5 size-2 shrink-0 rounded-full', on ? 'bg-accent' : 'border border-line-strong')} />
                <span className="min-w-0 flex-1">
                  <span className={cx('block text-sm font-medium', m === 'bypass' ? 'text-bad' : 'text-ink')}>{TRUST_LABEL[m]}{m === 'bypass' ? '（不建议开启）' : m === 'auto' ? '（默认）' : ''}</span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-mute">{TRUST_HELP[m]}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Section>
      <Section title="用户任务不设限" hint="只管你主动发起的任务；项目自己醒来做的事保持默认权限。">
        {current === 'bypass' && <div className="mb-3"><Notice tone="warn" title="落地不问已经放开了所有手">权限模式是落地不问时，这个开关不起作用：心智本来就能派不设限的手。</Notice></div>}
        <div className="flex items-start gap-3 rounded-xl border border-line px-4 py-3">
          <span className="min-w-0 flex-1">
            <span className={cx('block text-sm font-medium', taskOpen ? 'text-bad' : 'text-ink')}>{taskOpen ? '已开启' : '已关闭（默认）'}</span>
            <span className="mt-0.5 block text-xs leading-relaxed text-mute">{TASK_ACCESS_HELP}</span>
          </span>
          <Button small variant={taskOpen ? 'secondary' : 'danger'} busy={busy} onClick={onTask}>{taskOpen ? '关闭' : '开启'}</Button>
        </div>
      </Section>
      {taskConfirm && (
        <Dialog
          title="开启「用户任务不设限」？"
          onClose={() => { if (!busy) setTaskConfirm(false); }}
          footer={<><Button onClick={() => setTaskConfirm(false)}>不开启</Button><Button variant="danger" disabled={!taskUnderstood} busy={busy} onClick={() => void applyTask('open')}>我了解风险，仍然开启</Button></>}
        >
          <div className="space-y-3 text-sm leading-relaxed text-ink-soft">
            <p className="font-medium text-ink">{TASK_ACCESS_HELP}</p>
            <ul className="list-disc space-y-1.5 pl-5">{TASK_ACCESS_RISKS.map((r) => <li key={r}>{r}</li>)}</ul>
            <label className="flex items-start gap-2 pt-1 text-ink"><input type="checkbox" checked={taskUnderstood} onChange={(e) => setTaskUnderstood(e.target.checked)} className="mt-1" />我明白不设限的手没有沙箱，出了事要靠紧急停止收拾</label>
          </div>
        </Dialog>
      )}
      {confirm && (
        <Dialog
          title="开启「落地不问」？"
          onClose={() => { if (!busy) setConfirm(false); }}
          footer={<><Button onClick={() => setConfirm(false)}>不开启</Button><Button variant="danger" disabled={!understood} busy={busy} onClick={() => void apply('bypass')}>我了解风险，仍然开启</Button></>}
        >
          <div className="space-y-3 text-sm leading-relaxed text-ink-soft">
            <p className="font-medium text-ink">{TRUST_HELP.bypass}</p>
            <ul className="list-disc space-y-1.5 pl-5">{BYPASS_RISKS.map((r) => <li key={r}>{r}</li>)}</ul>
            <label className="flex items-start gap-2 pt-1 text-ink"><input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} className="mt-1" />我明白它会在没有我点头的情况下执行动作，出了事要靠撤销和紧急停止收拾</label>
          </div>
        </Dialog>
      )}
    </>
  );
}
