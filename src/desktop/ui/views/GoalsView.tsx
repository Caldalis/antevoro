import { useState } from 'react';
import { call } from '../bridge.ts';
import { useQuery, useUnsaved } from '../hooks.ts';
import { Badge, Button, Empty, Label, ListInput, Loading, Notice, Page, Section, Select, TextInput } from '../components.tsx';
import { Dialog, useToast } from '../overlays.tsx';
import { CAPABILITIES, LEVELS, capabilityLabel, clock, cx, goalStateLabel, levelHelp, levelLabel, plainDetail } from '../format.ts';
import { useLang, useT } from '../i18n/index.ts';
import type { ActionResult, Capability, CeilingView, Goal, Level } from '../../api.ts';

const rank = (l: Level): number => LEVELS.indexOf(l);
type Draft = Partial<Record<Capability, Level>>;
type Report = (r: ActionResult, okTitle: string) => void;

const displayGoalStatement = (g: Goal, defaultText: string): string =>
  g.id === 'goal-help' && (g.statement === '帮助我' || g.statement === 'Help me') ? defaultText : g.statement;

export function GoalsView() {
  const q = useQuery('goals.list', null, ['inbox', 'wake']);
  const toast = useToast();
  const lang = useLang();
  const t = useT();
  const tg = t.goals;
  const [statement, setStatement] = useState('');
  const [adding, setAdding] = useState(false);
  const [showOld, setShowOld] = useState(false);
  const report: Report = (r, okTitle) => { toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? okTitle : r.queued ? t.common.queued : t.common.failed, detail: plainDetail(r.detail, lang) }); q.reload(); };
  const add = async () => {
    if (!statement.trim()) return;
    setAdding(true);
    try { report(await call('goals.add', { statement: statement.trim() }), tg.addedTitle); setStatement(''); } catch (e) { toast({ tone: 'bad', title: tg.addFailedTitle, detail: (e as Error).message }); }
    setAdding(false);
  };
  if (q.loading && !q.data) return <Loading />;
  const goals = q.data?.goals ?? [];
  const live = goals.filter((g) => g.state !== 'archived' && g.state !== 'done');
  const old = goals.filter((g) => g.state === 'archived' || g.state === 'done');
  const tops = live.filter((g) => g.kind === 'top');
  const smalls = live.filter((g) => g.kind === 'small');
  const orphans = smalls.filter((s) => !s.serves.some((id) => tops.some((tp) => tp.id === id)));

  return (
    <Page title={tg.title} hint={tg.hint}>
      <Section title={tg.addTitle} hint={tg.addHint}>
        <div className="flex gap-2">
          <TextInput value={statement} onChange={setStatement} onEnter={() => void add()} placeholder={tg.addPlaceholder} className="min-w-0 flex-1" />
          <Button variant="primary" busy={adding} disabled={!statement.trim()} onClick={() => void add()}>{tg.addBtn}</Button>
        </div>
      </Section>

      {!live.length && <Empty title={tg.emptyTitle}>{tg.emptyBody}</Empty>}
      {(tops.length > 0 || orphans.length > 0) && (
        <div className="space-y-3.5">
          {tops.map((tp) => <GoalCard key={tp.id} goal={tp} kids={smalls.filter((s) => s.serves.includes(tp.id))} ceiling={q.data?.ceiling ?? null} report={report} />)}
          {orphans.map((s) => <GoalCard key={s.id} goal={s} kids={[]} ceiling={q.data?.ceiling ?? null} report={report} />)}
        </div>
      )}

      {old.length > 0 && (
        <Section title={tg.finishedTitle(old.length)} actions={<Button small variant="ghost" onClick={() => setShowOld(!showOld)}>{showOld ? tg.collapse : tg.expand}</Button>} flush>
          {showOld
            ? old.map((g) => <div key={g.id} className="flex items-center gap-3 border-b border-line px-5 py-3 last:border-b-0"><Badge>{goalStateLabel(g.state, lang)}</Badge><span className="selectable min-w-0 flex-1 truncate text-sm text-ink-soft">{displayGoalStatement(g, tg.defaultHelpGoal)}</span><Tally goal={g} /></div>)
            : <div className="px-5 py-3 text-sm text-mute">{tg.finishedHint}</div>}
        </Section>
      )}
    </Page>
  );
}

function Tally({ goal }: { goal: Goal }) {
  const tg = useT().goals;
  const r = goal.record;
  return <span className="shrink-0 text-xs tabular-nums text-mute">{tg.tally(r.Y, r.N, r.E, r.undo)}</span>;
}

function GoalCard({ goal, kids, ceiling, report }: { goal: Goal; kids: Goal[]; ceiling: CeilingView | null; report: Report }) {
  const toast = useToast();
  const lang = useLang();
  const t = useT();
  const tg = t.goals;
  const [panel, setPanel] = useState<'authority' | 'history' | null>(null);
  const [archive, setArchive] = useState<Goal | null>(null);
  const [toggling, setToggling] = useState(false);
  const [draft, setDraft] = useState<Draft>({});
  const dirty = Object.keys(draft).length > 0;
  useUnsaved(dirty);

  const togglePause = async () => {
    const next = goal.state === 'paused' ? 'active' : 'paused';
    setToggling(true);
    try { report(await call('goals.patch', { goalId: goal.id, state: next, note: next === 'paused' ? tg.pauseNote : tg.resumeNote }), next === 'paused' ? tg.pausedTitle : tg.resumedTitle); } catch (e) { toast({ tone: 'bad', title: tg.updateFailedTitle, detail: (e as Error).message }); }
    setToggling(false);
  };

  const tab = (id: 'authority' | 'history', label: string) => (
    <button type="button" onClick={() => setPanel(panel === id ? null : id)} aria-expanded={panel === id} className={cx('no-drag h-7 rounded-lg px-2.5 text-xs font-medium transition-colors duration-150', panel === id ? 'bg-fill text-ink' : 'text-mute hover:bg-hover hover:text-ink active:bg-press')}>{label}</button>
  );

  return (
    <section className={cx('rounded-2xl border border-line bg-raise shadow-card', goal.state === 'paused' && 'opacity-80')}>
      <div className="px-5 pb-3.5 pt-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-mute">
          <Badge tone={goal.state === 'paused' ? 'warn' : 'neutral'}>{goal.kind === 'top' ? tg.topGoal : tg.subGoal} · {goalStateLabel(goal.state, lang)}</Badge>
          {goal.by === 'system' && <span>{t.common.defaultTag}</span>}
          <span className="ml-auto"><Tally goal={goal} /></span>
        </div>
        <div className="selectable mt-2 text-lg font-semibold leading-snug tracking-tight text-ink">{displayGoalStatement(goal, tg.defaultHelpGoal)}</div>
        <div className="-ml-2.5 mt-3 flex flex-wrap items-center gap-1">
          {tab('authority', dirty ? tg.tabAuthorityDirty : tg.tabAuthority)}
          {tab('history', tg.tabHistory(goal.history.length))}
          {goal.by !== 'system' && (
            <div className="-mr-2 ml-auto flex items-center gap-1">
              <Button small variant="ghost" busy={toggling} onClick={() => void togglePause()}>
                {goal.state === 'paused' ? tg.resume : tg.pause}
              </Button>
              <Button small variant="ghost" onClick={() => setArchive(goal)}>{tg.archive}</Button>
            </div>
          )}
        </div>
      </div>
      {panel === 'authority' && <Authority goal={goal} ceiling={ceiling} report={report} draft={draft} setDraft={setDraft} />}
      {panel === 'history' && (
        <div className="animate-fade border-t border-line px-5 py-3">
          {!goal.history.length && <div className="text-sm text-mute">{tg.noHistory}</div>}
          {[...goal.history].reverse().slice(0, 12).map((h, k) => <div key={k} className="selectable border-b border-line py-2 text-sm leading-relaxed text-ink-soft last:border-b-0"><span className="text-mute">{clock(h.ts, lang)} · {h.by === 'user' ? t.common.you : h.by === 'chief' ? t.common.assistant : t.common.system}</span>{lang === 'zh' ? '　' : ' — '}{h.why || JSON.stringify(h.patch)}</div>)}
        </div>
      )}
      {kids.length > 0 && (
        <div className="overflow-hidden rounded-b-2xl border-t border-line bg-paper/55">
          {kids.map((k) => (
            <div key={k.id} className="flex items-start gap-3 border-b border-line px-5 py-3 last:border-b-0">
              <span className="mt-0.5"><Badge tone={k.state === 'trial' ? 'warn' : 'neutral'}>{goalStateLabel(k.state, lang)}</Badge></span>
              <div className="min-w-0 flex-1">
                <div className="selectable text-sm font-medium text-ink">{k.statement}</div>
                {k.hypothesis && <div className="selectable mt-0.5 text-xs leading-relaxed text-mute">{tg.hypothesisPrefix(k.hypothesis, k.state === 'trial' && k.trialUntil ? clock(k.trialUntil, lang) : null)}</div>}
              </div>
              <span className="mt-0.5 hidden sm:inline"><Tally goal={k} /></span>
              <Button small variant="ghost" className="-mr-2" onClick={() => setArchive(k)}>{tg.archive}</Button>
            </div>
          ))}
        </div>
      )}
      {archive && <ArchiveDialog goal={archive} onClose={() => setArchive(null)} report={report} />}
    </section>
  );
}

function Authority({ goal, ceiling, report, draft, setDraft }: { goal: Goal; ceiling: CeilingView | null; report: Report; draft: Draft; setDraft: (fn: (d: Draft) => Draft) => void }) {
  const [saving, setSaving] = useState(false);
  const [scopeOf, setScopeOf] = useState<Capability | null>(null);
  const toast = useToast();
  const lang = useLang();
  const t = useT();
  const tg = t.goals;
  const dirty = Object.keys(draft).length > 0;

  const save = async (thenScope?: Capability) => {
    setSaving(true);
    try {
      const r = await call('goals.patch', { goalId: goal.id, authority: draft, note: tg.authorityNote });
      report(r, tg.authorityUpdated);
      setDraft(() => ({}));
      if (thenScope && (r.ok || r.queued)) setScopeOf(thenScope);
    } catch (e) { toast({ tone: 'bad', title: t.common.notSaved, detail: (e as Error).message }); }
    setSaving(false);
  };

  return (
    <div className="animate-fade border-t border-line px-5 py-4">
      <p className="text-xs leading-relaxed text-mute">{tg.authorityIntro}</p>
      {ceiling && <div className="mt-3"><Notice tone="warn">{tg.authorityCappedNotice(ceiling.level)}</Notice></div>}
      <div className="mt-2">
        {CAPABILITIES.map((cap) => {
          const own = goal.authority[cap] ?? 'L0';
          const value = draft[cap] ?? own;
          const capped = ceiling && rank(value) > rank(ceiling.level);
          const sep = lang === 'zh' ? '　' : ' · ';
          const options = LEVELS.filter((l) => cap !== 'payments_publishing' || l !== 'L4').map((l) => ({ value: l, label: `${l}${sep}${levelLabel(l, lang)}` }));
          return (
            <div key={cap} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line py-2.5 last:border-b-0">
              <div className="w-36 shrink-0 text-sm text-ink">{capabilityLabel(cap, lang)}</div>
              <Select value={value} options={options} className="w-52 shrink-0" onChange={(l) => setDraft((d) => { const n = { ...d }; if (l === own) delete n[cap]; else n[cap] = l; return n; })} />
              <div className={cx('min-w-44 flex-1 text-xs leading-relaxed', capped ? 'text-warn' : 'text-mute')}>{capped ? tg.authorityCappedRow(ceiling.level) : levelHelp(value, lang)}</div>
              {value === 'L4' && (
                own === 'L4'
                  ? <Button small variant="ghost" onClick={() => setScopeOf(cap)}>{goal.scopes?.[cap] ? tg.adjustScope : tg.setScope}</Button>
                  : <Button small variant="ghost" busy={saving} onClick={() => void save(cap)}>{tg.saveAndSetScope}</Button>
              )}
            </div>
          );
        })}
      </div>
      {dirty && (
        <div className="mt-3 flex animate-rise items-center gap-2">
          <span className="mr-auto text-xs text-warn">{Object.values(draft).includes('L4') ? tg.l4ScopeReminder : ''}</span>
          <Button onClick={() => setDraft(() => ({}))}>{t.common.discard}</Button>
          <Button variant="primary" busy={saving} onClick={() => void save()}>{tg.saveAuthority}</Button>
        </div>
      )}
      {scopeOf && <ScopeDialog goal={goal} capability={scopeOf} onClose={() => setScopeOf(null)} report={report} />}
    </div>
  );
}

function ScopeDialog({ goal, capability, onClose, report }: { goal: Goal; capability: Capability; onClose: () => void; report: Report }) {
  const lang = useLang();
  const t = useT();
  const tg = t.goals;
  const sd = tg.scopeDialog;
  const cur = goal.scopes?.[capability];
  const [paths, setPaths] = useState(cur?.paths ?? []);
  const [branches, setBranches] = useState(cur?.branches ?? []);
  const [commands, setCommands] = useState(cur?.commands ?? []);
  const [repos, setRepos] = useState(cur?.repos ?? []);
  const [note, setNote] = useState(cur?.note ?? '');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const save = async () => {
    setBusy(true);
    try { report(await call('goals.patch', { goalId: goal.id, scope: { capability, scope: { paths, branches, commands, repos, note } }, note: tg.scopeNote }), tg.scopeUpdated); onClose(); } catch (e) { toast({ tone: 'bad', title: t.common.notSaved, detail: (e as Error).message }); }
    setBusy(false);
  };
  const field = (label: string, hint: string, value: string[], set: (v: string[]) => void, placeholder: string) => (
    <div className="mb-5"><div className="text-sm font-medium text-ink">{label}</div><div className="mb-2 text-xs text-mute">{hint}</div><ListInput value={value} onChange={set} placeholder={placeholder} mono /></div>
  );
  return (
    <Dialog title={sd.title(capabilityLabel(capability, lang))} onClose={onClose} footer={<><Button onClick={onClose}>{t.common.cancel}</Button><Button variant="primary" busy={busy} onClick={() => void save()}>{sd.saveBtn}</Button></>}>
      <p className="mb-5 text-sm leading-relaxed text-ink-soft">{sd.intro}</p>
      {field(sd.pathsLabel, sd.pathsHint, paths, setPaths, 'docs/**')}
      {field(sd.branchesLabel, sd.branchesHint, branches, setBranches, 'work/*')}
      {field(sd.commandsLabel, sd.commandsHint, commands, setCommands, 'pnpm test')}
      {field(sd.reposLabel, sd.reposHint, repos, setRepos, sd.reposPlaceholder)}
      <div className="text-sm font-medium text-ink">{sd.noteLabel}</div>
      <TextInput value={note} onChange={setNote} className="mt-2 w-full" placeholder={sd.notePlaceholder} />
    </Dialog>
  );
}

function ArchiveDialog({ goal, onClose, report }: { goal: Goal; onClose: () => void; report: Report }) {
  const t = useT();
  const tg = t.goals;
  const ad = tg.archiveDialog;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const run = async () => {
    setBusy(true);
    try { report(await call('goals.patch', { goalId: goal.id, state: 'archived', note: note.trim() }), ad.doneTitle); onClose(); } catch (e) { toast({ tone: 'bad', title: ad.failedTitle, detail: (e as Error).message }); }
    setBusy(false);
  };
  return (
    <Dialog title={ad.title} onClose={onClose} footer={<><Button onClick={onClose}>{t.common.cancel}</Button><Button variant="danger" busy={busy} onClick={() => void run()}>{ad.confirm}</Button></>}>
      <p className="selectable text-base font-medium leading-relaxed text-ink">{displayGoalStatement(goal, tg.defaultHelpGoal)}</p>
      <p className="mt-2 text-sm leading-relaxed text-ink-soft">{ad.body}</p>
      <Label className="mt-4">{ad.whyLabel}</Label>
      <TextInput value={note} onChange={setNote} onEnter={() => void run()} className="mt-1.5 w-full" autoFocus />
    </Dialog>
  );
}
