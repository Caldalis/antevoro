import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { loadConfig } from '../src/shared/config.ts';
import { outputContentItems } from '../src/daemon/tools/index.ts';

// 2026-12-03：纯文本模型在 screenshot 之后被上游 400，三次补跑把用户消息也丢了。
// 文本模型绝不能收到 inputImage；vision 默认关闭，[models.chief] vision = true 才发图。

test('工具结果：模型没开看图时只回文字，开了才把图片作为 inputImage 带上', () => {
  const shot = { ok: true, path: '/tmp/shot.jpg', note: '图' } as never;
  assert.deepEqual(outputContentItems(shot, false).map((i) => i.type), ['inputText']);
  assert.deepEqual(outputContentItems(shot, true).map((i) => i.type), ['inputImage', 'inputText']);
  const text = { ok: true, path: '/tmp/report.md' } as never;
  assert.deepEqual(outputContentItems(text, true).map((i) => i.type), ['inputText'], '不是图片就不带');
  const failed = { ok: false, rejected: '没截成', path: '/tmp/shot.jpg' } as never;
  assert.deepEqual(outputContentItems(failed, true).map((i) => i.type), ['inputText'], '失败的结果不带图');
});

test('没开看图：screenshot 直接拒绝，不截一张只回路径的图', async () => {
  const { screenshot } = await import('../src/daemon/tools/screenshot.ts');
  let gated = false;
  const ctx = { vision: false, home: '/tmp', look: { screenshotGate: async () => { gated = true; return { ok: true, app: null, bundle: null, window: null }; } } } as never;
  const r = await screenshot.handle({}, ctx);
  assert.equal(r.ok, false);
  assert.match((r as { rejected: string }).rejected, /没开看图/);
  assert.equal(gated, false, '拒绝发生在截图之前');
});

test('配置：vision 默认关闭；[models.chief] vision = true 才打开', () => {
  const dir = tmp('vision');
  writeFileSync(join(dir, 'config.toml'), '[models.chief]\nmodel = "m"\nprovider = "p"\n[models.hand]\nmodel = "m"\nprovider = "p"\n[models.adversary]\nmodel = "m"\nprovider = "p"\n');
  assert.equal(loadConfig(dir).models.chief.vision, false);
  writeFileSync(join(dir, 'config.toml'), '[models.chief]\nmodel = "m"\nprovider = "p"\nvision = true\n[models.hand]\nmodel = "m"\nprovider = "p"\n[models.adversary]\nmodel = "m"\nprovider = "p"\n');
  assert.equal(loadConfig(dir).models.chief.vision, true);
});
