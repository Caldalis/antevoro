import { execFile } from 'node:child_process';
import { mkdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolDef } from './types.ts';
import { obj, str, bool } from './types.ts';

// screenshot 工具：截取屏幕、窗口或应用，返回图片让心智看（vision）。
// macOS 用 screencapture，图片存临时目录，路径作为 inputImage 回给模型。

export const screenshot: ToolDef = {
  spec: {
    type: 'function', name: 'screenshot',
    description: '截取屏幕或应用窗口，返回图片给你看。用于：GUI 落地前检查界面、怀疑手改出的东西显示不对、调试视觉问题。图片会出现在你的下一次回复里。app 是应用名（如 Calculator、Safari）或 bundle id；window 是窗口选择模式（交互式，daemon 会选最前面的窗口）；display 是屏幕编号（1 主屏幕、2 副屏）；都不填截主屏幕。',
    inputSchema: obj({
      app: str('应用名或 bundle id，截这个应用的最前窗口'),
      window: bool('交互式窗口选择（截最前窗口）'),
      display: str('屏幕编号：1 主屏幕、2 副屏'),
      include_cursor: bool('是否包含光标，默认 false'),
    }),
  },
  async handle(a, ctx) {
    if (!ctx.home) return { ok: false, rejected: 'home 目录未设置' };
    const tmpDir = join(ctx.home, 'tmp', 'screenshots');
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
    const ts = Date.now();
    const filename = `screenshot-${ts}.png`;
    const path = join(tmpDir, filename);

    const args: string[] = ['-x']; // -x: 不播放声音
    if (a.include_cursor) args.push('-C');

    let targetDesc = '主屏幕';
    if (a.app) {
      // 截某个应用：先找窗口 ID，再截
      const appName = String(a.app).trim();
      try {
        const { stdout } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          execFile('osascript', ['-e', `tell application "System Events" to get the unix id of first process whose (name is "${appName.replace(/"/g, '\\"')}" or bundle identifier is "${appName.replace(/"/g, '\\"')}")`],
            { timeout: 5000 }, (err, stdout, stderr) => err ? reject(err) : resolve({ stdout, stderr }));
        });
        const pid = stdout.trim();
        if (!pid || !/^\d+$/.test(pid)) return { ok: false, rejected: `找不到应用 ${appName}（没在跑，或名字、bundle id 不对）` };
        args.push('-l', pid); // -l: 截这个进程的窗口
        targetDesc = appName;
      } catch (e) {
        return { ok: false, rejected: `查应用 ${appName} 失败：${e instanceof Error ? e.message : String(e)}` };
      }
    } else if (a.window) {
      args.push('-w'); // -w: 窗口选择模式，会截最前窗口
      targetDesc = '最前窗口';
    } else if (a.display) {
      const d = String(a.display).trim();
      if (!/^\d+$/.test(d)) return { ok: false, rejected: 'display 要数字：1 主屏幕、2 副屏' };
      args.push('-D', d);
      targetDesc = `屏幕 ${d}`;
    } else {
      args.push('-m'); // -m: 主屏幕
    }

    args.push(path);

    try {
      await new Promise<void>((resolve, reject) => {
        execFile('screencapture', args, { timeout: 10000 }, (err) => err ? reject(err) : resolve());
      });
    } catch (e) {
      return { ok: false, rejected: `screencapture 失败：${e instanceof Error ? e.message : String(e)}` };
    }

    if (!existsSync(path)) return { ok: false, rejected: 'screencapture 没报错但图片文件不存在' };

    return {
      ok: true,
      path,
      target: targetDesc,
      size_bytes: statSync(path).size,
      note: '图片已截取，你在下一次回复里能看到',
    };
  },
};
