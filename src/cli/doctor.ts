import type { Store } from '../store/repo.ts';
import { modelReady, type AntevoroConfig } from '../shared/config.ts';
import { readLanguage, type Lang } from '../shared/locale.ts';
import { Workspace } from '../daemon/workspace.ts';
import { channelStatus } from '../daemon/introspection.ts';
import { gatewayFrom } from '../daemon/reachability.ts';
import { listSecrets, secretsDir } from '../daemon/secrets.ts';
import { ping } from './client.ts';
import { readPerception } from './status.ts';
import * as launchd from '../daemon/launchd.ts';
import { tccSubjectName } from '../daemon/perception.ts';
import { readHalt } from '../daemon/halt.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Check { ok: boolean | null; name: string; note: string; fix?: string }

export async function runDoctor(store: Store, cfg: AntevoroConfig, lang: Lang = readLanguage(cfg.home)): Promise<string[]> {
  const checks = await collectChecks(store, cfg, lang);
  const broken = checks.filter((c) => c.ok === false).length;
  if (lang === 'zh') {
    const lines = checks.map((c) => `${c.ok === true ? '✓' : c.ok === false ? '✗' : '·'} ${c.name}：${c.note}${c.ok === false && c.fix ? `\n    接上：${c.fix}` : ''}`);
    return [broken ? `体检：${broken} 处没接上` : '体检：全部接上了', ...lines];
  }
  const lines = checks.map((c) => `${c.ok === true ? '✓' : c.ok === false ? '✗' : '·'} ${c.name}: ${c.note}${c.ok === false && c.fix ? `\n    Fix: ${c.fix}` : ''}`);
  return [broken ? `Diagnostics: ${broken} ${broken === 1 ? 'issue' : 'issues'} found` : 'Diagnostics: all connected', ...lines];
}

export async function collectChecks(store: Store, cfg: AntevoroConfig, lang: Lang = readLanguage(cfg.home)): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (ok: boolean | null, name: string, note: string, fix?: string) => checks.push({ ok, name, note, fix });
  const zh = lang === 'zh';

  const secrets = listSecrets(cfg.home);
  const loose = secrets.filter((s) => s.mode !== '600');
  if (!secrets.length) {
    add(false, zh ? '模型密钥' : 'Model API keys', zh ? `${secretsDir(cfg.home)} 里没有密钥` : `No keys found in ${secretsDir(cfg.home)}`, 'echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY');
  } else if (loose.length) {
    add(false, zh ? '模型密钥' : 'Model API keys', zh ? `${loose.map((s) => `${s.name} 权限 ${s.mode}`).join('、')}` : loose.map((s) => `${s.name} mode ${s.mode}`).join(', '), 'chmod 600 ~/.antevoro/secrets/*');
  } else {
    add(true, zh ? '模型密钥' : 'Model API keys', `${secrets.map((s) => s.name).join(zh ? '、' : ', ')} (0600)`);
  }

  if (!modelReady(cfg.models.chief)) {
    add(
      false,
      zh ? '模型配置' : 'Model config',
      zh ? '还没填心智用的模型和提供方' : 'Chief model and provider are not configured yet',
      zh ? '在 设置 → 模型 里填；或写 ~/.antevoro/config.toml 的 [models.chief] model / provider（提供方在 ~/.antevoro/codex/config.toml 里定义，见文件里的注释示例）' : 'Configure in Settings → Models, or set [models.chief] model / provider in ~/.antevoro/config.toml (define providers in ~/.antevoro/codex/config.toml)',
    );
  } else {
    add(true, zh ? '模型配置' : 'Model config', `${cfg.models.chief.model} (${cfg.models.chief.provider})`);
  }

  const gw = gatewayFrom(join(cfg.home, 'codex', 'config.toml'), cfg.models.chief.provider);
  if (!gw) {
    add(
      false,
      zh ? '模型网关' : 'Model gateway',
      zh ? 'codex/config.toml 里没有提供方的 base_url' : 'No provider base_url configured in codex/config.toml',
      zh ? '在 ~/.antevoro/codex/config.toml 里给用的提供方写 [model_providers.<名字>] 的 base_url（文件里有注释示例）' : 'Add base_url under [model_providers.<name>] in ~/.antevoro/codex/config.toml (see commented example in file)',
    );
  } else {
    const up = await tcp(gw.host, gw.port);
    add(
      up,
      zh ? '模型网关' : 'Model gateway',
      zh ? `${gw.host}:${gw.port} ${up ? '握手通' : '连不上'}` : `${gw.host}:${gw.port} ${up ? 'reachable' : 'unreachable'}`,
      up ? undefined : (zh ? '先看 VPN；daemon 自己会按 10/20/40/80 分钟退避重试，网关一连上排着队的事就补' : 'Check your network/VPN; Antevoro backs off automatically and catches up once reachable'),
    );
  }

  const svc = launchd.status();
  if (!svc.installed) add(false, zh ? '常驻' : 'Background service', zh ? '没装 launchd 代理' : 'LaunchAgent not installed', 'antevoro service install');
  else if (!svc.running) add(false, zh ? '常驻' : 'Background service', zh ? `装了但没在跑${svc.lastExit ? `（上次退出 ${svc.lastExit}）` : ''}` : `Installed but not running${svc.lastExit ? ` (last exit ${svc.lastExit})` : ''}`, zh ? 'antevoro service restart；反复退出看 ~/.antevoro/daemon.log 尾部' : 'antevoro service restart; check ~/.antevoro/daemon.log if it keeps exiting');
  else add(true, zh ? '常驻' : 'Background service', `pid ${svc.pid}`);

  const program = svc.installed ? launchd.installedProgram() : null;
  for (const c of collectServiceDiagnostics(program, launchd.inspectAppSignature, lang)) checks.push(c);

  if (cfg.perception.enabled) {
    const perc = readPerception(cfg.home);
    if (perc?.alive && perc.accessibility === false) {
      const subject = tccSubjectName(program ?? process.execPath);
      const lookOn = Object.entries(cfg.perception.look).some(([k, v]) => k !== 'screen' && v);
      add(
        lookOn ? false : null,
        zh ? '辅助功能' : 'Accessibility',
        zh ? `未授权（窗口标题、主动读屏和桌面操作需要给 ${subject} 授权）` : `Not granted (window titles, active reading, and GUI actions require permission for ${subject})`,
        zh ? `运行 antevoro perception grant-accessibility，在“系统设置 → 隐私与安全性 → 辅助功能”勾上 ${subject}（若已勾但仍无效，先点“-”移除旧项再重加）` : `Run antevoro perception grant-accessibility and enable ${subject} in System Settings → Privacy & Security → Accessibility (if already enabled after an update, remove the stale entry with "-" and re-add it)`,
      );
    }
  }

  const pong = await ping(cfg.home);
  add(!!pong, zh ? 'CLI 通道' : 'CLI channel', pong ? (zh ? `socket 通（pid ${pong.pid}）` : `Socket connected (pid ${pong.pid})`) : (zh ? 'socket 不通，命令落到 spool/ 排队' : 'Socket unreachable; commands queue in spool/'), pong ? undefined : (zh ? 'daemon 在跑还这样，看 socket 路径有没有被别的进程占着' : 'If the service is running, check whether another process holds the socket'));

  const backlog = countFiles(join(cfg.home, 'spool'));
  if (backlog > 5) add(false, zh ? 'spool 积压' : 'Spool backlog', zh ? `${backlog} 个文件没被处理` : `${backlog} queued files pending`, zh ? 'daemon 一起来就会消化；一直在涨说明卡在某个唤醒里，看 daemon.log' : 'Drains once running; if growing, check daemon.log for a stalled wake');
  else add(true, zh ? 'spool 积压' : 'Spool backlog', zh ? `${backlog} 个文件` : `${backlog} files`);

  for (const c of channelStatus(store, cfg.home, new Date(), 7, lang)) {
    const name = c.tier !== null ? (zh ? `第 ${c.tier} 档 ${c.name}` : `Tier ${c.tier} · ${c.name}`) : c.name;
    add(c.ok, name, c.note, c.ok === false ? fixForChannel(c.name, lang) : undefined);
  }

  const zshrc = join(homedir(), '.zshrc');
  const sourced = existsSync(zshrc) && /hook\.zsh/.test(readFileSync(zshrc, 'utf8'));
  add(sourced, zh ? '钩子挂载' : 'Shell hook mount', sourced ? (zh ? '~/.zshrc 里有 source' : 'Sourced in ~/.zshrc') : (zh ? '~/.zshrc 没 source 钩子；文件再好也不会跑' : 'Not sourced in ~/.zshrc yet'), `echo '[ -r "$HOME/.antevoro/hook.zsh" ] && source "$HOME/.antevoro/hook.zsh"' >> ~/.zshrc`);

  const desktopAlive = await unixSocketAlive(join(cfg.home, 'desktop.sock'));
  add(
    desktopAlive ? true : null,
    zh ? '菜单栏' : 'Menu bar',
    desktopAlive
      ? (zh ? '桌面端原生菜单栏已连接' : 'Native desktop menu bar active')
      : (zh ? '桌面端未运行（打开 Antevoro 即可在顶部菜单栏显示状态与收件箱）' : 'Desktop app not running (open Antevoro to show status and inbox in the menu bar)'),
  );

  const ws = new Workspace(cfg.workspaces.roots);
  const missingRoots = ws.roots.filter((r) => !existsSync(r));
  if (missingRoots.length) {
    add(false, zh ? '工作区' : 'Workspaces', zh ? `${missingRoots.join('、')} 不存在` : `${missingRoots.join(', ')} not found`, zh ? '改 ~/.antevoro/config.toml 的 [workspaces] roots' : 'Update [workspaces] roots in Settings → Workspaces or ~/.antevoro/config.toml');
  } else {
    const repos = ws.repos(true);
    const names = repos.map((r) => r.name);
    const list = names.length > 8 ? (zh ? `（${names.slice(0, 6).join('、')} 等）` : ` (${names.slice(0, 6).join(', ')}, …)`) : names.length ? (zh ? `：${names.join('、')}` : `: ${names.join(', ')}`) : '';
    add(repos.length > 0, zh ? '工作区' : 'Workspaces', zh ? `${ws.describe()}；${repos.length} 个仓库${list}` : `${ws.describe()} · ${repos.length} ${repos.length === 1 ? 'repo' : 'repos'}${list}`, repos.length ? undefined : (zh ? 'roots 里没有 git 仓库：派 worktree 手会一直被拒' : 'No Git repositories found in roots'));
  }

  const halt = readHalt(store);
  if (halt) add(false, zh ? '紧急停止' : 'Emergency stop', halt.why, 'antevoro resume');
  return checks;
}

export function collectServiceDiagnostics(
  program: string | null,
  inspectSig: (appPath: string) => { adhoc: boolean; dr: string | null } | null,
  lang: Lang,
): Check[] {
  if (!program) return [];
  const zh = lang === 'zh';
  const out: Check[] = [];
  if (launchd.isBuildDirApp(program)) {
    out.push({
      ok: false,
      name: zh ? '常驻路径' : 'Service path',
      note: zh ? `常驻服务正指向构建目录 ${program}，下次重打包会被清空` : `LaunchAgent points to build output ${program}, which repackaging deletes`,
      fix: zh ? '将 Antevoro.app 安装到 /Applications 后打开它，并在 设置 → 运行 里重新安装常驻服务' : 'Install Antevoro.app into /Applications, open it from there, and reinstall the background service in Settings → Service',
    });
  }
  const appBundle = launchd.appBundleFromExec(program);
  if (appBundle) {
    const sig = inspectSig(appBundle);
    if (sig?.adhoc) {
      out.push({
        ok: false,
        name: zh ? '应用签名' : 'App signature',
        note: zh ? `${appBundle} 是 ad-hoc 签名（绑定单次构建 cdhash），每次升级都会丢失辅助功能与自动化权限` : `${appBundle} is ad-hoc signed (bound to per-build cdhash), so macOS Accessibility & Automation permissions reset on every update`,
        fix: zh ? '用稳定签名重新打包并安装（node scripts/package-app.mjs），之后在系统设置中重新勾一次权限即可跨版本保留' : 'Repackage and reinstall with stable signing (node scripts/package-app.mjs), then re-grant macOS permissions once to preserve them across updates',
      });
    }
  }
  return out;
}

function fixForChannel(name: string, lang: Lang): string | undefined {
  if (name.includes('badge')) return lang === 'zh' ? '收件箱有未读时它才会被写；收件箱有东西却一直没写，看 daemon.log' : 'Written when inbox has items; check daemon.log if inbox is non-empty';
  if (name.includes('zsh')) return lang === 'zh' ? 'antevoro hook zsh > ~/.antevoro/hook.zsh，再在 ~/.zshrc 里 source' : 'antevoro hook zsh > ~/.antevoro/hook.zsh, then source it in ~/.zshrc';
  if (name.includes('飞书') || name.includes('Lark')) return 'antevoro lark grant';
  return undefined;
}

async function tcp(host: string, port = 443): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port, timeout: 3000 });
    const done = (v: boolean) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

async function unixSocketAlive(sockPath: string): Promise<boolean> {
  if (!existsSync(sockPath)) return false;
  return new Promise((resolve) => {
    const s = connect({ path: sockPath });
    const timer = setTimeout(() => done(false), 1000);
    const done = (v: boolean) => { clearTimeout(timer); s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

function countFiles(dir: string): number {
  try { return readdirSync(dir).length; } catch { return 0; }
}
