import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 常驻（architecture-v3 §1、§10）：launchd 的用户代理拉起 daemon，崩了重拉，登录即起。
// 没有 shell 环境，所以 key 要在 secrets/ 里，PATH 从安装那一刻的 shell 抄过来。

export const LABEL = 'co.antevoro.daemon';
const CLI = fileURLToPath(new URL('../cli/index.ts', import.meta.url));

export function plistPath(): string { return join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`); }

export interface PlistInput { home: string; node: string; path: string; cwd: string }

export function renderPlist(i: PlistInput): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const args = [i.node, '--experimental-strip-types', CLI, 'daemon', 'start', '--log', join(i.home, 'daemon.log')];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${esc(i.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(i.path)}</string>
    <key>ANTEVORO_HOME</key><string>${esc(i.home)}</string>
    <key>HOME</key><string>${esc(homedir())}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${esc(join(i.home, 'launchd.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(join(i.home, 'launchd.log'))}</string>
</dict>
</plist>
`;
}

const domain = () => `gui/${userInfo().uid}`;
const launchctl = (args: string[]): string => execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export function install(i: PlistInput): string {
  const path = plistPath();
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
  if (existsSync(path)) { try { launchctl(['bootout', `${domain()}/${LABEL}`]); } catch { /* 没在跑 */ } }
  writeFileSync(path, renderPlist(i));
  launchctl(['bootstrap', domain(), path]);
  return path;
}

export function uninstall(): boolean {
  const path = plistPath();
  try { launchctl(['bootout', `${domain()}/${LABEL}`]); } catch { /* 没在跑 */ }
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function restart(): void { launchctl(['kickstart', '-k', `${domain()}/${LABEL}`]); }

export function status(): { installed: boolean; running: boolean; pid: number | null; lastExit: string | null } {
  const installed = existsSync(plistPath());
  try {
    const out = launchctl(['print', `${domain()}/${LABEL}`]);
    const pid = /^\s*pid = (\d+)/m.exec(out);
    const exit = /^\s*last exit (?:code|reason) = (.+)$/m.exec(out);
    return { installed, running: !!pid, pid: pid ? Number(pid[1]) : null, lastExit: exit?.[1]?.trim() ?? null };
  } catch {
    return { installed, running: false, pid: null, lastExit: null };
  }
}
