import { useState } from 'react';
import { call, pickDir } from '../../bridge.ts';
import { useQuery } from '../../hooks.ts';
import { Badge, Button, ListInput, Loading, Notice, NumberInput, Row, Section, Select, TextInput, Toggle } from '../../components.tsx';
import { Dialog, useToast } from '../../overlays.tsx';
import { clock } from '../../format.ts';
import { useLang, useT } from '../../i18n/index.ts';
import { RestartHint, SaveBar, useConfigDraft, type ConfigDraft } from './common.tsx';
import type { RunningApp } from '../../../api.ts';

const EFFORT_KEYS = ['', 'low', 'medium', 'high', 'xhigh'] as const;
const ROLE_KEYS = ['chief', 'hand', 'adversary'] as const;

export function Frame({ c, children }: { c: ConfigDraft; children: React.ReactNode }) {
  const t = useT();
  if (c.loading || !c.data) return <Loading />;
  return (
    <>
      <RestartHint />
      {c.data.error && <Notice tone="bad" title={t.config.readErrorTitle} action={<Button small onClick={() => void window.antevoro.open('config')}>{t.config.openFile}</Button>}>{c.data.error}</Notice>}
      {children}
      <SaveBar dirty={c.dirty} saving={c.saving} onSave={() => void c.save()} onDiscard={c.discard} hint={t.settings.saveBar.afterRestart} />
    </>
  );
}

export const Bool = ({ c, section, name, disabled }: { c: ConfigDraft; section: string; name: string; disabled?: boolean }) => <Toggle value={!!c.get<boolean>(section, name)} disabled={disabled} onChange={(v) => c.set(section, name, v)} />;
export const List = ({ c, section, name, placeholder, mono = true, onPick }: { c: ConfigDraft; section: string; name: string; placeholder: string; mono?: boolean; onPick?: () => Promise<string | null> }) => (
  <ListInput value={c.get<string[]>(section, name) ?? []} onChange={(v) => c.set(section, name, v)} placeholder={placeholder} mono={mono} onPick={onPick} />
);

export function ModelSettings() {
  const c = useConfigDraft();
  const tc = useT().config;
  const effort = EFFORT_KEYS.map((value) => ({ value, label: tc.effort[value] }));
  return (
    <Frame c={c}>
      {ROLE_KEYS.map((key) => {
        const r = tc.roles[key];
        return (
          <Section key={key} title={r.label} hint={r.hint}>
            <Row label={tc.modelLabel}><TextInput mono className="w-full sm:w-64" value={c.get<string>(`models.${key}`, 'model') ?? ''} onChange={(v) => c.set(`models.${key}`, 'model', v.trim())} /></Row>
            <Row label={tc.providerLabel} hint={tc.providerHint}><TextInput mono className="w-full sm:w-64" value={c.get<string>(`models.${key}`, 'provider') ?? ''} onChange={(v) => c.set(`models.${key}`, 'provider', v.trim())} /></Row>
            <Row label={tc.effortLabel} hint={tc.effortHint}><Select value={c.get<string>(`models.${key}`, 'effort') ?? ''} options={effort} className="w-40" onChange={(v) => c.set(`models.${key}`, 'effort', v || null)} /></Row>
          </Section>
        );
      })}
      <Section title={tc.contextTitle}>
        <Row label={tc.rotateLabel} hint={tc.rotateHint}>
          <Toggle value={c.get<string>('chief', 'rotate') !== 'never'} onChange={(v) => c.set('chief', 'rotate', v ? 'daily' : 'never')} />
        </Row>
      </Section>
    </Frame>
  );
}

export function WorkspaceSettings({ go }: { go: (to: string) => void }) {
  const tc = useT().config;
  const c = useConfigDraft();
  const o = useQuery('overview', null);
  const repos = o.data?.repos ?? [];
  const roots = c.get<string[]>('workspaces', 'roots') ?? [];
  const onboardingReady = o.data && !o.data.hasData && c.data?.exists && roots.length > 0 && c.dirty === 0;

  return (
    <Frame c={c}>
      {onboardingReady && (
        <Notice tone="ok" title={tc.workspaceReadyTitle} action={<Button small variant="primary" onClick={() => go('settings/service')}>{tc.workspaceReadyAction}</Button>}>
          {tc.workspaceReadyBody}
        </Notice>
      )}
      <Section title={tc.workspaceTitle} hint={tc.workspaceHint}>
        <List c={c} section="workspaces" name="roots" placeholder="~/work" onPick={pickDir} />
      </Section>
      <Section title={tc.reposTitle(repos.length)} hint={tc.reposHint}>
        {repos.length ? <div className="flex flex-wrap gap-1.5">{repos.map((r) => <Badge key={r}>{r}</Badge>)}</div> : <div className="text-sm text-mute">{tc.reposEmpty}</div>}
      </Section>
    </Frame>
  );
}

export function PerceptionSettings() {
  const lang = useLang();
  const t = useT();
  const tc = t.config;
  const c = useConfigDraft();
  const p = useQuery('perception.get', null, ['perception']);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const on = !!c.get<boolean>('perception', 'enabled');
  const grant = async (what: 'browser' | 'accessibility') => {
    setBusy(what);
    try { const r = await call('perception.grant', { what }); toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? tc.perceptionGrantOk : tc.perceptionGrantFail, detail: r.detail }); } catch (e) { toast({ tone: 'bad', title: tc.perceptionGrantFail, detail: (e as Error).message }); }
    setBusy(null);
    p.reload();
  };
  const sep = lang === 'zh' ? '　' : ' · ';
  const axState = p.data?.accessibility === true ? tc.permGranted : p.data?.accessibility === false ? tc.permDenied : tc.permUnknown;
  return (
    <Frame c={c}>
      <Section title={tc.perceptionStatusTitle}>
        <div className="selectable text-sm leading-relaxed text-ink-soft">{p.data?.describe ?? t.common.loading}</div>
      </Section>
      <Section title={tc.perceptionTitle} hint={tc.perceptionHint}>
        <Row label={tc.perceptionEnabledLabel} hint={tc.perceptionEnabledHint}><Bool c={c} section="perception" name="enabled" /></Row>
        <Row label={tc.perceptionBrowserLabel} hint={tc.perceptionBrowserHint}><Bool c={c} section="perception" name="browser" disabled={!on} /></Row>
        <Row label={tc.perceptionTitlesLabel} hint={tc.perceptionTitlesHint}><Bool c={c} section="perception" name="titles" disabled={!on} /></Row>
        <Row label={tc.perceptionRetentionLabel}><NumberInput value={c.get<number>('perception', 'retention_days') ?? 14} min={1} max={3650} onChange={(v) => c.set('perception', 'retention_days', Math.round(v))} /></Row>
      </Section>
      <Section title={tc.sysPermTitle} hint={tc.sysPermHint}>
        <Row label={tc.permBrowserLabel} hint={Object.entries(p.data?.browsers ?? {}).map(([b, s]) => `${b.split('.').pop()} ${tc.browserState[s] ?? s}`).join(sep) || tc.permBrowserNone}>
          <Button busy={busy === 'browser'} disabled={!p.data?.alive} onClick={() => void grant('browser')}>{tc.requestGrant}</Button>
        </Row>
        <Row label={tc.permAxLabel} hint={tc.permAxHint(axState)}>
          <Button busy={busy === 'accessibility'} disabled={!p.data?.alive || p.data.accessibility === true} onClick={() => void grant('accessibility')}>{tc.requestGrant}</Button>
        </Row>
      </Section>
      <Section title={tc.lookTitle} hint={tc.lookHint}>
        <Row label={tc.lookBrowserLabel} hint={tc.lookBrowserHint}><Bool c={c} section="perception" name="look_browser" disabled={!on} /></Row>
        <Row label={tc.lookTerminalLabel} hint={tc.lookTerminalHint}><Bool c={c} section="perception" name="look_terminal" disabled={!on} /></Row>
        <Row label={tc.lookEditorLabel} hint={tc.lookEditorHint}><Bool c={c} section="perception" name="look_editor" disabled={!on} /></Row>
        <Row label={tc.lookChatLabel} hint={tc.lookChatHint}><Bool c={c} section="perception" name="look_chat" disabled={!on} /></Row>
        <Row label={tc.lookOtherLabel}><Bool c={c} section="perception" name="look_other" disabled={!on} /></Row>
        <Row label={tc.lookScreenLabel} hint={tc.lookScreenHint}><Bool c={c} section="perception" name="look_screen" disabled={!on} /></Row>
      </Section>
      <Section title={tc.excludedAppsTitle} hint={tc.excludedAppsHint}>
        <List c={c} section="perception" name="excluded_apps" placeholder={tc.excludedAppsPlaceholder} mono={false} />
      </Section>
      <Section title={tc.excludedHostsTitle} hint={tc.excludedHostsHint}>
        <List c={c} section="perception" name="excluded_hosts" placeholder="example.com" />
      </Section>
    </Frame>
  );
}

export function ReachSettings() {
  const tc = useT().config;
  const c = useConfigDraft();
  const toast = useToast();
  const [picker, setPicker] = useState<{ apps: RunningApp[]; error: string | null } | null>(null);
  const list = (key: string) => c.get<string[]>('landing', key) ?? [];
  const add = (key: 'allowed_apps' | 'denied_apps', v: string) => { const cur = list(key); if (!cur.includes(v)) c.set('landing', key, [...cur, v]); };
  const openPicker = async () => {
    try { setPicker(await call('apps.running', null)); } catch (e) { toast({ tone: 'bad', title: tc.reachListError, detail: (e as Error).message }); }
  };
  const hosts = list('allowed_hosts'), apps = list('allowed_apps');
  const proxyOn = c.get<boolean>('hands', 'network_proxy') !== false;
  const sockets = c.get<string[]>('hands', 'allow_unix_sockets') ?? [];
  return (
    <Frame c={c}>
      <Section title={tc.allowedHostsTitle} hint={tc.allowedHostsHint} actions={hosts.includes('*') ? null : <Button small variant="ghost" onClick={() => c.set('landing', 'allowed_hosts', ['*'])}>{tc.allowAllBtn}</Button>}>
        <List c={c} section="landing" name="allowed_hosts" placeholder={tc.allowedHostsPlaceholder} />
      </Section>
      <Section title={tc.deniedHostsTitle} hint={tc.deniedHostsHint}>
        <List c={c} section="landing" name="denied_hosts" placeholder="corp.example.com" />
      </Section>
      <Section title={tc.allowedAppsTitle} hint={tc.allowedAppsHint} actions={<Button small variant="ghost" onClick={() => void openPicker()}>{tc.pickRunningApps}</Button>}>
        <List c={c} section="landing" name="allowed_apps" placeholder={tc.allowedAppsPlaceholder} />
        <div className="mt-3">
          <Row label={tc.takeoverAfterLabel} hint={tc.takeoverAfterHint}>
            <NumberInput value={c.get<number>('landing', 'takeover_after_min') ?? 3} min={0} max={120} onChange={(v) => c.set('landing', 'takeover_after_min', Math.round(v))} />
          </Row>
        </div>
      </Section>
      <Section title={tc.deniedAppsTitle} hint={tc.deniedAppsHint}>
        <List c={c} section="landing" name="denied_apps" placeholder={tc.deniedAppsPlaceholder} />
      </Section>
      <Section title={tc.handNetTitle} hint={tc.handNetHint}>
        {!proxyOn && (
          <div className="mb-3">
            <Notice tone="warn" title={tc.proxyOffTitle}>
              {tc.proxyOffBody(sockets.length)}
            </Notice>
          </div>
        )}
        <Row label={tc.proxyLabel} hint={tc.proxyHint}>
          <Bool c={c} section="hands" name="network_proxy" />
        </Row>
        {proxyOn && (
          <Row stack label={tc.socketsLabel} hint={tc.socketsHint}>
            <List c={c} section="hands" name="allow_unix_sockets" placeholder="~/.docker/run" />
          </Row>
        )}
      </Section>
      {picker && (
        <Dialog title={tc.runningAppsDialog} wide onClose={() => setPicker(null)}>
          {picker.error ? <Notice tone="warn" title={tc.reachListError}>{picker.error}</Notice> : picker.apps.length === 0 ? <div className="py-6 text-center text-sm text-mute">{tc.runningAppsEmpty}</div> : (
            <div className="max-h-[60vh] space-y-1.5 overflow-auto">
              {picker.apps.map((a) => (
                <div key={a.bundle} className="flex items-center gap-3 rounded-xl bg-fill/80 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-ink">{a.name}</div>
                    <div className="truncate font-mono text-xs text-mute">{a.bundle}</div>
                  </div>
                  <Button small disabled={apps.includes(a.bundle)} onClick={() => { add('allowed_apps', a.bundle); toast({ tone: 'ok', title: tc.addedDraftTitle, detail: tc.saveToApply }); }}>{tc.allowBtn}</Button>
                  <Button small variant="ghost" disabled={list('denied_apps').includes(a.bundle)} onClick={() => { add('denied_apps', a.bundle); toast({ tone: 'ok', title: tc.addedDenyTitle, detail: tc.saveToApply }); }}>{tc.denyBtn}</Button>
                </div>
              ))}
            </div>
          )}
        </Dialog>
      )}
    </Frame>
  );
}

export function WebSettings({ go }: { go: (to: string) => void }) {
  const lang = useLang();
  const t = useT();
  const tc = t.config;
  const ta = t.activity;
  const c = useConfigDraft();
  const w = useQuery('web.get', null, ['wake', 'hands']);
  const [open, setOpen] = useState<string | null>(null);
  const on = !!c.get<boolean>('web', 'enabled');
  const calls = w.data?.calls ?? [];
  const sep = lang === 'zh' ? '：' : ': ';
  return (
    <Frame c={c}>
      <Section title={tc.webTitle} hint={tc.webHint}>
        <Row label={tc.webEnabledLabel}><Bool c={c} section="web" name="enabled" /></Row>
        <Row label={tc.webCapLabel} hint={tc.webCapHint}>
          <NumberInput value={c.get<number>('web', 'max_calls_per_day') ?? 400} min={1} max={5000} onChange={(v) => c.set('web', 'max_calls_per_day', Math.round(v))} />
        </Row>
      </Section>
      <Section title={tc.blockedDomainsTitle} hint={tc.blockedDomainsHint}>
        <List c={c} section="web" name="blocked_domains" placeholder="example.com" />
      </Section>
      <Section
        title={tc.recentWebTitle(w.data?.usedToday, w.data?.cap)}
        hint={tc.recentWebHint}
        actions={<Button small variant="ghost" onClick={() => go('activity/web')}>{tc.viewAllActivity}</Button>}
      >
        {!on && <div className="mb-2 text-sm text-mute">{tc.webOffNote}</div>}
        {calls.length ? (
          <div className="-mx-2 max-h-80 overflow-auto">
            {calls.slice(0, 30).map((r) => (
              <button key={r.id} type="button" onClick={() => setOpen(r.id)} className="no-drag flex w-full items-baseline gap-3 rounded-lg px-2 py-1.5 text-left text-sm transition-colors duration-150 hover:bg-hover active:bg-press">
                <span className="w-24 shrink-0 tabular-nums text-faint">{clock(r.ts, lang)}</span>
                <span className="w-14 shrink-0 text-mute">{r.by === 'chief' ? ta.actorChief : ta.actorHand}</span>
                <span className="min-w-0 flex-1 truncate text-ink-soft">{r.kind === 'search' ? ta.webSearch(r.input) : ta.webFetch(r.input)}</span>
                <span className="shrink-0 text-xs text-faint">{r.status !== 'ok' ? `${ta.webStatus[r.status] ?? r.status}${r.why ? `${sep}${r.why.slice(0, 24)}` : ''}` : r.kind === 'search' ? ta.webSources(r.sources) : r.cached ? ta.webCached : r.via === 'provider' ? ta.webViaProvider : ''}</span>
              </button>
            ))}
          </div>
        ) : <div className="text-sm text-mute">{tc.noWebCalls}</div>}
      </Section>
      {open && <WebRecordDialog id={open} onClose={() => setOpen(null)} />}
    </Frame>
  );
}

function WebRecordDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const wd = useT().activity.webDialog;
  const shown = useQuery('web.show', { id });
  return (
    <Dialog title={wd.title} wide onClose={onClose}>
      {shown.loading ? <Loading /> : <pre className="selectable max-h-[60vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink-soft">{shown.data?.text ?? wd.notFound}</pre>}
    </Dialog>
  );
}
