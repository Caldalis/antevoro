import { PageHeader } from '../components.tsx';
import { cx } from '../format.ts';
import { AppearanceSettings } from './settings/AppearanceSettings.tsx';
import { CeilingSettings, NudgeSettings, RhythmSettings } from './settings/GuardSettings.tsx';
import { LarkSettings, ModelSettings, PerceptionSettings, ReachSettings, WebSettings, WorkspaceSettings } from './settings/ConfigSettings.tsx';
import { SecretSettings, ServiceSettings } from './settings/SystemSettings.tsx';

// 设置：左边分组，右边一页。命令行能配的这里都能配。

const GROUPS: Array<{ title: string; items: Array<{ id: string; label: string }> }> = [
  { title: '基本', items: [{ id: 'appearance', label: '外观' }, { id: 'service', label: '运行' }, { id: 'secrets', label: '密钥' }, { id: 'models', label: '模型' }, { id: 'workspace', label: '工作区' }] },
  { title: '边界', items: [{ id: 'ceiling', label: '权限上限' }, { id: 'rhythm', label: '节奏与预算' }, { id: 'nudge', label: '提醒' }, { id: 'reach', label: '执行范围' }] },
  { title: '信号', items: [{ id: 'perception', label: '感知' }, { id: 'web', label: '联网' }, { id: 'lark', label: '飞书' }] },
];

export function SettingsView({ section, go }: { section: string; go: (to: string) => void }) {
  const all = GROUPS.flatMap((g) => g.items);
  const current = all.find((i) => i.id === section) ?? all[0]!;
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="设置"><div className="text-xs text-mute">{current.label}</div></PageHeader>
      <div className="flex min-h-0 flex-1">
        <nav className="w-44 shrink-0 overflow-auto border-r border-line p-3">
          {GROUPS.map((g) => (
            <div key={g.title} className="mb-4 space-y-0.5">
              <div className="px-3 pb-1 text-2xs font-medium text-faint">{g.title}</div>
              {g.items.map((i) => (
                <button key={i.id} type="button" onClick={() => go(`settings/${i.id}`)} aria-current={current.id === i.id ? 'page' : undefined} className={cx('no-drag flex h-8 w-full items-center rounded-lg px-3 text-left text-sm transition-colors duration-150', current.id === i.id ? 'bg-fill font-medium text-ink' : 'text-ink-soft hover:bg-hover hover:text-ink active:bg-press')}>{i.label}</button>
              ))}
            </div>
          ))}
        </nav>
        <div key={current.id} className="min-w-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-3xl animate-rise space-y-7 px-8 pb-10 pt-7">
            {current.id === 'appearance' && <AppearanceSettings />}
            {current.id === 'service' && <ServiceSettings go={go} />}
            {current.id === 'secrets' && <SecretSettings />}
            {current.id === 'models' && <ModelSettings />}
            {current.id === 'workspace' && <WorkspaceSettings />}
            {current.id === 'ceiling' && <CeilingSettings />}
            {current.id === 'rhythm' && <RhythmSettings />}
            {current.id === 'nudge' && <NudgeSettings />}
            {current.id === 'reach' && <ReachSettings />}
            {current.id === 'perception' && <PerceptionSettings />}
            {current.id === 'web' && <WebSettings />}
            {current.id === 'lark' && <LarkSettings />}
          </div>
        </div>
      </div>
    </div>
  );
}
