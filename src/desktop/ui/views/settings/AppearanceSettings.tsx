import { Badge, Button, Dot, Row, Section, Segmented, Toggle } from '../../components.tsx';
import { ACCENTS, DEFAULT_PREFS, FONTS, FONT_SIZES, THEMES, setPrefs, usePrefs, type Prefs } from '../../appearance.ts';
import { cx } from '../../format.ts';

// 外观：主题、强调色、字号、字体、动效。改了立刻生效，下次打开还是这样；不用点保存。

export function AppearanceSettings() {
  const p = usePrefs();
  const changed = (Object.keys(DEFAULT_PREFS) as Array<keyof Prefs>).some((k) => p[k] !== DEFAULT_PREFS[k]);
  return (
    <>
      <Section title="外观" hint="改了立刻生效，下次打开还是这样。" actions={changed ? <Button small variant="ghost" onClick={() => void setPrefs(DEFAULT_PREFS)}>恢复默认</Button> : undefined}>
        <Row label="主题" hint="跟随系统时，系统切到深色它也切">
          <Segmented value={p.theme} onChange={(theme) => void setPrefs({ theme })} options={THEMES} />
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
