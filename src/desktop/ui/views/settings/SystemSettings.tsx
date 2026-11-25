import { useState } from 'react';
import { call } from '../../bridge.ts';
import { useQuery } from '../../hooks.ts';
import { Button, Dot, Loading, Notice, Row, Section, TextInput } from '../../components.tsx';
import { Dialog, useToast } from '../../overlays.tsx';
import { IconRefresh } from '../../icons.tsx';
import { RestartHint, markRestartNeeded } from './common.tsx';
import type { CheckView } from '../../../api.ts';

// 运行与密钥：让它常驻、看它哪一段没接上、填模型密钥，并在首次引导时串起下一步。

const CHECK_NAME: Record<string, string> = { 'CLI 通道': '和后台的连接', 'spool 积压': '排队没处理的请求', 常驻: '常驻服务', 钩子挂载: '终端钩子', 菜单栏的读者: '菜单栏' };

const FIX_IN_APP: Array<{ match: RegExp; to: string; label: string }> = [
  { match: /密钥/, to: 'settings/secrets', label: '去填密钥' },
  { match: /工作区/, to: 'settings/workspace', label: '去设置工作区' },
  { match: /飞书/, to: 'settings/lark', label: '去飞书设置' },
];

const ACTION_OK_TITLE: Record<'install' | 'restart' | 'uninstall', string> = {
  install: '常驻服务已安装并启动',
  restart: '正在重新启动常驻服务',
  uninstall: '常驻服务已停止并移除',
};

export function ServiceSettings({ go }: { go: (to: string) => void }) {
  const s = useQuery('service.get', null, ['halt']);
  const o = useQuery('overview', null, ['halt']);
  const d = useQuery('doctor', null);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const act = async (action: 'install' | 'restart' | 'uninstall') => {
    setBusy(action);
    try {
      const r = await call('service.do', { action });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? ACTION_OK_TITLE[action] : '操作未成功', detail: r.detail });
    } catch (e) { toast({ tone: 'bad', title: '操作未成功', detail: (e as Error).message }); }
    setBusy(null);
    setRemoving(false);
    setTimeout(() => { s.reload(); o.reload(); d.reload(); }, 1500);
  };
  if (s.loading && !s.data) return <Loading />;
  const svc = s.data;
  const up = !!o.data?.daemon.up;
  const checks = d.data ?? [];
  const broken = checks.filter((c) => c.ok === false).length;
  return (
    <>
      <RestartHint />
      <Section title="常驻运行" hint="装成系统的常驻服务：登录后自动运行，意外退出会被重新拉起。">
        <div className="flex flex-wrap items-center gap-3 border-b border-line pb-3.5 pt-0.5">
          {up ? <Dot tone="ok" /> : <Dot hollow />}
          <div className="min-w-44 flex-1">
            <div className="text-base font-medium text-ink">{up ? `正在运行（进程 ${o.data?.daemon.pid}）` : '没在运行'}</div>
            <div className="mt-0.5 text-xs text-mute">{!svc ? '' : svc.installed ? `常驻服务已安装${svc.lastExit && svc.lastExit !== '0' ? ` · 上次异常退出（${svc.lastExit}）` : ''}` : up ? '是在终端里手动启动的，没有装成常驻服务：关掉那个终端它就停了' : '还没有装成常驻服务'}</div>
          </div>
          <div className="flex items-center gap-2">
            {svc && !svc.installed && <Button variant="primary" busy={busy === 'install'} onClick={() => void act('install')}>安装并启动</Button>}
            {svc?.installed && <Button busy={busy === 'restart'} onClick={() => void act('restart')}>重新启动</Button>}
            {svc?.installed && <Button variant="dangerSoft" onClick={() => setRemoving(true)}>停止并移除</Button>}
          </div>
        </div>
        {svc && !svc.installed && up && <div className="mt-3"><Notice tone="neutral">要改成常驻：先在那个终端里把它停掉，再点“安装并启动”，避免两份同时运行。</Notice></div>}
        <div className="pt-2.5">
          <Row label="运行日志" hint={svc?.log}><Button onClick={() => void window.antevoro.open('log').then((err) => { if (err) toast({ tone: 'bad', title: '打不开', detail: err }); })}>打开日志</Button></Row>
          <Row label="数据目录" hint={o.data?.home}><Button onClick={() => void window.antevoro.open('home')}>在访达中显示</Button></Row>
        </div>
      </Section>

      <Section title="体检" hint={d.loading && !d.data ? '检查中…' : broken ? `${broken} 处没接上` : '全部接上了'} actions={<Button small onClick={d.reload}><IconRefresh size={12} />重新检查</Button>} flush>
        {d.loading && !d.data ? <Loading /> : checks.map((c) => <CheckRow key={c.name} check={c} go={go} />)}
      </Section>

      {removing && (
        <Dialog title="停止并移除常驻服务" onClose={() => setRemoving(false)} footer={<><Button onClick={() => setRemoving(false)}>取消</Button><Button variant="danger" busy={busy === 'uninstall'} onClick={() => void act('uninstall')}>停止并移除</Button></>}>
          <p className="text-base leading-relaxed text-ink-soft">它会立刻停止运行，之后登录也不再自动启动。数据、记忆、收件箱都留着，重新安装就接着用。</p>
        </Dialog>
      )}
    </>
  );
}

function CheckRow({ check, go }: { check: CheckView; go: (to: string) => void }) {
  const inApp = check.ok === false ? FIX_IN_APP.find((f) => f.match.test(check.name)) : undefined;
  return (
    <div className="flex items-start gap-3 border-b border-line px-5 py-3.5 last:border-b-0">
      <span className="mt-[0.45rem]"><Dot tone={check.ok === true ? 'ok' : check.ok === false ? 'bad' : 'neutral'} /></span>
      <div className="min-w-0 flex-1">
        <div className="text-base text-ink">{CHECK_NAME[check.name] ?? check.name}</div>
        <div className="selectable break-words text-xs leading-relaxed text-mute">{check.note}</div>
        {check.ok === false && check.fix && !inApp && <div className="selectable mt-1.5 break-all rounded-lg bg-fill px-2.5 py-1.5 font-mono text-xs text-ink-soft">{check.fix}</div>}
      </div>
      {inApp && <Button small onClick={() => go(inApp.to)}>{inApp.label}</Button>}
    </div>
  );
}

const NAME = /^[A-Z][A-Z0-9_]*$/;
const DEFAULT_NAME = 'ANTEVORO_MODELBEST_API_KEY';

export function SecretSettings({ go }: { go: (to: string) => void }) {
  const q = useQuery('secrets.list', null);
  const o = useQuery('overview', null);
  const toast = useToast();
  const [name, setName] = useState(DEFAULT_NAME);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const rows = q.data ?? [];
  const save = async () => {
    setBusy(true);
    try {
      await call('secrets.set', { name, value });
      setValue('');
      markRestartNeeded();
      toast({ tone: 'ok', title: '密钥已保存', detail: '只存在这台电脑上，权限设成了仅你可读。' });
      q.reload();
    } catch (e) { toast({ tone: 'bad', title: '没有保存', detail: (e as Error).message }); }
    setBusy(false);
  };
  return (
    <>
      <RestartHint />
      {o.data && !o.data.hasData && rows.length > 0 && (
        <Notice tone="ok" title="密钥已就绪" action={<Button small variant="primary" onClick={() => go('settings/workspace')}>下一步：设置工作区</Button>}>
          密钥已安全保存在本机。接下来告诉 Antevoro 要看管哪些项目目录。
        </Notice>
      )}
      <Section title="模型密钥" hint="它思考要调用模型服务。密钥存成这台电脑上只有你能读的文件，只在启动时交给模型引擎；保存之后界面不会再显示它。">
        {q.loading && !q.data ? <Loading /> : !rows.length ? <Notice tone="warn" title="还没有密钥">没有密钥它连不上模型，醒不过来。</Notice> : rows.map((r) => (
          <div key={r.name} className="flex flex-wrap items-center gap-3 border-b border-line py-2.5 last:border-b-0">
            <Dot tone={r.mode === '600' ? 'ok' : 'bad'} />
            <span className="selectable min-w-0 flex-1 truncate font-mono text-xs text-ink">{r.name}</span>
            <span className="text-xs text-mute">{r.mode === '600' ? '已保存' : `文件权限 ${r.mode}：别的用户也能读，重新保存一次会修好`}</span>
            <Button small variant="ghost" onClick={() => { setName(r.name); setValue(''); }}>换一个</Button>
          </div>
        ))}
      </Section>
      <Section title={rows.some((r) => r.name === name) ? '更换密钥' : '添加密钥'}>
        <Row label="环境变量名" hint={NAME.test(name) ? '模型服务认的环境变量名。默认模型服务用这个名字' : '只能用大写字母、数字、下划线'}><TextInput mono className="w-full sm:w-72" value={name} onChange={(v) => setName(v.trim())} /></Row>
        <Row label="密钥"><TextInput mono type="password" className="w-full sm:w-72" value={value} onChange={setValue} onEnter={() => { if (NAME.test(name) && value.trim()) void save(); }} placeholder="粘贴密钥" /></Row>
        <div className="mt-3 flex justify-end"><Button variant="primary" busy={busy} disabled={!NAME.test(name) || !value.trim()} onClick={() => void save()}>保存密钥</Button></div>
      </Section>
    </>
  );
}
