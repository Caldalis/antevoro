import { PageHeader } from '../components.tsx';
import { useT } from '../i18n/index.ts';
import { cx } from '../format.ts';
import { AppearanceSettings } from './settings/AppearanceSettings.tsx';
import { CeilingSettings, NudgeSettings, RhythmSettings } from './settings/GuardSettings.tsx';
import { TrustSettings } from './settings/TrustSettings.tsx';
import { ModelSettings, PerceptionSettings, ReachSettings, WebSettings, WorkspaceSettings } from './settings/ConfigSettings.tsx';
import { PluginSettings } from './settings/PluginSettings.tsx';
import { SecretSettings, ServiceSettings } from './settings/SystemSettings.tsx';

type SectionId = 'appearance' | 'service' | 'secrets' | 'models' | 'workspace' | 'trust' | 'ceiling' | 'rhythm' | 'nudge' | 'reach' | 'perception' | 'web' | 'plugins';

const GROUP_IDS: Array<{ key: 'basic' | 'boundaries' | 'signals'; items: SectionId[] }> = [
  { key: 'basic', items: ['appearance', 'service', 'secrets', 'models', 'workspace'] },
  { key: 'boundaries', items: ['trust', 'ceiling', 'rhythm', 'nudge', 'reach'] },
  { key: 'signals', items: ['perception', 'web', 'plugins'] },
];

export function SettingsView({ section, sub, go }: { section: string; sub: string | null; go: (to: string) => void }) {
  const t = useT().settings;
  const groups = GROUP_IDS.map((g) => ({
    key: g.key,
    title: t.groups[g.key],
    items: g.items.map((id) => ({ id, label: t.sections[id] })),
  }));
  const all = groups.flatMap((g) => g.items);
  const current = all.find((i) => i.id === section) ?? all[0]!;
  return (
    <div className="flex h-full flex-col">
      <PageHeader title={t.title}><div className="text-xs text-mute">{current.label}</div></PageHeader>
      <div className="flex min-h-0 flex-1">
        <nav className="w-[172px] shrink-0 overflow-auto border-r border-line bg-paper/55 px-2.5 py-3.5">
          {groups.map((g) => (
            <div key={g.key} className="mb-4 space-y-0.5 last:mb-0">
              <div className="px-3 pb-1 text-2xs font-medium text-faint">{g.title}</div>
              {g.items.map((i) => {
                const active = current.id === i.id;
                return (
                  <button
                    key={i.id}
                    type="button"
                    onClick={() => go(`settings/${i.id}`)}
                    aria-current={active ? 'page' : undefined}
                    className={cx(
                      'no-drag relative flex h-8 w-full items-center rounded-xl px-3 text-left text-sm transition-[background-color,color,box-shadow] duration-150',
                      active ? 'bg-raise font-medium text-ink shadow-xs ring-1 ring-line' : 'text-ink-soft hover:bg-hover hover:text-ink active:bg-press',
                    )}
                  >
                    {active && <span aria-hidden="true" className="absolute left-1 top-1/2 h-3.5 w-[2.5px] -translate-y-1/2 rounded-full bg-accent" />}
                    <span className="truncate">{i.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div key={current.id} className="min-w-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-3xl animate-rise space-y-6 px-7 pb-10 pt-6">
            {current.id === 'appearance' && <AppearanceSettings />}
            {current.id === 'service' && <ServiceSettings go={go} />}
            {current.id === 'secrets' && <SecretSettings go={go} />}
            {current.id === 'models' && <ModelSettings />}
            {current.id === 'workspace' && <WorkspaceSettings go={go} />}
            {current.id === 'trust' && <TrustSettings />}
            {current.id === 'ceiling' && <CeilingSettings />}
            {current.id === 'rhythm' && <RhythmSettings />}
            {current.id === 'nudge' && <NudgeSettings />}
            {current.id === 'reach' && <ReachSettings />}
            {current.id === 'perception' && <PerceptionSettings />}
            {current.id === 'web' && <WebSettings go={go} />}
            {current.id === 'plugins' && <PluginSettings sub={sub} />}
          </div>
        </div>
      </div>
    </div>
  );
}
