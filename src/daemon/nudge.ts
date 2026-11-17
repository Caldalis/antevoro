import { execFile } from 'node:child_process';
import type { Store } from '../store/repo.ts';
import type { InboxItem, Nudge } from '../shared/types.ts';
import type { NudgeConfig } from '../shared/config.ts';

// 梯子的投递器（architecture-v3 §8.4、product-design §6.5）。
// 第 1 档：state/badge.txt（inbox.renderBadge 写）。第 2 档：shell 钩子读同一个文件（antevoro hook zsh）。
// 第 3 档：投进用户已有的流，飞书私聊（机器人静音）或通知中心静默档。第 4 档：真的横幅加声音。
// 每日上限由守卫在 clampNudge 里管；这里只负责送出去，并把送没送成记进注意力账本。

export interface NudgeDeps { store: Store; config: NudgeConfig; log: (l: string) => void }

export class NudgeDeliverer {
  private d: NudgeDeps;
  constructor(deps: NudgeDeps) { this.d = deps; }

  deliver(item: InboxItem, tier: Nudge): void {
    if (tier < 3) return;
    const text = `antevoro：${item.title}\n${item.whyNow ? `为什么现在：${item.whyNow}\n` : ''}回复：antevoro inbox`;
    void (tier === 4 ? this.alert(item, text) : this.stream(item, text)).catch((e) => this.d.log(`[nudge] tier ${tier} failed: ${e instanceof Error ? e.message : e}`));
  }

  private async stream(item: InboxItem, text: string): Promise<void> {
    const c = this.d.config;
    if (c.tier3 === 'lark' && (c.larkChatId || c.larkUserId)) {
      const target = c.larkChatId ? ['--chat-id', c.larkChatId] : ['--user-id', c.larkUserId!];
      await run('lark-cli', ['im', '+messages-send', '--as', 'bot', ...target, '--text', text, '--idempotency-key', `antevoro-${item.id}`.slice(0, 50)]);
      this.d.log(`[nudge] tier 3 → lark: ${item.title.slice(0, 60)}`);
      return;
    }
    await notify(item.title, item.whyNow ?? '', false);
    this.d.log(`[nudge] tier 3 → notification center (silent): ${item.title.slice(0, 60)}`);
  }

  private async alert(item: InboxItem, _text: string): Promise<void> {
    await notify(item.title, item.whyNow ?? '', true);
    this.d.log(`[nudge] tier 4 → banner with sound: ${item.title.slice(0, 60)}`);
  }
}

// 通知中心。静默档不带声音；横幅带声音。文本经 AppleScript 字符串转义
async function notify(title: string, subtitle: string, sound: boolean): Promise<void> {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 200);
  const script = `display notification "${esc(subtitle)}" with title "antevoro" subtitle "${esc(title)}"${sound ? ' sound name "default"' : ''}`;
  await run('osascript', ['-e', script]);
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 20_000 }, (err, _stdout, stderr) => (err ? reject(new Error(`${cmd}: ${stderr || err.message}`)) : resolve()));
  });
}
