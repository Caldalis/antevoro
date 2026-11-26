// 模型连不上时的退避（architecture-v3 §10）：唤醒连续出错就把非紧急的唤醒往后推，10、20、40、80 分钟，封顶 2 小时；
// 用户说话、用户反应这类紧急唤醒仍立刻尝试，成功一次就复位。
// 第三轮模拟里网关断了 14 小时：心跳与整理重试交替，91 次错误唤醒，每次都在经历里留一条。

const BACKOFF_MS = [10, 20, 40, 80, 120].map((m) => m * 60_000);
const SYS_PAUSE_AFTER = 2;
const SYS_PAUSE_MS = 60 * 60_000;

export class Outage {
  errors = 0;
  sysErrors = 0;
  cruisePausedUntil = 0;
  until = 0;
  lastError: string | null = null;
  announced = false;

  // 一次唤醒结束：出错累计并退避，成功复位。返回这次该退避多久（毫秒），没退避返回 0
  note(endedWith: 'sleep' | 'no_sleep' | 'error', outcome: string, now: number): number {
    if (endedWith === 'error' && /线程 systemError|用户紧急停止/.test(outcome)) {
      if (/线程 systemError/.test(outcome)) {
        this.sysErrors++;
        if (this.sysErrors >= SYS_PAUSE_AFTER) this.cruisePausedUntil = now + SYS_PAUSE_MS;
      }
      return 0;
    }   // 线程坏了不是断网：换线程就好；用户按停也不是断网
    if (endedWith !== 'error') {
      this.errors = 0; this.until = 0; this.lastError = null; this.announced = false;
      this.sysErrors = 0; this.cruisePausedUntil = 0;
      return 0;
    }
    this.errors++;
    this.lastError = outcome;
    const wait = BACKOFF_MS[Math.min(this.errors - 1, BACKOFF_MS.length - 1)]!;
    this.until = now + wait;
    return wait;
  }

  // 机器刚睡醒：之前的出错多半是它睡着了，不是网关坏了。清零，让该补的唤醒立刻补
  reset(): void { this.errors = 0; this.until = 0; this.lastError = null; this.announced = false; this.sysErrors = 0; this.cruisePausedUntil = 0; }

  // 这一拍要不要把这批唤醒往后推
  holds(now: number, urgent: boolean): { until: Date; why: string } | null {
    if (urgent || now >= this.until) return null;
    return { until: new Date(this.until), why: `心智连续 ${this.errors} 次唤醒出错（${(this.lastError ?? '').slice(0, 80)}），退避到 ${new Date(this.until).toISOString().slice(11, 16)}` };
  }

  // 连着两次线程 systemError：巡航和停手这类身体自己能再算出来的唤醒先停一阵
  cruisePaused(now: number): boolean { return now < this.cruisePausedUntil; }

  // 收件箱里留一条说明：每次断线只留一条
  shouldAnnounce(): boolean {
    if (this.errors < 2 || this.announced) return false;
    this.announced = true;
    return true;
  }
}
