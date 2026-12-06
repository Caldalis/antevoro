import type { Store } from '../store/repo.ts';
import { modelReady, type AntevoroConfig } from '../shared/config.ts';
import { Workspace } from '../daemon/workspace.ts';
import { channelStatus } from '../daemon/introspection.ts';
import { gatewayFrom } from '../daemon/reachability.ts';
import { listSecrets, secretsDir } from '../daemon/secrets.ts';
import { ping } from './client.ts';
import * as launchd from '../daemon/launchd.ts';
import { readHalt } from '../daemon/halt.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

// antevoro doctor（2026-11-17）：一次把所有"接线"核对完。这段时间的失败大多不是模型的问题，是通道没接上——
// 菜单栏没装、钩子没 source、scope 没授、PATH 里没有命令。status 说现状，doctor 说哪一段断了、怎么接。
// 只读：不装、不授权、不改配置，把 fix 打出来让人决定。

export interface Check { ok: boolean | null; name: string; note: string; fix?: string }

export async function runDoctor(store: Store, cfg: AntevoroConfig): Promise<string[]> {
  const checks = await collectChecks(store, cfg);
  const broken = checks.filter((c) => c.ok === false).length;
  const lines = checks.map((c) => `${c.ok === true ? '✓' : c.ok === false ? '✗' : '·'} ${c.name}：${c.note}${c.ok === false && c.fix ? `\n    接上：${c.fix}` : ''}`);
  return [broken ? `体检：${broken} 处没接上` : '体检：全部接上了', ...lines];
}

// 结构化的体检结果：CLI 渲染成行，桌面端直接画
export async function collectChecks(store: Store, cfg: AntevoroConfig): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (ok: boolean | null, name: string, note: string, fix?: string) => checks.push({ ok, name, note, fix });

  // 密钥
  const secrets = listSecrets(cfg.home);
  const loose = secrets.filter((s) => s.mode !== '600');
  if (!secrets.length) add(false, '模型密钥', `${secretsDir(cfg.home)} 里没有密钥`, 'echo "$KEY" | antevoro secrets set YOUR_PROVIDER_API_KEY');
  else if (loose.length) add(false, '模型密钥', `${loose.map((s) => `${s.name} 权限 ${s.mode}`).join('、')}`, 'chmod 600 ~/.antevoro/secrets/*');
  else add(true, '模型密钥', `${secrets.map((s) => s.name).join('、')}（0600）`);

  // 模型：没填就醒不来
  if (!modelReady(cfg.models.chief)) add(false, '模型配置', '还没填心智用的模型和提供方', '在 设置 → 模型 里填；或写 ~/.antevoro/config.toml 的 [models.chief] model / provider（提供方在 ~/.antevoro/codex/config.toml 里定义，见文件里的注释示例）');
  else add(true, '模型配置', `${cfg.models.chief.model}（${cfg.models.chief.provider}）`);

  // 网关：一次 TCP 握手，不调模型
  const gw = gatewayFrom(join(cfg.home, 'codex', 'config.toml'));
  if (!gw) add(false, '模型网关', 'codex/config.toml 里没有提供方的 base_url', '在 ~/.antevoro/codex/config.toml 里给用的提供方写 [model_providers.<名字>] 的 base_url（文件里有注释示例）');
  else {
    const up = await tcp(gw.host, gw.port);
    add(up, '模型网关', `${gw.host}:${gw.port} ${up ? '握手通' : '连不上'}`, up ? undefined : '先看 VPN；daemon 自己会按 10/20/40/80 分钟退避重试，网关一连上排着队的事就补');
  }

  // 常驻
  const svc = launchd.status();
  if (!svc.installed) add(false, '常驻', '没装 launchd 代理', 'antevoro service install');
  else if (!svc.running) add(false, '常驻', `装了但没在跑${svc.lastExit ? `（上次退出 ${svc.lastExit}）` : ''}`, 'antevoro service restart；反复退出看 ~/.antevoro/daemon.log 尾部');
  else add(true, '常驻', `pid ${svc.pid}`);

  // CLI 通道与 spool 积压
  const pong = await ping(cfg.home);
  add(!!pong, 'CLI 通道', pong ? `socket 通（pid ${pong.pid}）` : 'socket 不通，命令落到 spool/ 排队', pong ? undefined : 'daemon 在跑还这样，看 socket 路径有没有被别的进程占着');
  const backlog = countFiles(join(cfg.home, 'spool'));
  if (backlog > 5) add(false, 'spool 积压', `${backlog} 个文件没被处理`, 'daemon 一起来就会消化；一直在涨说明卡在某个唤醒里，看 daemon.log');
  else add(true, 'spool 积压', `${backlog} 个文件`);

  // 梯子每一档：接线与送达分开（和自省的账同一份计算）
  for (const c of channelStatus(store, cfg.home, new Date(), 7)) {
    add(c.ok, c.tier !== null ? `第 ${c.tier} 档 ${c.name}` : c.name, c.note, c.ok === false ? fixForChannel(c.name) : undefined);
  }

  // 钩子文件在、但 ~/.zshrc 没 source 等于没接
  const zshrc = join(homedir(), '.zshrc');
  const sourced = existsSync(zshrc) && /hook\.zsh/.test(readFileSync(zshrc, 'utf8'));
  add(sourced, '钩子挂载', sourced ? '~/.zshrc 里有 source' : '~/.zshrc 没 source 钩子；文件再好也不会跑', `echo '[ -r "$HOME/.antevoro/hook.zsh" ] && source "$HOME/.antevoro/hook.zsh"' >> ~/.zshrc`);

  // 菜单栏的读者
  let pluginDir: string | null = null;
  try { pluginDir = execFileSync('defaults', ['read', 'com.ameba.SwiftBar', 'PluginDirectory'], { encoding: 'utf8' }).trim(); } catch { /* 没装 */ }
  add(pluginDir !== null, '菜单栏的读者', pluginDir !== null ? `SwiftBar 插件目录 ${pluginDir}` : '没有程序在读 badge.txt：第 1 档对用户等于不存在', pluginDir === null ? 'brew install --cask swiftbar && defaults write com.ameba.SwiftBar PluginDirectory -string "$PWD/menubar"' : undefined);

  // 工作区
  const ws = new Workspace(cfg.workspaces.roots);
  const missingRoots = ws.roots.filter((r) => !existsSync(r));
  if (missingRoots.length) add(false, '工作区', `${missingRoots.join('、')} 不存在`, '改 ~/.antevoro/config.toml 的 [workspaces] roots');
  else {
    const repos = ws.repos(true);
    const names = repos.map((r) => r.name);
    add(repos.length > 0, '工作区', `${ws.describe()}；${repos.length} 个仓库${names.length > 8 ? `（${names.slice(0, 6).join('、')} 等）` : `：${names.join('、')}`}`, repos.length ? undefined : 'roots 里没有 git 仓库：派 worktree 手会一直被拒');
  }

  const halt = readHalt(store);
  if (halt) add(false, '紧急停止', halt.why, 'antevoro resume');
  return checks;
}

function fixForChannel(name: string): string | undefined {
  if (name.includes('badge')) return '收件箱有未读时它才会被写；收件箱有东西却一直没写，看 daemon.log';
  if (name.includes('zsh')) return 'antevoro hook zsh > ~/.antevoro/hook.zsh，再在 ~/.zshrc 里 source';
  if (name.includes('飞书')) return 'antevoro lark grant';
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

function countFiles(dir: string): number {
  try { return readdirSync(dir).length; } catch { return 0; }
}
