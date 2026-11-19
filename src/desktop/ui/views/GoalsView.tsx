import { useState } from 'react';
import { call } from '../bridge.ts';
import { useQuery } from '../hooks.ts';
import { Badge, Button, Dialog, Empty, ListInput, Loading, Notice, Page, Section, Select, TextInput, useToast } from '../components.tsx';
import { CAPABILITIES, CAPABILITY_LABEL, GOAL_STATE_LABEL, LEVELS, LEVEL_HELP, LEVEL_LABEL, clock, cx, plainDetail } from '../format.ts';
import type { ActionResult, Capability, CeilingView, Goal, Level } from '../../api.ts';

// 目标：你立的总目标、它拆出来的小目标，以及每个目标在每类动作上被信任到哪一步。

const rank = (l: Level): number => LEVELS.indexOf(l);

export function GoalsView() {
  const q = useQuery('goals.list', null, ['inbox', 'wake']);
  const toast = useToast();
  const [statement, setStatement] = useState('');
  const [adding, setAdding] = useState(false);
  const [showOld, setShowOld] = useState(false);
  const report = (r: ActionResult, okTitle: string) => { toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? okTitle : r.queued ? '已排队' : '没有成功', detail: plainDetail(r.detail) }); q.reload(); };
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

      {!live.length && <Empty title="还没有目标">立一个总目标，它才知道该为你做什么。</Empty>}
      {tops.map((t) => <GoalCard key={t.id} goal={t} kids={smalls.filter((s) => s.serves.includes(t.id))} ceiling={q.data?.ceiling ?? null} report={report} />)}
      {orphans.map((s) => <GoalCard key={s.id} goal={s} kids={[]} ceiling={q.data?.ceiling ?? null} report={report} />)}

      {old.length > 0 && (
        <Section title={`已结束的目标（${old.length}）`} actions={<Button small variant="ghost" onClick={() => setShowOld(!showOld)}>{showOld ? '收起' : '展开'}</Button>} flush>
          {showOld && old.map((g) => <div key={g.id} className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0"><Badge>{GOAL_STATE_LABEL[g.state] ?? g.state}</Badge><span className="selectable min-w-0 flex-1 truncate text-[12.5px] text-ink-soft">{g.statement}</span><Record goal={g} /></div>)}
        </Section>
      )}
    </Page>
  );
}

function Record({ goal }: { goal: Goal }) {
  const r = goal.record;
  return <span className="shrink-0 text-[12px] tabular-nums text-mute">同意 {r.Y} · 不要 {r.N} · 接手 {r.E}{r.undo ? ` · 撤销 ${r.undo}` : ''}</span>;
}

function GoalCard({ goal, kids, ceiling, report }: { goal: Goal; kids: Goal[]; ceiling: CeilingView | null; report: (r: ActionResult, okTitle: string) => void }) {
  const [panel, setPanel] = useState<'authority' | 'history' | null>(null);
  const [archive, setArchive] = useState<Goal | null>(null);
  return (
    <Section flush>
      <div className="px-4 py-3.5">
        <div className="flex items-center gap-2">
          <Badge tone={goal.kind === 'top' ? 'info' : 'neutral'}>{goal.kind === 'top' ? '总目标' : '小目标'}</Badge>
          <Badge tone={goal.state === 'paused' ? 'warn' : 'neutral'}>{GOAL_STATE_LABEL[goal.state] ?? goal.state}</Badge>
          {goal.by === 'system' && <Badge>默认</Badge>}
          <span className="ml-auto"><Record goal={goal} /></span>
        </div>
        <div className="selectable mt-2 text-[14px] font-medium leading-snug text-ink">{goal.statement}</div>
        <div className="mt-3 flex items-center gap-2">
          <Button small variant={panel === 'authority' ? 'secondary' : 'ghost'} onClick={() => setPanel(panel === 'authority' ? null : 'authority')}>权限</Button>
          <Button small variant={panel === 'history' ? 'secondary' : 'ghost'} onClick={() => setPanel(panel === 'history' ? null : 'history')}>变更记录 {goal.history.length}</Button>
          {goal.by !== 'system' && <Button small variant="ghost" className="ml-auto" onClick={() => setArchive(goal)}>归档</Button>}
        </div>
      </div>
      {panel === 'authority' && <Authority goal={goal} ceiling={ceiling} report={report} />}
      {panel === 'history' && (
        <div className="border-t border-line px-4 py-3">
          {!goal.history.length && <div className="text-[12.5px] text-mute">还没有变更。</div>}
          {[...goal.history].reverse().slice(0, 12).map((h, k) => <div key={k} className="selectable border-b border-line py-1.5 text-[12.5px] leading-relaxed text-ink-soft last:border-b-0"><span className="text-mute">{clock(h.ts)} · {h.by === 'user' ? '你' : h.by === 'chief' ? '它' : '系统'}</span>　{h.why || JSON.stringify(h.patch)}</div>)}
        </div>
      )}
      {kids.length > 0 && (
        <div className="border-t border-line bg-panel">
          {kids.map((k) => (
            <div key={k.id} className="flex items-start gap-3 border-b border-line px-4 py-2.5 last:border-b-0">
              <Badge tone={k.state === 'trial' ? 'warn' : 'neutral'}>{GOAL_STATE_LABEL[k.state] ?? k.state}</Badge>
              <div className="min-w-0 flex-1">
                <div className="selectable text-[13px] text-ink">{k.statement}</div>
                {k.hypothesis && <div className="selectable mt-0.5 text-[12px] text-mute">它的理由：{k.hypothesis}{k.state === 'trial' && k.trialUntil ? ` · 试用到 ${clock(k.trialUntil)}` : ''}</div>}
              </div>
              <Record goal={k} />
              <Button small variant="ghost" onClick={() => setArchive(k)}>归档</Button>
            </div>
          ))}
        </div>
      )}
      {archive && <ArchiveDialog goal={archive} onClose={() => setArchive(null)} report={report} />}
    </Section>
  );
}

function Authority({ goal, ceiling, report }: { goal: Goal; ceiling: CeilingView | null; report: (r: ActionResult, okTitle: string) => void }) {
  const [draft, setDraft] = useState<Partial<Record<Capability, Level>>>({});
  const [saving, setSaving] = useState(false);
  const [scopeOf, setScopeOf] = useState<Capability | null>(null);
  const toast = useToast();
  const dirty = Object.keys(draft).length > 0;
  const save = async () => {
    setSaving(true);
    try { report(await call('goals.patch', { goalId: goal.id, authority: draft, note: '在桌面端调整' }), '权限已更新'); setDraft({}); } catch (e) { toast({ tone: 'bad', title: '没有保存', detail: (e as Error).message }); }
    setSaving(false);
  };
  return (
    <div className="border-t border-line px-4 py-3">
      <p className="text-[12px] leading-relaxed text-mute">等级记的是你在这类动作上点过头的最高一档。你平时不用手动调：对一条具体的动作点了同意，等级会自己跟上去；出过事（撤销、复核不过）会自己降一级。</p>
      {ceiling && <div className="mt-2"><Notice tone="warn">现在有权限上限 {ceiling.level}：高于它的等级暂时按 {ceiling.level} 算。</Notice></div>}
      <div className="mt-2">
        {CAPABILITIES.map((cap) => {
          const own = goal.authority[cap] ?? 'L0';
          const value = draft[cap] ?? own;
          const capped = ceiling && rank(value) > rank(ceiling.level);
          const options = LEVELS.filter((l) => cap !== 'payments_publishing' || l !== 'L4').map((l) => ({ value: l, label: `${l}　${LEVEL_LABEL[l]}` }));
          return (
            <div key={cap} className="flex items-center gap-4 border-b border-line py-2 last:border-b-0">
              <div className="w-[92px] shrink-0 text-[13px] text-ink">{CAPABILITY_LABEL[cap]}</div>
              <Select value={value} options={options} className="w-[190px]" onChange={(l) => setDraft((d) => { const n = { ...d }; if (l === own) delete n[cap]; else n[cap] = l; return n; })} />
              <div className={cx('min-w-0 flex-1 text-[12px] leading-relaxed', capped ? 'text-warn' : 'text-mute')}>{capped ? `被上限压到 ${ceiling.level}` : LEVEL_HELP[value]}</div>
              {own === 'L4' && <Button small variant="ghost" onClick={() => setScopeOf(cap)}>{goal.scopes?.[cap] ? '范围' : '还没设范围'}</Button>}
            </div>
          );
        })}
      </div>
      {dirty && (
        <div className="mt-3 flex items-center gap-2">
          {Object.values(draft).includes('L4') && <span className="mr-auto text-[12px] text-warn">调到"不问就做"之后要再设一个范围，没有范围它什么都不会自动做。</span>}
          <Button className="ml-auto" onClick={() => setDraft({})}>放弃</Button>
          <Button variant="primary" busy={saving} onClick={() => void save()}>保存权限</Button>
        </div>
      )}
      {scopeOf && <ScopeDialog goal={goal} capability={scopeOf} onClose={() => setScopeOf(null)} report={report} />}
    </div>
  );
}

// "不问就做"的范围：机器按这里的通配符核对，范围外的照常问你
function ScopeDialog({ goal, capability, onClose, report }: { goal: Goal; capability: Capability; onClose: () => void; report: (r: ActionResult, okTitle: string) => void }) {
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
    <div className="mb-4"><div className="text-[13px] text-ink">{label}</div><div className="mb-1.5 text-[12px] text-mute">{hint}</div><ListInput value={value} onChange={set} placeholder={placeholder} mono /></div>
  );
  return (
    <Dialog title={`${CAPABILITY_LABEL[capability]}：不问就做的范围`} onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" busy={busy} onClick={() => void save()}>保存范围</Button></>}>
      <p className="mb-4 text-[12.5px] leading-relaxed text-ink-soft">只有落在范围里的可撤销动作才会不问就做，做完在收件箱留一条带撤销的记录。范围外的照常端给你。通配符：* 匹配一段，** 可以跨目录。</p>
      {field('文件路径', '相对仓库根目录', paths, setPaths, 'docs/**')}
      {field('分支', '只在这些分支上', branches, setBranches, 'work/*')}
      {field('命令', '只有这些命令', commands, setCommands, 'pnpm test')}
      {field('仓库', '留空就是工作区里的任意仓库', repos, setRepos, '仓库名')}
      <div className="text-[13px] text-ink">备注</div>
      <TextInput value={note} onChange={setNote} className="mt-1.5 w-full" placeholder="比如：文档类改动" />
    </Dialog>
  );
}

function ArchiveDialog({ goal, onClose, report }: { goal: Goal; onClose: () => void; report: (r: ActionResult, okTitle: string) => void }) {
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
      <p className="selectable text-[13px] leading-relaxed text-ink">{goal.statement}</p>
      <p className="mt-2 text-[12.5px] leading-relaxed text-ink-soft">归档后它不再为这个目标做事。记录和战绩都留着。</p>
      <div className="mt-3 text-[12px] text-mute">为什么（可以不写）</div>
      <TextInput value={note} onChange={setNote} onEnter={() => void run()} className="mt-1 w-full" autoFocus />
    </Dialog>
  );
}
