import { useState } from 'react';
import { call, quitApp } from '../../bridge.ts';
import { QUIT_BEHAVIOR_VALUES, setPrefs, usePrefs } from '../../appearance.ts';
import { useQuery } from '../../hooks.ts';
import { Button, Dot, Loading, Notice, Row, Section, Segmented, TextInput } from '../../components.tsx';
import { useLang, useT } from '../../i18n/index.ts';
import { Dialog, useToast } from '../../overlays.tsx';
import { RestartHint, markRestartNeeded } from './common.tsx';
import { UpdateSection } from '../../UpdateBanner.tsx';
import type { CheckView } from '../../../api.ts';

const CHECK_NAME_ZH: Record<string, string> = { 'CLI 通道': '和后台的连接', 'spool 积压': '排队没处理的请求', 常驻: '常驻服务', 钩子挂载: '终端钩子', 菜单栏: '菜单栏' };
const CHECK_NAME_EN: Record<string, string> = { 'CLI channel': 'Daemon connection', 'Spool backlog': 'Queued requests', 'Background service': 'Background service', 'Shell hook mount': 'Terminal hook', 'Menu bar': 'Menu bar' };

export function ServiceSettings({ go }: { go: (to: string) => void }) {
  const t = useT();
  const ts = t.system;
  const prefs = usePrefs();
  const s = useQuery('service.get', null, ['halt']);
  const o = useQuery('overview', null, ['halt']);
  const d = useQuery('doctor', null);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [quittingAll, setQuittingAll] = useState(false);
  const [quitBusy, setQuitBusy] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const quitOptions = QUIT_BEHAVIOR_VALUES.map((value) => ({ value, label: ts.quitBehaviors[value] }));
  const confirmQuitAll = async () => {
    setQuitBusy(true);
    try {
      await quitApp('all');
    } catch (e) {
      setQuitBusy(false);
      toast({ tone: 'bad', title: ts.actionFail, detail: (e as Error).message });
    }
  };
  const act = async (action: 'install' | 'restart' | 'uninstall') => {
    setBusy(action);
    try {
      const r = await call('service.do', { action });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? ts.actionOk[action] : ts.actionFail, detail: r.detail });
    } catch (e) { toast({ tone: 'bad', title: ts.actionFail, detail: (e as Error).message }); }
    setBusy(null);
    setRemoving(false);
    setTimeout(() => { void s.reload(); void o.reload(); void d.reload(); }, 1500);
  };
  const recheckDoctor = async () => {
    if (rechecking) return;
    setRechecking(true);
    try {
      const [r] = await Promise.all([
        d.reload(),
        new Promise((resolve) => setTimeout(resolve, 260)),
      ]);
      if (r.ok) {
        const issues = r.data.filter((c) => c.ok === false).length;
        toast({
          tone: issues ? 'warn' : 'ok',
          title: ts.doctorDone,
          detail: issues ? ts.doctorBroken(issues) : ts.doctorAllGood,
        });
      } else {
        toast({ tone: 'bad', title: ts.doctorFail, detail: r.error });
      }
    } finally {
      setRechecking(false);
    }
  };
  if (s.loading && !s.data) return <Loading />;
  const svc = s.data;
  const up = !!o.data?.daemon.up;
  const checks = d.data ?? [];
  const broken = checks.filter((c) => c.ok === false).length;
  return (
    <>
      <RestartHint />
      <Section title={ts.serviceTitle} hint={ts.serviceHint}>
        <div className="flex flex-wrap items-center gap-3 border-b border-line pb-3.5 pt-0.5">
          {up ? <Dot tone="ok" /> : <Dot hollow />}
          <div className="min-w-44 flex-1">
            <div className="text-base font-medium text-ink">{up ? ts.runningPid(o.data?.daemon.pid ?? null) : ts.notRunning}</div>
            <div className="mt-0.5 text-xs text-mute">{!svc ? '' : svc.installed ? ts.installedSub(svc.lastExit) : up ? ts.manualUpSub : ts.notInstalledSub}</div>
          </div>
          <div className="flex items-center gap-2">
            {svc && !svc.installed && <Button variant="primary" busy={busy === 'install'} onClick={() => void act('install')}>{ts.installStart}</Button>}
            {svc?.installed && <Button busy={busy === 'restart'} onClick={() => void act('restart')}>{ts.restart}</Button>}
            {svc?.installed && <Button variant="dangerSoft" onClick={() => setRemoving(true)}>{ts.stopRemove}</Button>}
          </div>
        </div>
        {svc && !svc.installed && up && <div className="mt-3"><Notice tone="neutral">{ts.manualNotice}</Notice></div>}
        <div className="pt-2.5">
          <Row label={ts.logLabel} hint={svc?.log}><Button onClick={() => void window.antevoro.open('log').then((err) => { if (err) toast({ tone: 'bad', title: ts.openLogError, detail: err }); })}>{ts.openLog}</Button></Row>
          <Row label={ts.homeLabel} hint={o.data?.home}><Button onClick={() => void window.antevoro.open('home')}>{ts.revealFinder}</Button></Row>
        </div>
      </Section>

      <Section title={ts.quitSectionTitle} hint={ts.quitSectionHint}>
        <Row label={ts.quitBehaviorLabel} hint={ts.quitBehaviorHint}>
          <Segmented value={prefs.quitBehavior} onChange={(quitBehavior) => void setPrefs({ quitBehavior })} options={quitOptions} />
        </Row>
        <Row label={ts.quitAllLabel} hint={ts.quitAllHint}>
          <Button variant="dangerSoft" onClick={() => setQuittingAll(true)}>{ts.quitAllBtn}</Button>
        </Row>
        <div className="pt-2.5 text-xs leading-relaxed text-mute">{ts.uninstallTip}</div>
      </Section>

      <UpdateSection />

      <Section
        title={ts.doctorTitle}
        hint={rechecking || (d.loading && !d.data) ? ts.doctorChecking : d.error ? ts.doctorFail : broken ? ts.doctorBroken(broken) : ts.doctorAllGood}
        actions={<Button small busy={rechecking} onClick={() => void recheckDoctor()}>{ts.recheck}</Button>}
        flush
      >
        {d.error && (
          <div className="border-b border-line p-4">
            <Notice tone="bad" title={ts.doctorFail}>{d.error}</Notice>
          </div>
        )}
        {d.loading && !d.data ? <Loading /> : (
          <div className={rechecking ? 'opacity-60 transition-opacity duration-150' : 'transition-opacity duration-150'}>
            {checks.map((c) => <CheckRow key={c.name} check={c} go={go} />)}
          </div>
        )}
      </Section>

      {removing && (
        <Dialog title={ts.removeDialogTitle} onClose={() => setRemoving(false)} footer={<><Button onClick={() => setRemoving(false)}>{t.common.cancel}</Button><Button variant="danger" busy={busy === 'uninstall'} onClick={() => void act('uninstall')}>{ts.stopRemove}</Button></>}>
          <p className="text-base leading-relaxed text-ink-soft">{ts.removeDialogBody}</p>
        </Dialog>
      )}

      {quittingAll && (
        <Dialog title={ts.quitAllDialogTitle} onClose={() => { if (!quitBusy) setQuittingAll(false); }} footer={<><Button disabled={quitBusy} onClick={() => setQuittingAll(false)}>{t.common.cancel}</Button><Button variant="danger" busy={quitBusy} onClick={() => void confirmQuitAll()}>{ts.quitAllBtn}</Button></>}>
          <p className="text-base leading-relaxed text-ink-soft">{ts.quitAllDialogBody}</p>
        </Dialog>
      )}
    </>
  );
}

function CheckRow({ check, go }: { check: CheckView; go: (to: string) => void }) {
  const lang = useLang();
  const ts = useT().system;
  const fixes: Array<{ match: RegExp; to: string; label: string }> = [
    { match: /密钥|API key/i, to: 'settings/secrets', label: ts.fixSecret },
    { match: /模型配置|Model config/i, to: 'settings/models', label: ts.fixModels },
    { match: /工作区|Workspace/i, to: 'settings/workspace', label: ts.fixWorkspace },
    { match: /飞书|Lark/i, to: 'settings/plugins/lark', label: ts.fixLark },
    { match: /辅助功能|Accessibility/i, to: 'settings/perception', label: ts.fixPerception },
  ];
  const inApp = check.ok === false ? fixes.find((f) => f.match.test(check.name)) : undefined;
  const nameMap = lang === 'zh' ? CHECK_NAME_ZH : CHECK_NAME_EN;
  return (
    <div className="flex items-start gap-3 border-b border-line px-5 py-3.5 last:border-b-0">
      <span className="mt-[0.45rem]"><Dot tone={check.ok === true ? 'ok' : check.ok === false ? 'bad' : 'neutral'} /></span>
      <div className="min-w-0 flex-1">
        <div className="text-base text-ink">{nameMap[check.name] ?? check.name}</div>
        <div className="selectable break-words text-xs leading-relaxed text-mute">{check.note}</div>
        {check.ok === false && check.fix && !inApp && <div className="selectable mt-1.5 break-all rounded-lg bg-fill px-2.5 py-1.5 font-mono text-xs text-ink-soft">{check.fix}</div>}
      </div>
      {inApp && <Button small onClick={() => go(inApp.to)}>{inApp.label}</Button>}
    </div>
  );
}

const NAME = /^[A-Z][A-Z0-9_]*$/;

export function SecretSettings({ go }: { go: (to: string) => void }) {
  const t = useT();
  const ts = t.system;
  const q = useQuery('secrets.list', null);
  const o = useQuery('overview', null);
  const toast = useToast();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const rows = q.data ?? [];
  const save = async () => {
    setBusy(true);
    try {
      await call('secrets.set', { name, value });
      setValue('');
      markRestartNeeded();
      toast({ tone: 'ok', title: ts.secretSavedTitle, detail: ts.secretSavedDetail });
      q.reload();
    } catch (e) { toast({ tone: 'bad', title: t.common.notSaved, detail: (e as Error).message }); }
    setBusy(false);
  };
  return (
    <>
      <RestartHint />
      {o.data && !o.data.hasData && rows.length > 0 && (
        <Notice tone="ok" title={ts.secretReadyTitle} action={<Button small variant="primary" onClick={() => go('settings/workspace')}>{ts.secretReadyAction}</Button>}>
          {ts.secretReadyBody}
        </Notice>
      )}
      <Section title={ts.secretsTitle} hint={ts.secretsHint}>
        {q.loading && !q.data ? <Loading /> : !rows.length ? <Notice tone="warn" title={ts.noSecretsTitle}>{ts.noSecretsBody}</Notice> : rows.map((r) => (
          <div key={r.name} className="flex flex-wrap items-center gap-3 border-b border-line py-2.5 last:border-b-0">
            <Dot tone={r.mode === '600' ? 'ok' : 'bad'} />
            <span className="selectable min-w-0 flex-1 truncate font-mono text-xs text-ink">{r.name}</span>
            <span className="text-xs text-mute">{r.mode === '600' ? ts.secretModeOk : ts.secretModeBad(r.mode)}</span>
            <Button small variant="ghost" onClick={() => { setName(r.name); setValue(''); }}>{ts.replaceBtn}</Button>
          </div>
        ))}
      </Section>
      <Section title={rows.some((r) => r.name === name) ? ts.replaceKeyTitle : ts.addKeyTitle}>
        <Row label={ts.envNameLabel} hint={NAME.test(name) ? ts.envNameHintValid : ts.envNameHintInvalid}><TextInput mono className="w-full sm:w-72" value={name} onChange={(v) => setName(v.trim())} placeholder="YOUR_PROVIDER_API_KEY" /></Row>
        <Row label={ts.keyValueLabel}><TextInput mono type="password" className="w-full sm:w-72" value={value} onChange={setValue} onEnter={() => { if (NAME.test(name) && value.trim()) void save(); }} placeholder={ts.keyValuePlaceholder} /></Row>
        <div className="mt-3 flex justify-end"><Button variant="primary" busy={busy} disabled={!NAME.test(name) || !value.trim()} onClick={() => void save()}>{ts.saveKeyBtn}</Button></div>
      </Section>
    </>
  );
}
