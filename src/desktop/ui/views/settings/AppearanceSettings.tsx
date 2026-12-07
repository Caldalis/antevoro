import { Badge, Button, Dot, Row, Section, Segmented, Toggle } from '../../components.tsx';
import { ACCENT_VALUES, FONT_SIZE_VALUES, FONT_VALUES, PALETTE_VALUES, THEME_VALUES, VISUAL_DEFAULTS, setPrefs, usePrefs, type Lang } from '../../appearance.ts';
import { useT } from '../../i18n/index.ts';
import { cx } from '../../format.ts';
import { IconCheck } from '../../icons.tsx';

// 常规与外观：语言切换与明暗主题、配色风格、强调色、字号、字体、动效。改了立刻生效。

const LANGUAGES: Array<{ value: Lang; label: string }> = [
  { value: 'en', label: 'English' },
  { value: 'zh', label: '简体中文' },
];

export function AppearanceSettings() {
  const p = usePrefs();
  const t = useT().appearance;
  const changed = (Object.keys(VISUAL_DEFAULTS) as Array<keyof typeof VISUAL_DEFAULTS>).some((k) => p[k] !== VISUAL_DEFAULTS[k]);
  const themes = THEME_VALUES.map((value) => ({ value, label: t.themes[value] }));
  const palettes = PALETTE_VALUES.map((value) => ({ value, ...t.palettes[value] }));
  const accents = ACCENT_VALUES.map((value) => ({ value, label: t.accents[value] }));
  const fontSizes = FONT_SIZE_VALUES.map((value) => ({ value, label: t.fontSizes[value] }));
  const fonts = FONT_VALUES.map((value) => ({ value, label: t.fonts[value] }));

  return (
    <>
      <Section title={t.languageTitle} hint={t.languageHint}>
        <Row label={t.languageLabel} hint={t.languageRowHint}>
          <Segmented value={p.language} onChange={(language) => void setPrefs({ language })} options={LANGUAGES} />
        </Row>
      </Section>

      <Section title={t.title} hint={t.hint} actions={changed ? <Button small variant="ghost" onClick={() => void setPrefs(VISUAL_DEFAULTS)}>{t.resetDefaults}</Button> : undefined}>
        <Row label={t.themeLabel} hint={t.themeHint}>
          <Segmented value={p.theme} onChange={(theme) => void setPrefs({ theme })} options={themes} />
        </Row>
        <Row stack label={t.paletteLabel} hint={t.paletteHint}>
          <div role="radiogroup" className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            {palettes.map((item) => {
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
                  <div data-palette={item.value} className="relative flex h-10 w-full bg-paper">
                    <div className="w-[36%] border-r border-line bg-panel" />
                    <div className="flex flex-1 items-center justify-end pr-2.5">
                      <span className="size-2 rounded-full bg-ink/25" />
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
        <Row label={t.accentLabel} hint={t.accentHint}>
          <div role="radiogroup" className="flex items-center gap-2.5">
            {accents.map((a) => (
              <button key={a.value} type="button" role="radio" aria-checked={p.accent === a.value} aria-label={a.label} title={a.label} data-accent={a.value} onClick={() => void setPrefs({ accent: a.value })}
                className={cx('no-drag size-5 rounded-full bg-accent transition-[box-shadow,transform] duration-150 hover:scale-110 active:scale-95', p.accent === a.value && 'shadow-[0_0_0_2px_var(--raise),0_0_0_3.5px_var(--accent)]')} />
            ))}
          </div>
        </Row>
        <Row label={t.fontSizeLabel} hint={t.fontSizeHint}>
          <Segmented value={p.fontSize} onChange={(fontSize) => void setPrefs({ fontSize })} options={fontSizes} />
        </Row>
        <Row label={t.fontLabel} hint={t.fontHint}>
          <Segmented value={p.font} onChange={(font) => void setPrefs({ font })} options={fonts} />
        </Row>
        <Row label={t.motionLabel} hint={t.motionHint}>
          <Toggle value={p.motion} onChange={(motion) => void setPrefs({ motion })} />
        </Row>
      </Section>

      <Section title={t.previewTitle} hint={t.previewHint}>
        <div aria-hidden="true" className="pointer-events-none flex items-start gap-3 rounded-xl bg-paper/65 p-3.5">
          <span className="flex h-6 items-center"><Dot tone="brand" /></span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-md font-medium text-ink">{t.previewItemTitle}</span>
              <Badge tone="ok">{t.previewItemBadge}</Badge>
            </div>
            <div className="mt-0.5 text-xs text-mute">{t.previewItemMeta}</div>
            <div className="mt-2 text-sm leading-relaxed text-ink-soft">{t.previewItemBody}</div>
            <div className="mt-3 flex items-center gap-1.5">
              <Button small variant="primary" tabIndex={-1}>{t.previewApprove}</Button>
              <Button small tabIndex={-1}>{t.previewReject}</Button>
              <Button small variant="ghost" tabIndex={-1}>{t.previewDiff}</Button>
            </div>
          </div>
        </div>
      </Section>
    </>
  );
}
