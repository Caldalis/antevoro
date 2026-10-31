import { connect } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';

// 模型网关可达性（D2 不碰：这只是一次 TCP 握手，不调模型）。断线退避与睡醒补跑都要先问一句"现在连得上吗"，
// 不然 Mac 醒了 VPN 还没连上，一次失败又把退避表从头走一遍（2026-10-31 实测：整理失败 7 次全是这个原因）。

export class Reachability {
  readonly host: string;
  readonly port: number;
  private last: { at: number; ok: boolean } | null = null;
  constructor(host: string, port = 443) { this.host = host; this.port = port; }

  async check(now = Date.now(), ttlMs = 60_000): Promise<boolean> {
    if (this.last && now - this.last.at < ttlMs) return this.last.ok;
    const ok = await new Promise<boolean>((resolve) => {
      const s = connect({ host: this.host, port: this.port, timeout: 3000 });
      const done = (v: boolean) => { s.destroy(); resolve(v); };
      s.once('connect', () => done(true));
      s.once('timeout', () => done(false));
      s.once('error', () => done(false));
    });
    this.last = { at: now, ok };
    return ok;
  }
}

// 从产品的 CODEX_HOME 配置里读提供方的 base_url 主机名
export function gatewayHostFrom(codexConfigPath: string): string | null {
  if (!existsSync(codexConfigPath)) return null;
  const m = /^\s*base_url\s*=\s*"([^"]+)"/m.exec(readFileSync(codexConfigPath, 'utf8'));
  if (!m) return null;
  try { return new URL(m[1]!).hostname || null; } catch { return null; }
}
