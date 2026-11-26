import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Attention } from '../shared/types.ts';
import type { Store } from '../store/repo.ts';
import type { PerceptionSnapshot } from './perception.ts';

// 注意状态（architecture-v3 §4.6、product-design §4.2）。宁可漏判，不可误判。
// 阶段 I 只有键鼠空闲；阶段 III 起加感知助手：睡着、锁屏算离开；全屏（会议、演示）和排除名单里的应用在前台算专注；刚睡醒、刚解锁是空档。
// 助手不在就退回键鼠空闲；连键鼠空闲都拿不到就按离开算。

const AWAY_AFTER_MIN = 10;
const GAP_WINDOW_MS = 3 * 60_000;
const GAP_SOURCES = new Set(['shell.opened', 'inbox', 'wake', 'unlock', 'return', 'meeting.ended', 'plugin.focus_ended']);

// 助手不在时的退路，也给"此刻"现读用。它是系统"任意事件"的空闲：GUI 执行器投的合成按键也会把它清零；
// 助手报的 idle_s 按事件类型逐个取，只认真实键鼠（2026-11-06 实测），所以平时信助手的
export function hidIdleSeconds(): number | null {
  try {
    const out = execFileSync('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
    return m ? Number(m[1]) / 1e9 : null;
  } catch {
    return null;
  }
}

function forcedAttention(): Attention | null {
  let v = process.env.ANTEVORO_ATTENTION_OVERRIDE;
  if (v?.startsWith('@')) { try { v = readFileSync(v.slice(1), 'utf8').trim(); } catch { return null; } }
  return v === 'focused' || v === 'gap' || v === 'away' ? v : null;
}

// inMeeting：飞书说用户正在开会（阶段 III 第三批）。开会时不碰键鼠会被空闲判成离开，第 3 档就会投到他手机上：开会永远算专注
export function deriveAttention(store: Store, now: Date, perception: PerceptionSnapshot | null = null, inMeeting = false): { state: Attention; idleMinutes: number | null } {
  // 模拟实验用：强制一个注意状态，看心智在用户"不在"或"专注"时的行为。产品路径不读它。
  // 写成 @路径 就每次从那个文件读：模拟里不重启 daemon 就能让"用户"回来、离开
  const forced = forcedAttention();
  if (forced) return { state: forced, idleMinutes: forced === 'away' ? 60 : 0 };
  const p = perception?.alive && perception.sampleAt && now.getTime() - new Date(perception.sampleAt).getTime() < 60_000 ? perception : null;
  const idle = p ? p.idleSeconds : hidIdleSeconds();
  const idleMinutes = idle === null ? null : Math.floor(idle / 60);
  if (inMeeting) return { state: 'focused', idleMinutes };
  if (p && (p.asleep || p.locked)) return { state: 'away', idleMinutes };
  if (idleMinutes !== null && idleMinutes >= AWAY_AFTER_MIN) return { state: 'away', idleMinutes };
  if (p?.front && (p.front.fullscreen || p.front.excluded)) return { state: 'focused', idleMinutes };
  const sinceMs = now.getTime() - GAP_WINDOW_MS;
  for (const a of store.listAttention(8)) {
    if (GAP_SOURCES.has(a.source) && new Date(a.ts).getTime() >= sinceMs) return { state: 'gap', idleMinutes };
  }
  if (idleMinutes === null) return { state: 'away', idleMinutes };   // 没有感知就按最保守的来
  return { state: 'focused', idleMinutes };
}
