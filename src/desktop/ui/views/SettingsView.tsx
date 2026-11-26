import { PageHeader } from '../components.tsx';
import { cx } from '../format.ts';
import { AppearanceSettings } from './settings/AppearanceSettings.tsx';
import { CeilingSettings, NudgeSettings, RhythmSettings } from './settings/GuardSettings.tsx';
import { TrustSettings } from './settings/TrustSettings.tsx';
import { LarkSettings, ModelSettings, PerceptionSettings, PluginSettings, ReachSettings, WebSettings, WorkspaceSettings } from './settings/ConfigSettings.tsx';
import { SecretSettings, ServiceSettings } from './settings/SystemSettings.tsx';

// 设置：二级分组保持纯净文字排版，避免与外侧主导航并排堆叠双列图标。

const GROUPS: Array<{ title: string; items: Array<{ id: string; label: string }> }> = [
  {
    title: '基本',
    items: [
      { id: 'appearance', label: '外观' },
      { id: 'service', label: '运行' },
      { id: 'secrets', label: '密钥' },
      { id: 'models', label: '模型' },
      { id: 'workspace', label: '工作区' },
    ],
  },
  {
    title: '边界',
    items: [
      { id: 'trust', label: '权限模式' },
      { id: 'ceiling', label: '权限上限' },
      { id: 'rhythm', label: '节奏与预算' },
      { id: 'nudge', label: '提醒' },
      { id: 'reach', label: '执行范围' },
    ],
  },
  {
    title: '信号',
    items: [
      { id: 'perception', label: '感知' },
      { id: 'web', label: '联网' },
      { id: 'lark', label: '飞书' },
      { id: 'plugins', label: '插件' },
    ],
  },
];

export function SettingsView({ section, go }: { section: string; go: (to: string) => void }) {
  const all = GROUPS.flatMap((g) => g.items);
  const current = all.find((i) => i.id === section) ?? all[0]!;
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="设置"><div className="text-xs text-mute">{current.label}</div></PageHeader>
      <div className="flex min-h-0 flex-1">
        <nav className="w-[164px] shrink-0 overflow-auto border-r border-line bg-paper/55 px-2.5 py-3.5">
          {GROUPS.map((g) => (
            <div key={g.title} className="mb-4 space-y-0.5 last:mb-0">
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
            {current.id === 'lark' && <LarkSettings />}
            {current.id === 'plugins' && <PluginSettings />}
          </div>
        </div>
      </div>
    </div>
  );
}
