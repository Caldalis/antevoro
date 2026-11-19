import { Row, Section, Segmented } from '../components.tsx';
import { cx } from '../format.ts';
import type { ThemeMode } from '../hooks.ts';
import { CeilingSettings, NudgeSettings, RhythmSettings } from './settings/GuardSettings.tsx';
import { LarkSettings, ModelSettings, PerceptionSettings, ReachSettings, WorkspaceSettings } from './settings/ConfigSettings.tsx';
import { SecretSettings, ServiceSettings } from './settings/SystemSettings.tsx';

// 设置：左边分组，右边一页。命令行能配的这里都能配。

const GROUPS: Array<{ title: string; items: Array<{ id: string; label: string }> }> = [
  { title: '基本', items: [{ id: 'appearance', label: '外观' }, { id: 'service', label: '运行' }, { id: 'secrets', label: '密钥' }, { id: 'models', label: '模型' }, { id: 'workspace', label: '工作区' }] },
  { title: '边界', items: [{ id: 'ceiling', label: '权限上限' }, { id: 'rhythm', label: '节奏与预算' }, { id: 'nudge', label: '提醒' }, { id: 'reach', label: '执行范围' }] },
  { title: '信号', items: [{ id: 'perception', label: '感知' }, { id: 'lark', label: '飞书' }] },
];

export function SettingsView({ section, go, theme, setTheme }: { section: string; go: (to: string) => void; theme: ThemeMode; setTheme: (m: ThemeMode) => void }) {
  const all = GROUPS.flatMap((g) => g.items);
  const current = all.find((i) => i.id === section) ?? all[0]!;
  return (
    <div className="flex h-full flex-col">
      <header className="drag flex h-[52px] shrink-0 items-center border-b border-line px-6">
        <h1 className="text-[15px] font-semibold text-ink">设置<span className="ml-2 font-normal text-mute">{current.label}</span></h1>
      </header>
      <div className="flex min-h-0 flex-1">
        <nav className="w-[168px] shrink-0 overflow-auto border-r border-line px-2 py-3">
          {GROUPS.map((g) => (
            <div key={g.title} className="mb-3">
              <div className="px-2.5 pb-1 text-[11px] font-medium text-mute">{g.title}</div>
              {g.items.map((i) => (
                <button key={i.id} type="button" onClick={() => go(`settings/${i.id}`)} className={cx('flex h-[28px] w-full items-center rounded-md px-2.5 text-left text-[13px] transition-colors', current.id === i.id ? 'bg-sunken font-medium text-ink' : 'text-ink-soft hover:bg-sunken')}>{i.label}</button>
              ))}
            </div>
          ))}
        </nav>
        <div className="min-w-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-3xl space-y-4 px-6 pt-5">
            {current.id === 'appearance' && (
              <Section title="外观">
                <Row label="主题" hint="跟随系统时，系统切到深色它也切">
                  <Segmented value={theme} onChange={setTheme} options={[{ value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]} />
                </Row>
              </Section>
            )}
            {current.id === 'service' && <ServiceSettings go={go} />}
            {current.id === 'secrets' && <SecretSettings />}
            {current.id === 'models' && <ModelSettings />}
            {current.id === 'workspace' && <WorkspaceSettings />}
            {current.id === 'ceiling' && <CeilingSettings />}
            {current.id === 'rhythm' && <RhythmSettings />}
            {current.id === 'nudge' && <NudgeSettings />}
            {current.id === 'reach' && <ReachSettings />}
            {current.id === 'perception' && <PerceptionSettings />}
            {current.id === 'lark' && <LarkSettings />}
            <div className="h-5" />
          </div>
        </div>
      </div>
    </div>
  );
}
