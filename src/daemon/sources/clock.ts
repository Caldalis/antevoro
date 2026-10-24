import { SignalBus } from '../bus.ts';
import type { Signal } from '../../shared/types.ts';

export class ClockSource {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private bus: SignalBus;

  constructor(bus: SignalBus) {
    this.bus = bus;
  }

  start(): void {
    console.log('[clock] starting tick source (interval: 60s)');

    // 立即发送一次
    this.emit();

    // 每 60 秒发送一次
    this.intervalId = setInterval(() => {
      this.emit();
    }, 60_000);
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      console.log('[clock] stopped');
    }
  }

  private emit(): void {
    const now = new Date();
    const signal: Signal = {
      id: `clock-tick-${Date.now()}`,
      ts: now.toISOString(),
      source: 'clock',
      type: 'tick',
      key: '',
      summary: `时钟 tick（${now.toLocaleTimeString('zh-CN')}）`,
      salience: 0,
    };

    this.bus.emit(signal);
    console.log(`[clock] emitted tick signal: ${signal.id}`);
  }
}
