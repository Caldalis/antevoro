import { execFileSync } from 'node:child_process';
import type { Attention } from '../shared/types.ts';
import type { Store } from '../store/repo.ts';

// 注意状态（architecture-v3 §4.6）。阶段 1 只用一个免费信号：HIDIdleTime。宁可漏判，不可误判。

const AWAY_AFTER_MIN = 10;
const GAP_WINDOW_MS = 3 * 60_000;

export function hidIdleSeconds(): number | null {
  try {
    const out = execFileSync('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
    return m ? Number(m[1]) / 1e9 : null;
  } catch {
    return null;
  }
}

export function deriveAttention(store: Store, now: Date): { state: Attention; idleMinutes: number | null } {
  // 模拟实验用：强制一个注意状态，看心智在用户"不在"或"专注"时的行为。产品路径不读它
  const forced = process.env.ANTEVORO_ATTENTION_OVERRIDE;
  if (forced === 'focused' || forced === 'gap' || forced === 'away') return { state: forced, idleMinutes: forced === 'away' ? 60 : 0 };
  const idle = hidIdleSeconds();
  const idleMinutes = idle === null ? null : Math.floor(idle / 60);
  if (idleMinutes !== null && idleMinutes >= AWAY_AFTER_MIN) return { state: 'away', idleMinutes };
  const recent = store.listAttention(5);
  const sinceMs = now.getTime() - GAP_WINDOW_MS;
  for (const a of recent) {
    if ((a.source === 'shell.opened' || a.source === 'inbox') && new Date(a.ts).getTime() >= sinceMs) return { state: 'gap', idleMinutes };
  }
  if (idleMinutes === null) return { state: 'away', idleMinutes };   // 没有感知就按最保守的来
  return { state: 'focused', idleMinutes };
}
