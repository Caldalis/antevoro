import { connect } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { isTable, parseToml } from '../shared/toml.ts';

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

// 从产品的 CODEX_HOME 配置里读提供方的 base_url：主机名与端口（没写端口按协议取 443 或 80）。给了提供方就只认它的，没给用第一个。
// 之前只取主机名、一律握 443：网关在别的端口（本地模型、内网代理）时永远"连不上"，出过一次错之后非紧急的唤醒就一直被按住
export function gatewayFrom(codexConfigPath: string, provider?: string): { host: string; port: number } | null {
  if (!existsSync(codexConfigPath)) return null;
  try {
    const cfg = parseToml(readFileSync(codexConfigPath, 'utf8'));
    const all = isTable(cfg.model_providers) ? cfg.model_providers : {};
    const url = (provider ? [all[provider]] : [...Object.values(all), cfg]).map((t) => (isTable(t) ? t.base_url : null)).find((x) => typeof x === 'string');
    const u = new URL(String(url));
    return u.hostname ? { host: u.hostname, port: u.port ? Number(u.port) : u.protocol === 'http:' ? 80 : 443 } : null;
  } catch { return null; }
}
export const gatewayHostFrom = (codexConfigPath: string): string | null => gatewayFrom(codexConfigPath)?.host ?? null;
