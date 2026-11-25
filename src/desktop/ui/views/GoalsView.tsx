import { useState } from 'react';
import { call } from '../bridge.ts';
import { useQuery, useUnsaved } from '../hooks.ts';
import { Badge, Button, Empty, Label, ListInput, Loading, Notice, Page, Section, Select, TextInput } from '../components.tsx';
import { Dialog, useToast } from '../overlays.tsx';
import { CAPABILITIES, CAPABILITY_LABEL, GOAL_STATE_LABEL, LEVELS, LEVEL_HELP, LEVEL_LABEL, clock, cx, plainDetail } from '../format.ts';
import { IconPause, IconPlay, IconTarget } from '../icons.tsx';
import type { ActionResult, Capability, CeilingView, Goal, Level } from '../../api.ts';

// 目标：你立的总目标、它拆出来的小目标，以及每个目标在每类动作上被信任到哪一步。

const rank = (l: Level): number => LEVELS.indexOf(l);
type Draft = Partial<Record<Capability, Level>>;
type Report = (r: ActionResult, okTitle: string) => void;

export function GoalsView() {
  const q = useQuery('goals.list', null, ['inbox', 'wake']);
  const toast = useToast();
  const [statement, setStatement] = useState('');
  const [adding, setAdding] = useState(false);
  const [showOld, setShowOld] = useState(false);
  const report: Report = (r, okTitle) => { toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? okTitle : r.queued ? '已排队' : '没有成功', detail: plainDetail(r.detail) }); q.reload(); };
  const add = async () => {
    if (!statement.trim()) return;
    setAdding(true);
    try { report(await call('goals.add', { statement: statement.trim() }), '总目标已建'); setStatement(''); } catch (e) { toast({ tone: 'bad', title: '没有建成', detail: (e as Error).message }); }
    setAdding(false);
  };
  if (q.loading && !q.data) return <Loading />;
  const goals = q.data?.goals ?? [];
  const live = goals.filter((g) => g.state !== 'archived' && g.state !== 'done');
  const old = goals.filter((g) => g.state === 'archived' || g.state === 'done');
  const tops = live.filter((g) => g.kind === 'top');
  const smalls = live.filter((g) => g.kind === 'small');
  const orphans = smalls.filter((s) => !s.serves.some((id) => tops.some((t) => t.id === id)));

  return (
    <Page title="目标" hint="总目标由你立；小目标是它为了总目标自己拆出来的">
      <Section title="立一个总目标" hint="一句话说清你要什么。说了就算数，它下一次醒来会先弄清楚怎么推进。">
        <div className="flex gap-2">
          <TextInput value={statement} onChange={setStatement} onEnter={() => void add()} placeholder="比如：保持这个仓库的依赖最新，并且测试一直通过" className="min-w-0 flex-1" />
          <Button variant="primary" busy={adding} disabled={!statement.trim()} onClick={() => void add()}>立目标</Button>
        </div>
      </Section>

      {!live.length && <Empty icon={<IconTarget size={20} />} title="还没有目标">立一个总目标，它才知道该为你做什么。</Empty>}
      {(tops.length > 0 || orphans.length > 0) && (
        <div className="space-y-3.5">
          {tops.map((t) => <GoalCard key={t.id} goal={t} kids={smalls.filter((s) => s.serves.includes(t.id))} ceiling={q.data?.ceiling ?? null} report={report} />)}
          {orphans.map((s) => <GoalCard key={s.id} goal={s} kids={[]} ceiling={q.data?.ceiling ?? null} report={report} />)}
        </div>
      )}

      {old.length > 0 && (
        <Section title={`已结束的目标 ${old.length}`} actions={<Button small variant="ghost" onClick={() => setShowOld(!showOld)}>{showOld ? '收起' : '展开'}</Button>} flush>
          {showOld
            ? old.map((g) => <div key={g.id} className="flex items-center gap-3 border-b border-line px-5 py-3 last:border-b-0"><Badge>{GOAL_STATE_LABEL[g.state] ?? g.state}</Badge><span className="selectable min-w-0 flex-1 truncate text-sm text-ink-soft">{g.statement}</span><Tally goal={g} /></div>)
            : <div className="px-5 py-3 text-sm text-mute">归档和完成的目标收在这里，记录和战绩都留着。</div>}
        </Section>
      )}
    </Page>
  );
}

function Tally({ goal }: { goal: Goal }) {
  const r = goal.record;
  return <span className="shrink-0 text-xs tabular-nums text-mute">同意 {r.Y} · 不要 {r.N} · 接手 {r.E}{r.undo ? ` · 撤销 ${r.undo}` : ''}</span>;
}

function GoalCard({ goal, kids, ceiling, report }: { goal: Goal; kids: Goal[]; ceiling: CeilingView | null; report: Report }) {
  const toast = useToast();
  const [panel, setPanel] = useState<'authority' | 'history' | null>(null);
  const [archive, setArchive] = useState<Goal | null>(null);
  const [toggling, setToggling] = useState(false);
  const [draft, setDraft] = useState<Draft>({});
  const dirty = Object.keys(draft).length > 0;
  useUnsaved(dirty);

  const togglePause = async () => {
    const next = goal.state === 'paused' ? 'active' : 'paused';
    setToggling(true);
    try { report(await call('goals.patch', { goalId: goal.id, state: next, note: next === 'paused' ? '在桌面端暂停' : '在桌面端恢复' }), next === 'paused' ? '目标已暂停' : '目标已恢复'); } catch (e) { toast({ tone: 'bad', title: '没有更新', detail: (e as Error).message }); }
    setToggling(false);
  };

  const tab = (id: 'authority' | 'history', label: string) => (
    <button type="button" onClick={() => setPanel(panel === id ? null : id)} aria-expanded={panel === id} className={cx('no-drag h-7 rounded-lg px-2.5 text-xs font-medium transition-colors duration-150', panel === id ? 'bg-fill text-ink' : 'text-mute hover:bg-hover hover:text-ink active:bg-press')}>{label}</button>
  );

  return (
    <section className={cx('rounded-2xl border border-line bg-raise shadow-card', goal.state === 'paused' && 'opacity-80')}>
      <div className="px-5 pb-3.5 pt-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-mute">
          <Badge tone={goal.state === 'paused' ? 'warn' : 'neutral'}>{goal.kind === 'top' ? '总目标' : '小目标'} · {GOAL_STATE_LABEL[goal.state] ?? goal.state}</Badge>
          {goal.by === 'system' && <span>默认</span>}
          <span className="ml-auto"><Tally goal={goal} /></span>
        </div>
        <div className="selectable mt-2 text-lg font-semibold leading-snug tracking-tight text-ink">{goal.statement}</div>
        <div className="-ml-2.5 mt-3 flex flex-wrap items-center gap-1">
          {tab('authority', dirty ? '权限（未保存）' : '权限')}
          {tab('history', `变更记录 ${goal.history.length}`)}
          {goal.by !== 'system' && (
            <div className="-mr-2 ml-auto flex items-center gap-1">
              <Button small variant="ghost" busy={toggling} onClick={() => void togglePause()}>
                {goal.state === 'paused' ? <><IconPlay size={12} />恢复</> : <><IconPause size={12} />暂停</>}
              </Button>
              <Button small variant="ghost" onClick={() => setArchive(goal)}>归档</Button>
            </div>
          )}
        </div>
      </div>
      {panel === 'authority' && <Authority goal={goal} ceiling={ceiling} report={report} draft={draft} setDraft={setDraft} />}
      {panel === 'history' && (
        <div className="animate-fade border-t border-line px-5 py-3">
          {!goal.history.length && <div className="text-sm text-mute">还没有变更。</div>}
          {[...goal.history].reverse().slice(0, 12).map((h, k) => <div key={k} className="selectable border-b border-line py-2 text-sm leading-relaxed text-ink-soft last:border-b-0"><span className="text-mute">{clock(h.ts)} · {h.by === 'user' ? '你' : h.by === 'chief' ? '它' : '系统'}</span>　{h.why || JSON.stringify(h.patch)}</div>)}
        </div>
      )}
      {kids.length > 0 && (
        <div className="overflow-hidden rounded-b-2xl border-t border-line bg-paper/55">
          {kids.map((k) => (
            <div key={k.id} className="flex items-start gap-3 border-b border-line px-5 py-3 last:border-b-0">
              <span className="mt-0.5"><Badge tone={k.state === 'trial' ? 'warn' : 'neutral'}>{GOAL_STATE_LABEL[k.state] ?? k.state}</Badge></span>
              <div className="min-w-0 flex-1">
                <div className="selectable text-sm font-medium text-ink">{k.statement}</div>
                {k.hypothesis && <div className="selectable mt-0.5 text-xs leading-relaxed text-mute">它的理由：{k.hypothesis}{k.state === 'trial' && k.trialUntil ? ` · 试用到 ${clock(k.trialUntil)}` : ''}</div>}
              </div>
              <span className="mt-0.5 hidden sm:inline"><Tally goal={k} /></span>
              <Button small variant="ghost" className="-mr-2" onClick={() => setArchive(k)}>归档</Button>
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
  const dirty = Object.keys(draft).length > 0;

  const save = async (thenScope?: Capability) => {
    setSaving(true);
    try {
      const r = await call('goals.patch', { goalId: goal.id, authority: draft, note: '在桌面端调整' });
      report(r, '权限已更新');
      setDraft(() => ({}));
      if (thenScope && (r.ok || r.queued)) setScopeOf(thenScope);
    } catch (e) { toast({ tone: 'bad', title: '没有保存', detail: (e as Error).message }); }
    setSaving(false);
  };

  return (
    <div className="animate-fade border-t border-line px-5 py-4">
      <p className="text-xs leading-relaxed text-mute">等级记的是你在这类动作上点过头的最高一档。平时不用手动调：对具体动作点同意会自动跟上；出过事会自动降一级。</p>
      {ceiling && <div className="mt-3"><Notice tone="warn">现在有权限上限 {ceiling.level}：高于它的等级暂时按 {ceiling.level} 算。</Notice></div>}
      <div className="mt-2">
        {CAPABILITIES.map((cap) => {
          const own = goal.authority[cap] ?? 'L0';
          const value = draft[cap] ?? own;
          const capped = ceiling && rank(value) > rank(ceiling.level);
          const options = LEVELS.filter((l) => cap !== 'payments_publishing' || l !== 'L4').map((l) => ({ value: l, label: `${l}　${LEVEL_LABEL[l]}` }));
          return (
            <div key={cap} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line py-2.5 last:border-b-0">
              <div className="w-24 shrink-0 text-sm text-ink">{CAPABILITY_LABEL[cap]}</div>
              <Select value={value} options={options} className="w-48 shrink-0" onChange={(l) => setDraft((d) => { const n = { ...d }; if (l === own) delete n[cap]; else n[cap] = l; return n; })} />
              <div className={cx('min-w-44 flex-1 text-xs leading-relaxed', capped ? 'text-warn' : 'text-mute')}>{capped ? `被上限压到 ${ceiling.level}` : LEVEL_HELP[value]}</div>
              {value === 'L4' && (
                own === 'L4'
                  ? <Button small variant="ghost" onClick={() => setScopeOf(cap)}>{goal.scopes?.[cap] ? '调整范围' : '去设范围'}</Button>
                  : <Button small variant="ghost" busy={saving} onClick={() => void save(cap)}>保存并设范围</Button>
              )}
            </div>
          );
        })}
      </div>
      {dirty && (
        <div className="mt-3 flex animate-rise items-center gap-2">
          <span className="mr-auto text-xs text-warn">{Object.values(draft).includes('L4') ? '调到“不问就做”后需要再设一个范围，没有范围它什么都不会自动做。' : ''}</span>
          <Button onClick={() => setDraft(() => ({}))}>放弃</Button>
          <Button variant="primary" busy={saving} onClick={() => void save()}>保存权限</Button>
        </div>
      )}
      {scopeOf && <ScopeDialog goal={goal} capability={scopeOf} onClose={() => setScopeOf(null)} report={report} />}
    </div>
  );
}

function ScopeDialog({ goal, capability, onClose, report }: { goal: Goal; capability: Capability; onClose: () => void; report: Report }) {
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
    try { report(await call('goals.patch', { goalId: goal.id, scope: { capability, scope: { paths, branches, commands, repos, note } }, note: '在桌面端设范围' }), '范围已更新'); onClose(); } catch (e) { toast({ tone: 'bad', title: '没有保存', detail: (e as Error).message }); }
    setBusy(false);
  };
  const field = (label: string, hint: string, value: string[], set: (v: string[]) => void, placeholder: string) => (
    <div className="mb-5"><div className="text-sm font-medium text-ink">{label}</div><div className="mb-2 text-xs text-mute">{hint}</div><ListInput value={value} onChange={set} placeholder={placeholder} mono /></div>
  );
  return (
    <Dialog title={`${CAPABILITY_LABEL[capability]}：不问就做的范围`} onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" busy={busy} onClick={() => void save()}>保存范围</Button></>}>
      <p className="mb-5 text-sm leading-relaxed text-ink-soft">只有落在范围里的可撤销动作才会不问就做，做完在收件箱留一条带撤销的记录。范围外的照常端给你。通配符：* 匹配一段，** 可以跨目录。</p>
      {field('文件路径', '相对仓库根目录', paths, setPaths, 'docs/**')}
      {field('分支', '只在这些分支上', branches, setBranches, 'work/*')}
      {field('命令', '只有这些命令', commands, setCommands, 'pnpm test')}
      {field('仓库', '留空就是工作区里的任意仓库', repos, setRepos, '仓库名')}
      <div className="text-sm font-medium text-ink">备注</div>
      <TextInput value={note} onChange={setNote} className="mt-2 w-full" placeholder="比如：文档类改动" />
    </Dialog>
  );
}

function ArchiveDialog({ goal, onClose, report }: { goal: Goal; onClose: () => void; report: Report }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const run = async () => {
    setBusy(true);
    try { report(await call('goals.patch', { goalId: goal.id, state: 'archived', note: note.trim() }), '已归档'); onClose(); } catch (e) { toast({ tone: 'bad', title: '没有归档', detail: (e as Error).message }); }
    setBusy(false);
  };
  return (
    <Dialog title="归档这个目标" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" busy={busy} onClick={() => void run()}>归档</Button></>}>
      <p className="selectable text-base font-medium leading-relaxed text-ink">{goal.statement}</p>
      <p className="mt-2 text-sm leading-relaxed text-ink-soft">归档后它不再为这个目标做事。记录和战绩都留着。</p>
      <Label className="mt-4">为什么（可以不写）</Label>
      <TextInput value={note} onChange={setNote} onEnter={() => void run()} className="mt-1.5 w-full" autoFocus />
    </Dialog>
  );
}
