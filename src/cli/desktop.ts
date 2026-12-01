import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANTEVORO_HOME } from '../shared/config.ts';
import { notify } from './shared.ts';

// antevoro desktop [页面] [--rebuild]：打开桌面端。已开着时经控制 socket 秒切前台并跳转，
// 没开时只在前端源码有改动才重编（省掉每次启动的构建等待）。

const control = createRequire(import.meta.url)('../desktop/shell/control.cjs') as {
  desktopSocketPath(home?: string): string;
  cleanRoute(raw: unknown): string;
};

function latestMtime(target: string): number {
  if (!existsSync(target)) return 0;
  const st = statSync(target);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const t = latestMtime(join(target, entry.name));
    if (t > max) max = t;
  }
  return max;
}

export function needsDesktopBuild(root: string): boolean {
  const out = join(root, 'dist', 'desktop', 'index.html');
  if (!existsSync(out)) return true;
  const built = statSync(out).mtimeMs;
  return latestMtime(join(root, 'src', 'desktop', 'ui')) > built || latestMtime(join(root, 'src', 'desktop', 'api.ts')) > built;
}

export function openRunningDesktop(sockPath: string, route: string, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    if (!existsSync(sockPath)) { resolve(false); return; }
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); resolve(ok); } };
    const sock = net.createConnection(sockPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('connect', () => { sock.write(`${JSON.stringify({ route })}\n`); });
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try { finish(!!JSON.parse(buf.slice(0, nl)).ok); } catch { finish(false); }
    });
    sock.on('error', () => finish(false));
    sock.on('close', () => finish(false));
  });
}

function desktopEnv(): NodeJS.ProcessEnv {
  const dirs = [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ?? '/usr/bin:/bin').split(':')];
  return { ...process.env, ANTEVORO_NODE: process.execPath, PATH: [...new Set(dirs.filter(Boolean))].join(':') };
}

function fail(title: string, msg: string, code = 1): never {
  console.log(msg);
  if (!process.stdout.isTTY) notify(title, msg);
  process.exit(code);
}

export async function launchDesktop(args: string[] = []): Promise<void> {
  const rebuild = args.includes('--rebuild');
  const route = control.cleanRoute(args.find((a) => !a.startsWith('-')) ?? '');
  if (!rebuild && await openRunningDesktop(control.desktopSocketPath(ANTEVORO_HOME), route)) return;

  const root = fileURLToPath(new URL('../..', import.meta.url));
  // 打包后的应用：没有 node_modules 里的 electron，直接开 .app（控制 socket 已先试过）
  const bundle = join(root, '..', '..', '..');
  if (!existsSync(join(root, 'node_modules', '.bin', 'electron')) && existsSync(join(bundle, 'Contents', 'Info.plist'))) {
    spawn('open', [bundle, ...(route ? ['--args', `--route=${route}`] : [])], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    return;
  }
  const bin = (name: string) => join(root, 'node_modules', '.bin', name);
  if (!existsSync(bin('electron')) || !existsSync(bin('vite'))) fail('打不开桌面端', `桌面端的依赖还没装：在 ${root} 里运行 pnpm install`);

  const env = desktopEnv();
  if (rebuild || needsDesktopBuild(root)) {
    const build = spawnSync(bin('vite'), ['build', '-c', join(root, 'src', 'desktop', 'ui', 'vite.config.ts'), '--logLevel', 'error'], { cwd: root, env, stdio: process.stdout.isTTY ? 'inherit' : 'pipe', encoding: 'utf8' });
    if (build.status !== 0) fail('界面没构建成', (build.stderr || build.stdout || '桌面端界面构建失败').trim(), build.status ?? 1);
  }
  const electronArgs = [join(root, 'src', 'desktop', 'shell', 'main.cjs'), ...(route ? [`--route=${route}`] : [])];
  spawn(bin('electron'), electronArgs, { cwd: root, env, detached: true, stdio: 'ignore' }).unref();
  if (process.stdout.isTTY) console.log('已打开 Antevoro（第一次打开要下载运行时，可能要等一会儿）');
}
