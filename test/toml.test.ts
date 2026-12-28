import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { parseToml } from '../src/shared/toml.ts';
import { applyChanges, editConfig } from '../src/desktop/bridge/configfile.ts';
import { ensureCodexEnvPolicy, ensureCodexFeatures, ensureCodexWebSearchOff } from '../src/daemon/init.ts';
import { gatewayFrom } from '../src/daemon/reachability.ts';

test('toml：以反斜杠结尾的字符串不打乱引号，后面的注释和下一项都认得', () => {
  assert.deepEqual(parseToml('a = "C:\\\\"  # 说明\nb = ["C:\\\\", "d\\"e"]\nc = [\n  "C:\\\\", # x\n  "d",\n]\n'), { a: 'C:\\', b: ['C:\\', 'd"e'], c: ['C:\\', 'd'] });
});

test('toml：嵌套的多行数组读到配对的右括号为止', () => {
  assert.deepEqual(parseToml('a = [\n  ["x", "y"],\n  ["z"]\n]\nb = [[1, 2], [\n  3 # ]\n]]\nc = 1\n'), { a: [['x', 'y'], ['z']], b: [[1, 2], [3]], c: 1 });
});

test('toml：内联表、单引号字面串、多行串、点号键、数组表、带点的引号表头', () => {
  assert.deepEqual(parseToml('h = { "X-A" = "1, }", api-version = \'2026\', n = { y = [1, { z = true }] }, a.b = 2 }\ne = {}\n'), { h: { 'X-A': '1, }', 'api-version': '2026', n: { y: [1, { z: true }] }, a: { b: 2 } }, e: {} });
  assert.deepEqual(parseToml("a = 'C:\\x\\'  # c\nb = ['x # y', '\"']\n"), { a: 'C:\\x\\', b: ['x # y', '"'] });
  assert.deepEqual(parseToml('a = """\nx "y"\n  z\\\n   w"""\nb = \'\'\'\nraw \\n # 不是注释\n[x]\n\'\'\'\nc = """q"""" # 收尾前多一个引号\n'), { a: 'x "y"\n  zw', b: 'raw \\n # 不是注释\n[x]\n', c: 'q"' });
  assert.deepEqual(parseToml('a.b = 1\n"a=b" = 2\n[t]\nx."y.z".w = 3\n[[s.c]]\nn = 1\n[s.c.d]\nm = 2\n[[s.c]]\nn = 3\n[projects."/a/b.c]"]\ntrust = "x"\n'), {
    a: { b: 1 }, 'a=b': 2, t: { x: { 'y.z': { w: 3 } } }, s: { c: [{ n: 1, d: { m: 2 } }, { n: 3 }] }, projects: { '/a/b.c]': { trust: 'x' } },
  });
  assert.deepEqual(parseToml('a = +1_000\nb = 0xff\nc = 1.5e3\nd = -inf\ne = 2026-12-25T10:00:00+08:00\nf = 07:30:00\n'), { a: 1000, b: 255, c: 1500, d: -Infinity, e: '2026-12-25T10:00:00+08:00', f: '07:30:00' });
});

test('toml：手写的配置宽着读：重复的表合并、重复的键后写的算，中文键、全角空格、CRLF 都认', () => {
  assert.deepEqual(parseToml('\uFEFF[a]\r\nx = 1\r\n[b]\r\n[a]\r\nx = 2\r\ny = "z"\r\n[插件.微信]\r\n开　=　true\r\n'), { a: { x: 2, y: 'z' }, b: {}, 插件: { 微信: { 开: true } } });
});

test('toml：写错了说是第几行', () => {
  for (const [text, want] of [
    ['a = 1\nb\n', /第 2 行/], ['a = 1\n\nb = nope\n', /第 3 行.*nope/], ['a = "x\nb = 1\n', /第 1 行/], ['a = 1\nb = "x" y\n', /第 2 行/], ['a = [\n  1\n  2\n]\n', /第 3 行/],
    ['a = [\n  1,\n', /第 1 行/], ['[a\nb = 1\n', /第 1 行/], ['h = { a = 1\n', /第 1 行/], ['a = """\nx\n', /第 1 行/], ['a =\nb = 1\n', /第 1 行/], ['a = "\\q"\n', /第 1 行/],
  ] as Array<[string, RegExp]>) assert.throws(() => parseToml(text), want, text);
});

test('改配置：值以反斜杠结尾、数组里套数组时，只动要改的那个值，同一节别的键不丢', () => {
  const slash = '[perception]\nexcluded_apps = ["C:\\\\"]  # 说明\ntitles = true\nretention_days = 7\n';
  assert.equal(editConfig(slash, [{ section: 'perception', key: 'excluded_apps', value: ['x'] }]), slash.replace('["C:\\\\"]', '["x"]'));
  const nested = '[perception]\nfoo = [\n  ["a", "b"],\n  ["c"]\n]\ntitles = true\n\n# 下一节\n[chief]\nrotate = "daily"\n';
  assert.equal(editConfig(nested, [{ section: 'perception', key: 'titles', value: false }]), nested.replace('titles = true', 'titles = false'));
  assert.equal(editConfig(nested, [{ section: 'perception', key: 'browser', value: false }]), nested.replace('titles = true\n', 'titles = true\nbrowser = false\n'), '新键跟在这一节最后一个键后面，不插进数组里');
  assert.equal(applyChanges(nested, [{ section: 'perception', key: 'titles', value: null }]), nested.replace('titles = true\n', ''));
});

test('改配置：多行串里像表头的行不算表头；没有结尾换行、键前有缩进、写成点号键都照样改', () => {
  const block = '[plugins.gmail]\nnote = """\n[chief]\nrotate = "never"\n"""\nenabled = false\n[chief]\nrotate = "daily"\n';
  assert.equal(editConfig(block, [{ section: 'chief', key: 'rotate', value: 'never' }]), block.replace('"daily"', '"never"'));
  assert.equal(editConfig('[chief]\nrotate = "daily"', [{ section: 'web', key: 'enabled', value: false }, { section: 'chief', key: 'rotate', value: 'never' }]), '[chief]\nrotate = "never"\n\n[web]\nenabled = false\n');
  assert.equal(editConfig('[web]\n  enabled   = true # 联网\n', [{ section: 'web', key: 'enabled', value: false }]), '[web]\n  enabled   = false # 联网\n');
  assert.equal(editConfig('[models]\nchief.model = "a"\n', [{ section: 'models.chief', key: 'model', value: 'b' }]), '[models]\nchief.model = "b"\n');
  assert.equal(applyChanges('', [{ section: 'web', key: 'enabled', value: false }]).trim(), '[web]\nenabled = false');
});

const ENSURE = (p: string): void => { ensureCodexFeatures(p); ensureCodexEnvPolicy(p); ensureCodexWebSearchOff(p); };

test('codex 配置：表头后面有注释、写成点号键、值后面紧跟注释，补默认值时不补出重复的表', () => {
  const p = join(tmp('codex-toml'), 'config.toml');
  const patched = (text: string): string => { writeFileSync(p, text); ENSURE(p); const once = readFileSync(p, 'utf8'); ENSURE(p); assert.equal(readFileSync(p, 'utf8'), once, '再跑一遍不变'); return once; };
  const count = (text: string, re: RegExp): number => (text.match(re) ?? []).length;

  const commented = patched('model = "m"\n\n[features]  # 开关\nhooks = false\ngoals = true  # 试试\n\n[shell_environment_policy] # 环境\nexclude = ["*KEY*"]\n');
  assert.equal(count(commented, /^\[features\]/gm), 1); assert.equal(count(commented, /^\[shell_environment_policy\]/gm), 1);
  assert.deepEqual(parseToml(commented), { model: 'm', web_search: 'disabled', features: { hooks: false, goals: false, memories: false }, shell_environment_policy: { exclude: ['*KEY*'] } });
  assert.match(commented, /goals = false  # 试试/, '用户的注释留着');

  const dotted = patched('model = "m"\nfeatures.goals = true\n');
  assert.equal(count(dotted, /goals/g), 1, '已经写过的键就地改，不另起一份');
  assert.equal((parseToml(dotted).features as Record<string, unknown>).memories, false);
  assert.equal(count(dotted, /^\[features\]/gm), 0, '点号键定义过的表不能再写表头');

  const tight = patched('notify = [\n  ["a"],\n]\nweb_search = \'live\'\n[features]\ngoals = false# x\nmemories = false\n');
  assert.equal(parseToml(tight).web_search, 'disabled'); assert.deepEqual(parseToml(tight).notify, [['a']]);
  assert.match(tight, /goals = false# x\n/, '本来就关着的一个字不动');
});

test('网关地址：单引号、内联表、点号键写的 base_url 都认；有好几个提供方时用心智在用的那个', () => {
  const dir = tmp('gw-toml');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'config.toml');
  writeFileSync(p, "[model_providers.a]\nbase_url = 'https://a.test/v1'\n[model_providers.b]\nhttp_headers = { x = \"1\" }\nbase_url = \"http://b.test:8080/v1\"\n");
  assert.deepEqual(gatewayFrom(p), { host: 'a.test', port: 443 });
  assert.deepEqual(gatewayFrom(p, 'b'), { host: 'b.test', port: 8080 });
  assert.equal(gatewayFrom(p, 'nope'), null, '名字对不上就不猜：握一个不相干的主机，连不上会白白按住唤醒');
  writeFileSync(p, 'model_providers.c = { name = "c", base_url = "https://c.test/v1" }\n');
  assert.deepEqual(gatewayFrom(p), { host: 'c.test', port: 443 });
  writeFileSync(p, '# base_url = "https://comment.test/v1"\nmodel = "m"\n');
  assert.equal(gatewayFrom(p), null, '注释里的不算');
  writeFileSync(p, 'model = "m"\nbad line\n[model_providers.d]\nbase_url = "https://d.test/v1"\n');
  assert.equal(gatewayFrom(p), null, '读不了的配置不猜');
});
