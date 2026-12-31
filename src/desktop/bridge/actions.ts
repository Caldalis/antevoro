import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request, signal, ping } from '../../cli/client.ts';
import { LIVE_ONLY_REQUEST_KINDS, writeSpoolRequest } from '../../daemon/sources/spool.ts';
import { ensureInitialized } from '../../daemon/init.ts';
import { writeSecret } from '../../daemon/secrets.ts';
import * as launchd from '../../daemon/launchd.ts';
import { languageFile, readLanguage, writeLanguage, type Lang } from '../../shared/locale.ts';
import type { TellReply } from '../../daemon/tell.ts';
import type { ActionResult, Methods, ReactOutcome, TellResult } from '../api.ts';

type Req = Parameters<typeof request>[1];
const LAND_TIMEOUT_MS = 15 * 60_000;
const TELL_WAIT_MS = 35 * 60_000;
const CLI = fileURLToPath(new URL('../../../bin/antevoro', import.meta.url));
const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export interface ActionDeps {
  uninstallLaunchd?: () => boolean;
  killPid?: (pid: number) => boolean;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class Actions {
  private readonly home: string;
  private readonly getLang: () => Lang;
  private readonly deps: ActionDeps;
  constructor(home: string, getLang: () => Lang = () => readLanguage(home), deps: ActionDeps = {}) {
    this.home = home;
    this.getLang = getLang;
    this.deps = deps;
  }

  private zh(): boolean { return this.getLang() === 'zh'; }

  private initHome(): void {
    const lang = this.getLang();
    ensureInitialized(this.home, lang);
    if (!existsSync(languageFile(this.home))) writeLanguage(this.home, lang);
  }

  private async send<T>(req: Req, timeoutMs: number, queue: boolean): Promise<{ reply: T } | { reply: null; queued: boolean; why: string }> {
    const r = await request<T>(this.home, req, timeoutMs, { spool: false });
    if (r.reply !== null) return { reply: r.reply };
    if (queue && !LIVE_ONLY_REQUEST_KINDS.has(req.kind) && !(await ping(this.home))) {
      writeSpoolRequest(join(this.home, 'spool'), req);
      return { reply: null, queued: true, why: this.zh() ? 'antevoro 没在运行：已排队，它一启动就处理' : 'Antevoro is not running: queued and will run once started' };
    }
    return { reply: null, queued: false, why: r.why ?? (this.zh() ? 'antevoro 没有回执' : 'No response from Antevoro') };
  }

  private async act(req: Req, timeoutMs: number, queue: boolean): Promise<ActionResult> {
    const r = await this.send<{ ok?: boolean; detail?: string } | Array<{ ok?: boolean; detail?: string }>>(req, timeoutMs, queue);
    if (r.reply === null) return { ok: false, detail: r.why, queued: r.queued };
    const o = Array.isArray(r.reply) ? r.reply[0] ?? {} : r.reply;
    return { ok: !!o.ok, detail: o.detail ?? (o.ok ? (this.zh() ? '好了' : 'Done') : (this.zh() ? '没成' : 'Failed')) };
  }

  async react(p: Methods['inbox.react']['params']): Promise<ReactOutcome> {
    const pick = { itemId: p.itemId, reaction: p.reaction, ...(p.text !== undefined ? { text: p.text } : {}) };
    const r = await this.send<ReactOutcome[]>({ kind: 'react', picks: [pick], note: p.note ?? '' }, LAND_TIMEOUT_MS, false);
    return r.reply?.[0] ?? {
      reaction: p.reaction,
      title: '',
      ok: false,
      detail: r.reply === null
        ? (this.zh() ? `${r.why}。这次点头没有执行` : `${r.why}. This action did not execute`)
        : (this.zh() ? 'antevoro 没有给出结果' : 'Antevoro returned no result'),
    };
  }

  confirm(itemId: string, now: boolean): Promise<ActionResult> { return this.act({ kind: 'confirm', itemId, now }, LAND_TIMEOUT_MS, false); }
  undo(itemId: string, note: string): Promise<ActionResult> { return this.act({ kind: 'undo', itemId, note }, 120_000, false); }

  async tell(text: string): Promise<TellResult> {
    const told = () => signal(this.home, { source: 'user', type: 'user.told', summary: text, salience: 3 });
    if (!(await ping(this.home))) { await told(); return { state: 'queued' }; }
    const r = await request<TellReply | { state: 'sent' }>(this.home, { kind: 'tell', text, wait: true }, TELL_WAIT_MS, { spool: false });
    if (!r.reply) {
      if (/无法处理的请求/.test(r.why ?? '')) { await told(); return { state: 'sent' }; }
      return { state: 'unknown', why: r.why ?? (this.zh() ? '没等到结果' : 'No result received') };
    }
    const t = r.reply;
    if (t.state === 'done') return { state: 'done', wakeId: t.wakeId, seconds: t.seconds, did: t.did, said: t.said, items: t.items.map((i) => ({ id: i.id, type: i.type, title: i.title })) };
    if (t.state === 'failed') return { state: 'failed', error: t.error || (this.zh() ? '出错' : 'Error'), retryAt: t.retryAt, offline: !!t.offline, did: t.did };
    return t;
  }

  async goalAdd(statement: string): Promise<ActionResult> {
    const r = await this.act({ kind: 'goal_add', statement }, 15_000, true);
    return r.ok ? { ok: true, detail: this.zh() ? '总目标已建，它会在下一拍醒来定向' : 'Top goal added; Antevoro will orient on the next wake' } : r;
  }

  goalPatch(p: Methods['goals.patch']['params']): Promise<ActionResult> {
    return this.act({ kind: 'goal_patch', goalId: p.goalId, authority: p.authority ?? null, scope: p.scope ?? null, state: p.state ?? null, note: p.note }, 15_000, true);
  }

  guardSet(values: Record<string, unknown>, note: string): Promise<ActionResult> { return this.act({ kind: 'guard_set', values, note }, 15_000, true); }

  halt(why: string): Promise<ActionResult> { this.initHome(); return this.act({ kind: 'halt', why }, 20_000, true); }
  resume(): Promise<ActionResult> { this.initHome(); return this.act({ kind: 'resume' }, 20_000, false); }

  perceptionGrant(what: 'browser' | 'accessibility'): Promise<ActionResult> { return this.act({ kind: 'perception_grant', what }, 8_000, false); }

  secretSet(name: string, value: string): void {
    if (!value.trim()) throw new Error(this.zh() ? '密钥是空的' : 'API key is empty');
    this.initHome();
    writeSecret(this.home, name, value.trim());
  }

  service(action: 'install' | 'restart' | 'uninstall', roots: string[]): ActionResult {
    const zh = this.zh();
    if (action === 'restart') { launchd.restart(); return { ok: true, detail: zh ? '已让系统重新拉起' : 'Requested service restart' }; }
    if (action === 'uninstall') return launchd.uninstall() ? { ok: true, detail: zh ? '已停止并移除常驻服务' : 'Background service stopped and removed' } : { ok: false, detail: zh ? '没有装过常驻服务' : 'Background service is not installed' };
    if (!roots.length) return { ok: false, detail: zh ? '先在"工作区"里填至少一个目录，再安装常驻服务' : 'Add at least one workspace folder before installing the background service' };
    if (!existsSync(roots[0]!)) return { ok: false, detail: zh ? `工作区目录 ${roots[0]} 不存在：先在"工作区"里换成一个存在的目录` : `Workspace folder ${roots[0]} does not exist: choose an existing folder in Workspaces first` };
    this.initHome();
    launchd.install({ home: this.home, node: process.execPath, path: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', cwd: roots[0]! });
    return { ok: true, detail: zh ? '已安装并启动：登录后自动运行，意外退出会被重新拉起' : 'Installed and started: runs automatically at login and restarts if interrupted' };
  }

  async stopAll(): Promise<{ ok: boolean; stoppedLaunchd: boolean; stoppedPid: number | null }> {
    const uninstallFn = this.deps.uninstallLaunchd ?? (() => launchd.uninstall());
    const killFn = this.deps.killPid ?? ((pid: number) => {
      try { process.kill(pid, 'SIGTERM'); return true; } catch { return false; }
    });
    let stoppedLaunchd = false;
    try { stoppedLaunchd = uninstallFn(); } catch { /* ignore */ }
    const waitDown = async (limitMs: number): Promise<{ up: boolean; pid: number | null }> => {
      const deadline = Date.now() + limitMs;
      while (true) {
        const p = await ping(this.home);
        if (!p) return { up: false, pid: null };
        if (Date.now() >= deadline) return { up: true, pid: p.pid };
        await wait(120);
      }
    };
    const afterLaunchd = await waitDown(stoppedLaunchd ? 1500 : 0);
    let stoppedPid: number | null = null;
    if (afterLaunchd.up && afterLaunchd.pid && afterLaunchd.pid > 1 && afterLaunchd.pid !== process.pid) {
      if (killFn(afterLaunchd.pid)) {
        stoppedPid = afterLaunchd.pid;
        await waitDown(1500);
      }
    }
    return { ok: true, stoppedLaunchd, stoppedPid };
  }

  larkGrant(): ActionResult {
    const file = join(tmpdir(), `antevoro-lark-grant-${Date.now()}.command`);
    writeFileSync(file, `#!/bin/zsh\nexport ANTEVORO_HOME=${sh(this.home)}\n${sh(CLI)} lark grant\n`);
    chmodSync(file, 0o755);
    spawn('open', [file], { stdio: 'ignore', detached: true }).unref();
    return { ok: true, detail: this.zh() ? '已打开终端：按里面的提示在飞书里点一次"同意"' : 'Opened Terminal: follow the prompts to approve in Lark' };
  }
}
