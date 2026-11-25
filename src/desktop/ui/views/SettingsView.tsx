import { PageHeader } from '../components.tsx';
import { cx } from '../format.ts';
import { IconBell, IconClock, IconCompass, IconCpu, IconEye, IconFolder, IconGlobe, IconKey, IconMessage, IconPalette, IconPower, IconShield } from '../icons.tsx';
import { AppearanceSettings } from './settings/AppearanceSettings.tsx';
import { CeilingSettings, NudgeSettings, RhythmSettings } from './settings/GuardSettings.tsx';
import { LarkSettings, ModelSettings, PerceptionSettings, ReachSettings, WebSettings, WorkspaceSettings } from './settings/ConfigSettings.tsx';
import { SecretSettings, ServiceSettings } from './settings/SystemSettings.tsx';

// 设置：固定像素宽的轻量分组栏，带极简线性图标，避免与外侧栏产生压迫感。

const GROUPS: Array<{ title: string; items: Array<{ id: string; label: string; Icon: typeof IconPalette }> }> = [
  {
    title: '基本',
    items: [
      { id: 'appearance', label: '外观', Icon: IconPalette },
      { id: 'service', label: '运行', Icon: IconPower },
      { id: 'secrets', label: '密钥', Icon: IconKey },
      { id: 'models', label: '模型', Icon: IconCpu },
      { id: 'workspace', label: '工作区', Icon: IconFolder },
    ],
  },
  {
    title: '边界',
    items: [
      { id: 'ceiling', label: '权限上限', Icon: IconShield },
      { id: 'rhythm', label: '节奏与预算', Icon: IconClock },
      { id: 'nudge', label: '提醒', Icon: IconBell },
      { id: 'reach', label: '执行范围', Icon: IconCompass },
    ],
  },
  {
    title: '信号',
    items: [
      { id: 'perception', label: '感知', Icon: IconEye },
      { id: 'web', label: '联网', Icon: IconGlobe },
      { id: 'lark', label: '飞书', Icon: IconMessage },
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
        <nav className="w-[172px] shrink-0 overflow-auto border-r border-line bg-paper/55 px-2.5 py-3">
          {GROUPS.map((g) => (
            <div key={g.title} className="mb-4 space-y-0.5 last:mb-0">
              <div className="px-2.5 pb-1 text-2xs font-medium text-faint">{g.title}</div>
              {g.items.map((i) => {
                const active = current.id === i.id;
                const Icon = i.Icon;
                return (
                  <button
                    key={i.id}
                    type="button"
                    onClick={() => go(`settings/${i.id}`)}
                    aria-current={active ? 'page' : undefined}
                    className={cx(
                      'no-drag group flex h-8 w-full items-center gap-2 rounded-xl px-2.5 text-left text-sm transition-[background-color,color,box-shadow] duration-150',
                      active ? 'bg-raise font-medium text-ink shadow-xs ring-1 ring-line' : 'text-ink-soft hover:bg-hover hover:text-ink active:bg-press',
                    )}
                  >
                    <Icon size={14} className={cx('shrink-0 transition-colors', active ? 'text-ink' : 'text-mute group-hover:text-ink-soft')} />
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
            {current.id === 'ceiling' && <CeilingSettings />}
            {current.id === 'rhythm' && <RhythmSettings />}
            {current.id === 'nudge' && <NudgeSettings />}
            {current.id === 'reach' && <ReachSettings />}
            {current.id === 'perception' && <PerceptionSettings />}
            {current.id === 'web' && <WebSettings go={go} />}
            {current.id === 'lark' && <LarkSettings />}
          </div>
        </div>
      </div>
    </div>
  );
}
