import { execFile } from 'node:child_process';
import type { Store } from '../store/repo.ts';
import type { InboxItem, Nudge } from '../shared/types.ts';
import type { NudgeConfig } from '../shared/config.ts';

// 梯子的投递器（architecture-v3 §8.4、product-design §6.5）。
// 第 1 档：state/badge.txt（inbox.renderBadge 写）。第 2 档：shell 钩子读同一个文件（antevoro hook zsh）。
// 第 3 档：投进用户已有的流，飞书私聊（机器人静音）或通知中心静默档。第 4 档：真的横幅加声音。
// 何时投、投到第几档由 Delivery 定（每日上限、一个空档只响一次）；这里只负责送出去。

export interface NudgeDeps { store: Store; config: NudgeConfig; log: (l: string) => void }

const LABEL: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };

export class NudgeDeliverer {
  private d: NudgeDeps;
  constructor(deps: NudgeDeps) { this.d = deps; }

  // 空档/离开时的一条汇总：不再一条一条等下一个空档，把所有没看过的合成一条投出去
  digest(items: InboxItem[], unseen: number, tier: Nudge): void {
    const top = items.slice(0, 3).map((i, k) => `${k + 1}. ${LABEL[i.type] ?? i.type}：${i.title}`).join('\n');
    const text = `antevoro：收件箱里有 ${unseen} 条没看过\n${top}${items.length > 3 ? `\n…还有 ${items.length - 3} 条` : ''}\n看和点头：菜单栏的 antevoro 图标，或终端里 antevoro inbox`;
    void this.streamDigest(text, unseen).catch((e) => this.d.log(`[nudge] digest failed: ${e instanceof Error ? e.message : e}`));
  }

  private async streamDigest(text: string, unseen: number): Promise<void> {
    const c = this.d.config;
    if (c.tier3 === 'lark' && (c.larkChatId || c.larkUserId)) {
      const target = c.larkChatId ? ['--chat-id', c.larkChatId] : ['--user-id', c.larkUserId!];
      await run('lark-cli', ['im', '+messages-send', '--as', 'bot', ...target, '--text', text, '--idempotency-key', `antevoro-digest-${Date.now()}`.slice(0, 64)]);
      this.d.log(`[nudge] digest → lark: ${unseen} unseen`);
      return;
    }
    await notify('收件箱汇总', `你不在时有 ${unseen} 条没看过；${String(text.split('\n')[1] ?? '').slice(0, 160)}`, false);
    this.d.log(`[nudge] digest → notification center: ${unseen} unseen`);
  }

  // others：收件箱里除它之外还有几条用户没看过的，带在同一条里说，不为每条各响一次
  deliver(item: InboxItem, tier: Nudge, others = 0): void {
    if (tier < 3) return;
    const text = `antevoro：${item.title}\n${item.whyNow ? `为什么现在：${item.whyNow}\n` : ''}${others > 0 ? `收件箱里还有 ${others} 条你没看过\n` : ''}看和点头：菜单栏的 antevoro 图标，或终端里 antevoro inbox`;
    void (tier === 4 ? this.alert(item, others) : this.stream(item, text, others)).catch((e) => this.d.log(`[nudge] tier ${tier} failed: ${e instanceof Error ? e.message : e}`));
  }

  private async stream(item: InboxItem, text: string, others: number): Promise<void> {
    const c = this.d.config;
    if (c.tier3 === 'lark' && (c.larkChatId || c.larkUserId)) {
      const target = c.larkChatId ? ['--chat-id', c.larkChatId] : ['--user-id', c.larkUserId!];
      await run('lark-cli', ['im', '+messages-send', '--as', 'bot', ...target, '--text', text, '--idempotency-key', `antevoro-${item.id}-${Date.parse(item.nudgedAt ?? item.publishedAt ?? '') || 0}`.slice(0, 64)]);
      this.d.log(`[nudge] tier 3 → lark: ${item.title.slice(0, 60)}`);
      return;
    }
    await notify(item.title, body(item, others), false);
    this.d.log(`[nudge] tier 3 → notification center (silent): ${item.title.slice(0, 60)}`);
  }

  private async alert(item: InboxItem, others: number): Promise<void> {
    await notify(item.title, body(item, others), true);
    this.d.log(`[nudge] tier 4 → banner with sound: ${item.title.slice(0, 60)}`);
  }
}

const body = (item: InboxItem, others: number): string => `${item.whyNow ?? ''}${others > 0 ? `（另有 ${others} 条没看过）` : ''}`;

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
