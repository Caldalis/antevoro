import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { loadConfig } from '../src/shared/config.ts';

// 旧的 [lark] 段映射到 plugins.lark：桌面设置页写的还是 [lark]，迁成插件后它们照样生效

const MODEL_CFG = '[models.chief]\nmodel = "test"\nprovider = "test"\n[models.hand]\nmodel = "test"\nprovider = "test"\n[models.adversary]\nmodel = "test"\nprovider = "test"\n';
const load = (toml: string) => { const dir = tmp('plugin-cfg'); writeFileSync(join(dir, 'config.toml'), MODEL_CFG + toml); return loadConfig(dir); };

test('[lark] 映射到 plugins.lark；[plugins.lark] 里写了的优先；别的插件的选项原样交给它', () => {
  assert.deepEqual(load('').plugins, {});
  const a = load('[lark]\nenabled = false\ncalendar = false\ncalendar_lookahead_hours = 12\n');
  assert.equal(a.plugins.lark!.enabled, false);
  assert.deepEqual(a.plugins.lark!.options, { calendar: false, calendar_lookahead_hours: 12 });
  const b = load('[lark]\ncalendar = false\nmeetings = false\n\n[plugins.lark]\nenabled = true\nexclude = ["私人群"]\nmax_per_hour = 10\ncalendar = true\n');
  const l = b.plugins.lark!;
  assert.deepEqual([l.enabled, l.exclude, l.maxPerHour], [true, ['私人群'], 10]);
  assert.deepEqual(l.options, { calendar: true, meetings: false });
  const c = load('[plugins.mail]\nenabled = true\nfolder = "INBOX"\n');
  assert.deepEqual(c.plugins.mail!.options, { folder: 'INBOX' });
  assert.equal(c.plugins.lark, undefined);
});
