import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { InboxItem, Nudge } from '../shared/types.ts';
import { ANTEVORO_HOME, type NudgeConfig } from '../shared/config.ts';
import type { Lang } from '../shared/lang.ts';

// 梯子的投递器（architecture-v3 §8.4、product-design §6.5）。
// 第 1 档：state/badge.txt 与桌面端 Dock 红点 / 菜单栏。第 2 档：shell 钩子读 line.txt。
// 第 3 档：飞书私聊或静默原生通知（桌面端在线时经 notify.sock 发归属 Antevoro 的小卡片，不弹主窗口）。第 4 档：带声音的原生通知。
// 何时投、投到第几档由 Delivery 定（每日上限、一个空档只响一次）；这里只负责送出去。

export interface DesktopNotifyPayload {
  title: string;
  subtitle: string;
  body: string;
  route: string;
  silent: boolean;
}

export interface NudgeDeps {
  store: Store;
  config: NudgeConfig;
  log: (l: string) => void;
  lang?: () => Lang;
  home?: string;
  sendDesktop?: (payload: DesktopNotifyPayload) => Promise<boolean>;
  fallbackNotify?: (title: string, subtitle: string, sound: boolean) => Promise<void>;
}

const LABEL_EN: Record<string, string> = { decide: 'Decision', question: 'Question', finding: 'Finding', candidate: 'Candidate', status: 'Status' };
const LABEL_ZH: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };

// 优先走运行中的桌面端 notify.sock 发原生通知（归属 Antevoro 图标、不抢焦点、点开才跳条目）；桌面端未开时返回 false 回退 osascript
export function sendDesktopNotification(sockPath: string, payload: DesktopNotifyPayload, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    if (!existsSync(sockPath)) { resolve(false); return; }
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); resolve(ok); } };
    const sock = net.createConnection(sockPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('connect', () => { sock.write(`${JSON.stringify(payload)}\n`); });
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

export class NudgeDeliverer {
  private d: NudgeDeps;
  constructor(deps: NudgeDeps) { this.d = deps; }
  private lang(): Lang { return this.d.lang ? this.d.lang() : 'en'; }
  private sendDesktop(payload: DesktopNotifyPayload): Promise<boolean> {
    if (this.d.sendDesktop) return this.d.sendDesktop(payload);
    return sendDesktopNotification(join(this.d.home ?? ANTEVORO_HOME, 'notify.sock'), payload);
  }
  private fallback(title: string, subtitle: string, sound: boolean): Promise<void> {
    return (this.d.fallbackNotify ?? notify)(title, subtitle, sound);
  }

  // 空档/离开时的一条汇总：不再一条一条等下一个空档，把所有没看过的合成一条投出去
  digest(items: InboxItem[], unseen: number, _tier: Nudge): void {
    const lang = this.lang();
    const zh = lang === 'zh';
    const labels = zh ? LABEL_ZH : LABEL_EN;
    const top = items.slice(0, 3).map((i, k) => `${k + 1}. ${labels[i.type] ?? i.type}${zh ? '：' : ': '}${i.title}`).join('\n');
    const text = zh
      ? `antevoro：收件箱里有 ${unseen} 条没看过\n${top}${items.length > 3 ? `\n…还有 ${items.length - 3} 条` : ''}\n看和点头：菜单栏的 antevoro 图标，或终端里 antevoro inbox`
      : `antevoro: ${unseen} unseen ${unseen === 1 ? 'item' : 'items'} in Inbox\n${top}${items.length > 3 ? `\n…and ${items.length - 3} more` : ''}\nReview: menubar icon, or run antevoro inbox`;
    void this.streamDigest(items, text, unseen, lang).catch((e) => this.d.log(`[nudge] digest failed: ${e instanceof Error ? e.message : e}`));
  }

  private async streamDigest(items: InboxItem[], text: string, unseen: number, lang: Lang): Promise<void> {
    const c = this.d.config;
    if (c.tier3 === 'lark' && (c.larkChatId || c.larkUserId)) {
      const target = c.larkChatId ? ['--chat-id', c.larkChatId] : ['--user-id', c.larkUserId!];
      await run('lark-cli', ['im', '+messages-send', '--as', 'bot', ...target, '--text', text, '--idempotency-key', `antevoro-digest-${Date.now()}`.slice(0, 50)]);
      this.d.log(`[nudge] digest → lark: ${unseen} unseen`);
      return;
    }
    const zh = lang === 'zh';
    const first = String(text.split('\n')[1] ?? '').slice(0, 160);
    const route = items.length === 1 ? `inbox/${items[0]!.id}` : 'inbox';
    const sent = await this.sendDesktop({
      title: zh ? 'Antevoro · 收件箱汇总' : 'Antevoro · Inbox Summary',
      subtitle: zh ? `${unseen} 条未读` : `${unseen} ${unseen === 1 ? 'unseen item' : 'unseen items'}`,
      body: first || (zh ? '点击查看收件箱' : 'Click to open Inbox'),
      route,
      silent: true,
    });
    if (sent) {
      this.d.log(`[nudge] digest → desktop notification: ${unseen} unseen`);
      return;
    }
    await this.fallback(
      zh ? '收件箱汇总' : 'Inbox Summary',
      zh ? `你不在时有 ${unseen} 条没看过；${first}` : `${unseen} unseen while you were away; ${first}`,
      false,
    );
    this.d.log(`[nudge] digest → notification center: ${unseen} unseen`);
  }

  // others：收件箱里除它之外还有几条用户没看过的，带在同一条里说，不为每条各响一次
  deliver(item: InboxItem, tier: Nudge, others = 0): void {
    if (tier < 3) return;
    const lang = this.lang();
    const zh = lang === 'zh';
    const text = zh
      ? `antevoro：${item.title}\n${item.whyNow ? `为什么现在：${item.whyNow}\n` : ''}${others > 0 ? `收件箱里还有 ${others} 条你没看过\n` : ''}看和点头：菜单栏的 antevoro 图标，或终端里 antevoro inbox`
      : `antevoro: ${item.title}\n${item.whyNow ? `Why now: ${item.whyNow}\n` : ''}${others > 0 ? `${others} other unseen ${others === 1 ? 'item' : 'items'} in Inbox\n` : ''}Review: menubar icon, or run antevoro inbox`;
    void (tier === 4 ? this.alert(item, others, lang) : this.stream(item, text, others, lang)).catch((e) => this.d.log(`[nudge] tier ${tier} failed: ${e instanceof Error ? e.message : e}`));
  }

  private async stream(item: InboxItem, text: string, others: number, lang: Lang): Promise<void> {
    const c = this.d.config;
    if (c.tier3 === 'lark' && (c.larkChatId || c.larkUserId)) {
      const target = c.larkChatId ? ['--chat-id', c.larkChatId] : ['--user-id', c.larkUserId!];
      await run('lark-cli', ['im', '+messages-send', '--as', 'bot', ...target, '--text', text, '--idempotency-key', `antevoro-${Date.parse(item.nudgedAt ?? item.publishedAt ?? '') || Date.now()}-${item.id}`.slice(0, 50)]);
      this.d.log(`[nudge] tier 3 → lark: ${item.title.slice(0, 60)}`);
      return;
    }
    if (await this.sendDesktop(itemPayload(item, others, lang, true))) {
      this.d.log(`[nudge] tier 3 → desktop notification (silent): ${item.title.slice(0, 60)}`);
      return;
    }
    await this.fallback(item.title, body(item, others, lang), false);
    this.d.log(`[nudge] tier 3 → notification center (silent): ${item.title.slice(0, 60)}`);
  }

  private async alert(item: InboxItem, others: number, lang: Lang): Promise<void> {
    if (await this.sendDesktop(itemPayload(item, others, lang, false))) {
      this.d.log(`[nudge] tier 4 → desktop notification (sound): ${item.title.slice(0, 60)}`);
      return;
    }
    await this.fallback(item.title, body(item, others, lang), true);
    this.d.log(`[nudge] tier 4 → banner with sound: ${item.title.slice(0, 60)}`);
  }
}

function itemPayload(item: InboxItem, others: number, lang: Lang, silent: boolean): DesktopNotifyPayload {
  const zh = lang === 'zh';
  const label = (zh ? LABEL_ZH : LABEL_EN)[item.type] ?? item.type;
  const detail = body(item, others, lang).trim();
  return {
    title: `Antevoro · ${label}`,
    subtitle: item.title,
    body: detail || (zh ? '点击查看详情' : 'Click to view details'),
    route: `inbox/${item.id}`,
    silent,
  };
}

const body = (item: InboxItem, others: number, lang: Lang): string =>
  `${item.whyNow ?? ''}${others > 0 ? (lang === 'zh' ? `（另有 ${others} 条没看过）` : ` (${others} more unseen)`) : ''}`;

// 通知中心兜底（桌面端未运行时）。静默档不带声音；横幅带声音。文本经 AppleScript 字符串转义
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
