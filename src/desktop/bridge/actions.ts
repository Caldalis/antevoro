import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request, signal, ping } from '../../cli/client.ts';
import { writeSpoolRequest } from '../../daemon/sources/spool.ts';
import { ensureInitialized } from '../../daemon/init.ts';
import { writeSecret } from '../../daemon/secrets.ts';
import * as launchd from '../../daemon/launchd.ts';
import type { TellReply } from '../../daemon/tell.ts';
import type { ActionResult, Methods, ReactOutcome, TellResult } from '../api.ts';

// 桌面端的写：和 CLI 一样，碰世界的事全部交给 daemon（socket 请求），这里没有业务逻辑。
// 点头、确认、撤销只在 daemon 活着时执行；停止、守卫、目标这类它不在时留在队列里，它一启动就处理。

type Req = Parameters<typeof request>[1];
const LAND_TIMEOUT_MS = 15 * 60_000;   // 落地可能要先跟上基线、重跑验证
const TELL_WAIT_MS = 35 * 60_000;      // 一次唤醒最长三十来分钟
const CLI = fileURLToPath(new URL('../../../bin/antevoro', import.meta.url));
const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export class Actions {
  private readonly home: string;
  constructor(home: string) { this.home = home; }

  private async send<T>(req: Req, timeoutMs: number, queue: boolean): Promise<{ reply: T } | { reply: null; queued: boolean; why: string }> {
    const r = await request<T>(this.home, req, timeoutMs, { spool: false });
    if (r.reply !== null) return { reply: r.reply };
    if (queue && !(await ping(this.home))) {
      writeSpoolRequest(join(this.home, 'spool'), req);
      return { reply: null, queued: true, why: 'antevoro 没在运行：已排队，它一启动就处理' };
    }
    return { reply: null, queued: false, why: r.why ?? 'antevoro 没有回执' };
  }

  // daemon 处理请求时自己出了错，不管是哪种请求回的都是一个数组（[{ ok: false, detail }]）：两种形状都认
  private async act(req: Req, timeoutMs: number, queue: boolean): Promise<ActionResult> {
    const r = await this.send<{ ok?: boolean; detail?: string } | Array<{ ok?: boolean; detail?: string }>>(req, timeoutMs, queue);
    if (r.reply === null) return { ok: false, detail: r.why, queued: r.queued };
    const o = Array.isArray(r.reply) ? r.reply[0] ?? {} : r.reply;
    return { ok: !!o.ok, detail: o.detail ?? (o.ok ? '好了' : '没成') };
  }

  async react(p: Methods['inbox.react']['params']): Promise<ReactOutcome> {
    const pick = { itemId: p.itemId, reaction: p.reaction, ...(p.text !== undefined ? { text: p.text } : {}) };
    const r = await this.send<ReactOutcome[]>({ kind: 'react', picks: [pick], note: p.note ?? '' }, LAND_TIMEOUT_MS, false);
    return r.reply?.[0] ?? { reaction: p.reaction, title: '', ok: false, detail: r.reply === null ? `${r.why}。这次点头没有执行` : 'antevoro 没有给出结果' };
  }

  confirm(itemId: string, now: boolean): Promise<ActionResult> { return this.act({ kind: 'confirm', itemId, now }, LAND_TIMEOUT_MS, false); }
  undo(itemId: string, note: string): Promise<ActionResult> { return this.act({ kind: 'undo', itemId, note }, 120_000, false); }

  async tell(text: string): Promise<TellResult> {
    const told = () => signal(this.home, { source: 'user', type: 'user.told', summary: text, salience: 3 });
    if (!(await ping(this.home))) { await told(); return { state: 'queued' }; }
    const r = await request<TellReply | { state: 'sent' }>(this.home, { kind: 'tell', text, wait: true }, TELL_WAIT_MS, { spool: false });
    // 旧版本的 daemon 不认识这个请求：退回只投递
    if (!r.reply) { if (/无法处理的请求/.test(r.why ?? '')) { await told(); return { state: 'sent' }; } return { state: 'unknown', why: r.why ?? '没等到结果' }; }
    const t = r.reply;
    if (t.state === 'done') return { state: 'done', wakeId: t.wakeId, seconds: t.seconds, did: t.did, said: t.said, items: t.items.map((i) => ({ id: i.id, type: i.type, title: i.title })) };
    if (t.state === 'failed') return { state: 'failed', error: t.error || '出错', retryAt: t.retryAt, offline: !!t.offline, did: t.did };
    return t;
  }

  async goalAdd(statement: string): Promise<ActionResult> {
    const r = await this.act({ kind: 'goal_add', statement }, 15_000, true);
    return r.ok ? { ok: true, detail: '总目标已建，它会在下一拍醒来定向' } : r;
  }

  goalPatch(p: Methods['goals.patch']['params']): Promise<ActionResult> {
    return this.act({ kind: 'goal_patch', goalId: p.goalId, authority: p.authority ?? null, scope: p.scope ?? null, state: p.state ?? null, note: p.note }, 15_000, true);
  }

  guardSet(values: Record<string, unknown>, note: string): Promise<ActionResult> { return this.act({ kind: 'guard_set', values, note }, 15_000, true); }

  halt(why: string): Promise<ActionResult> { ensureInitialized(this.home); return this.act({ kind: 'halt', why }, 20_000, true); }
  resume(): Promise<ActionResult> { ensureInitialized(this.home); return this.act({ kind: 'resume' }, 20_000, true); }

  // 权限记在助手名下，要由在跑的助手来请求
  perceptionGrant(what: 'browser' | 'accessibility'): Promise<ActionResult> { return this.act({ kind: 'perception_grant', what }, 8_000, false); }

  secretSet(name: string, value: string): void {
    if (!value.trim()) throw new Error('密钥是空的');
    ensureInitialized(this.home);
    writeSecret(this.home, name, value.trim());
  }

  service(action: 'install' | 'restart' | 'uninstall', roots: string[]): ActionResult {
    if (action === 'restart') { launchd.restart(); return { ok: true, detail: '已让系统重新拉起' }; }
    if (action === 'uninstall') return launchd.uninstall() ? { ok: true, detail: '已停止并移除常驻服务' } : { ok: false, detail: '没有装过常驻服务' };
    if (!roots.length) return { ok: false, detail: '先在"工作区"里填至少一个目录，再安装常驻服务' };
    if (!existsSync(roots[0]!)) return { ok: false, detail: `工作区目录 ${roots[0]} 不存在：先在"工作区"里换成一个存在的目录` };
    ensureInitialized(this.home);
    launchd.install({ home: this.home, node: process.execPath, path: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', cwd: roots[0]! });
    return { ok: true, detail: '已安装并启动：登录后自动运行，意外退出会被重新拉起' };
  }

  // 飞书授权要在 lark-cli 里扫码或点链接，是交互式的：开一个终端窗口去跑
  larkGrant(): ActionResult {
    const file = join(tmpdir(), `antevoro-lark-grant-${Date.now()}.command`);
    writeFileSync(file, `#!/bin/zsh\nexport ANTEVORO_HOME=${sh(this.home)}\n${sh(CLI)} lark grant\n`);
    chmodSync(file, 0o755);
    spawn('open', [file], { stdio: 'ignore', detached: true }).unref();
    return { ok: true, detail: '已打开终端：按里面的提示在飞书里点一次"同意"' };
  }
}
