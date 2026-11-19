import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// antevoro desktop：打开桌面端。界面每次现构建（不到一秒），壳在后台跑，命令行立刻还给你。

export function launchDesktop(): void {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const bin = (name: string) => join(root, 'node_modules', '.bin', name);
  if (!existsSync(bin('electron')) || !existsSync(bin('vite'))) { console.log(`桌面端的依赖还没装：在 ${root} 里运行 pnpm install`); process.exit(1); }
  const build = spawnSync(bin('vite'), ['build', '-c', join(root, 'src', 'desktop', 'ui', 'vite.config.ts'), '--logLevel', 'error'], { cwd: root, stdio: 'inherit' });
  if (build.status !== 0) { console.log('界面没构建成，桌面端没有打开'); process.exit(build.status ?? 1); }
  spawn(bin('electron'), [join(root, 'src', 'desktop', 'shell', 'main.cjs')], { cwd: root, detached: true, stdio: 'ignore' }).unref();
  console.log('已打开 Antevoro（第一次打开要下载运行时，可能要等一会儿）');
}
