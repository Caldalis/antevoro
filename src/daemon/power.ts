import { execFileSync } from 'node:child_process';

// 暗醒（dark wake）：合盖或闲置睡着之后，macOS 每十几分钟自己醒几秒做维护（Power Nap、Time Machine、邮件），没有屏幕，多半也没有网。
// 2026-11-01 到 11-04 四夜实测：时钟在这几秒里照常跑，感知助手来不及采样、注意状态退回键鼠空闲被判成"用户回来了"（29 次）、
// 心跳唤醒在两秒的窗口里起 turn 然后机器又睡了、看门狗按"8 分钟没进展"打断（4 次）、飞书三路每次刷新令牌失败（每夜 150 行）。
// pmset 的能力行：真醒有 Graphics，暗醒只有 CPU 与 Network。读不到就当真醒，宁可多跑不可漏跑。

export function parseDarkWake(out: string): boolean {
  const m = /Current System Capabilities are:(.*)/.exec(out);
  if (!m) return false;
  const caps = m[1]!.trim().split(/\s+/).filter(Boolean);
  return caps.includes('CPU') && !caps.includes('Graphics');
}

let last: { at: number; dark: boolean } | null = null;

// 主循环忙时一拍 500 毫秒，不用每拍都起进程；睡过一觉再问时缓存早过期了
export function isDarkWake(now = Date.now(), ttlMs = 10_000): boolean {
  if (process.platform !== 'darwin') return false;
  if (last && now - last.at < ttlMs) return last.dark;
  let dark = false;
  try {
    dark = parseDarkWake(execFileSync('/usr/bin/pmset', ['-g', 'systemstate'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { dark = false; }
  last = { at: now, dark };
  return dark;
}

// 有应用在阻止屏幕休眠（放视频、视频会议、演示）：人多半在看屏幕，只是没碰键鼠。闲时接管起跑前问一次
export function parseDisplayHeld(out: string): boolean {
  const m = /PreventUserIdleDisplaySleep\s+(\d+)/.exec(out);
  return !!m && Number(m[1]) > 0;
}

export function displayHeldAwake(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    return parseDisplayHeld(execFileSync('/usr/bin/pmset', ['-g', 'assertions'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return false; }
}
