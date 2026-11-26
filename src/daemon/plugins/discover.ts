import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseManifest, type Manifest } from './protocol.ts';

// 找插件：子目录里有 plugin.json 就是一个。同名的先到先得，所以用户目录排在自带目录前面就能覆盖自带的

export interface Found { name: string; dir: string; bundled: boolean; manifest: Manifest | null; error: string | null }

export function discover(roots: Array<{ dir: string; bundled: boolean }>): Found[] {
  const seen = new Set<string>();
  const out: Found[] = [];
  for (const root of roots) {
    if (!existsSync(root.dir)) continue;
    for (const entry of readdirSync(root.dir).sort()) {
      const dir = join(root.dir, entry);
      const file = join(dir, 'plugin.json');
      try { if (!statSync(dir).isDirectory() || !existsSync(file)) continue; } catch { continue; }
      let found: Found;
      try {
        const p = parseManifest(JSON.parse(readFileSync(file, 'utf8')));
        found = p.ok
          ? { name: p.manifest.name, dir, bundled: root.bundled, manifest: p.manifest, error: null }
          : { name: entry, dir, bundled: root.bundled, manifest: null, error: p.why };
      } catch (e) {
        found = { name: entry, dir, bundled: root.bundled, manifest: null, error: `plugin.json 读不了：${e instanceof Error ? e.message : e}` };
      }
      if (seen.has(found.name)) continue;
      seen.add(found.name);
      out.push(found);
    }
  }
  return out;
}
