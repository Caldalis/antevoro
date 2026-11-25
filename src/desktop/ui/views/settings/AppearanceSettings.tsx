import { Badge, Button, Dot, Row, Section, Segmented, Toggle } from '../../components.tsx';
import { ACCENTS, DEFAULT_PREFS, FONTS, FONT_SIZES, PALETTES, THEMES, setPrefs, usePrefs, type Prefs } from '../../appearance.ts';
import { cx } from '../../format.ts';
import { IconCheck } from '../../icons.tsx';

// 外观：明暗主题、多套配色风格、强调色、字号、字体、动效。改了立刻生效，下次打开保持。

export function AppearanceSettings() {
  const p = usePrefs();
  const changed = (Object.keys(DEFAULT_PREFS) as Array<keyof Prefs>).some((k) => p[k] !== DEFAULT_PREFS[k]);
  return (
    <>
      <Section title="外观" hint="改了立刻生效，下次打开还是这样。" actions={changed ? <Button small variant="ghost" onClick={() => void setPrefs(DEFAULT_PREFS)}>恢复默认</Button> : undefined}>
        <Row label="明暗模式" hint="跟随系统时，系统切到深色它也切">
          <Segmented value={p.theme} onChange={(theme) => void setPrefs({ theme })} options={THEMES} />
        </Row>
        <Row stack label="配色风格" hint="默认是清透中性灰白，可按喜好切换不同色温，深浅模式均已适配">
          <div role="radiogroup" className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            {PALETTES.map((item) => {
              const active = p.palette === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  title={item.desc}
                  onClick={() => void setPrefs({ palette: item.value })}
                  className={cx(
                    'no-drag group flex flex-col overflow-hidden rounded-xl border text-left transition-[border-color,box-shadow,transform] duration-150 active:scale-[0.98]',
                    active ? 'border-accent ring-1 ring-accent' : 'border-line hover:border-line-strong',
                  )}
                >
                  {/* 用该风格自身的 CSS 变量画一张真实缩略界面，深浅模式自动跟随 */}
                  <div data-palette={item.value} className="flex h-12 w-full bg-paper">
                    <div className="flex w-[32%] flex-col gap-1 border-r border-line bg-panel p-1.5">
                      <span className="h-1.5 w-4 rounded-full bg-ink/70" />
                      <span className="h-1 w-full rounded-full bg-ink/15" />
                      <span className="h-1 w-3/4 rounded-full bg-ink/10" />
                    </div>
                    <div className="flex flex-1 flex-col gap-1.5 p-1.5">
                      <div className="flex items-center gap-1">
                        <span className="size-1.5 rounded-full bg-brand" />
                        <span className="h-1.5 w-8 rounded-full bg-ink/60" />
                      </div>
                      <div className="flex-1 rounded-md border border-line bg-raise p-1">
                        <span className="block h-1 w-2/3 rounded-full bg-ink/25" />
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-1 border-t border-line bg-raise px-2.5 py-1.5">
                    <span className={cx('truncate text-xs', active ? 'font-semibold text-ink' : 'text-ink-soft')}>{item.label}</span>
                    {active && <IconCheck size={12} className="shrink-0 text-accent" />}
                  </div>
                </button>
              );
            })}
          </div>
        </Row>
        <Row label="强调色" hint="主要按钮、开关和未读数字的颜色">
          <div role="radiogroup" className="flex items-center gap-2.5">
            {ACCENTS.map((a) => (
              <button key={a.value} type="button" role="radio" aria-checked={p.accent === a.value} aria-label={a.label} title={a.label} data-accent={a.value} onClick={() => void setPrefs({ accent: a.value })}
                className={cx('no-drag size-5 rounded-full bg-accent transition-[box-shadow,transform] duration-150 hover:scale-110 active:scale-95', p.accent === a.value && 'shadow-[0_0_0_2px_var(--raise),0_0_0_3.5px_var(--accent)]')} />
            ))}
          </div>
        </Row>
        <Row label="字体大小" hint="正文和控件按比例缩放，侧栏保持舒适宽度">
          <Segmented value={p.fontSize} onChange={(fontSize) => void setPrefs({ fontSize })} options={FONT_SIZES} />
        </Row>
        <Row label="字体" hint="衬线用的是宋体和 Charter">
          <Segmented value={p.font} onChange={(font) => void setPrefs({ font })} options={FONTS} />
        </Row>
        <Row label="动效" hint="启动动画和界面上的过渡。系统开了“减弱动态效果”时始终不播放">
          <Toggle value={p.motion} onChange={(motion) => void setPrefs({ motion })} />
        </Row>
      </Section>

      <Section title="预览" hint="收件箱里的一条大概是这个样子。">
        <div aria-hidden="true" className="pointer-events-none flex items-start gap-3 rounded-xl bg-paper/65 p-3.5">
          <span className="flex h-6 items-center"><Dot tone="brand" /></span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-md font-medium text-ink">把“链接过期”合进 main</span>
              <Badge tone="ok">验证通过</Badge>
            </div>
            <div className="mt-0.5 text-xs text-mute">要你决定 · 可撤销 · 33 分钟前</div>
            <div className="mt-2 text-sm leading-relaxed text-ink-soft">手刚做完，测试全过；访问统计要在它上面接着做。</div>
            <div className="mt-3 flex items-center gap-1.5">
              <Button small variant="primary" tabIndex={-1}>同意</Button>
              <Button small tabIndex={-1}>不要</Button>
              <Button small variant="ghost" tabIndex={-1}>全屏改动</Button>
            </div>
          </div>
        </div>
      </Section>
    </>
  );
}
