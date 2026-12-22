import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { tmp } from './support/tmp.ts';
import { DESKTOP_SOURCE, HELPER_SOURCE, LOOK_SOURCE } from '../src/daemon/perception.ts';

function macosSdk(): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    return execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

function buildProbeApp(dir: string, sdk: string, bundleId: string): string {
  const macosDir = join(dir, 'ProbeDesktop.app', 'Contents', 'MacOS');
  mkdirSync(macosDir, { recursive: true });
  writeFileSync(
    join(dir, 'ProbeDesktop.app', 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>ProbeDesktop</string>
<key>CFBundleExecutable</key><string>ProbeDesktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>`,
  );
  const src = join(dir, 'probe-app.swift');
  writeFileSync(src, `import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
DispatchQueue.main.asyncAfter(deadline: .now() + 20.0) { exit(0) }
app.run()
`);
  const exe = join(macosDir, 'ProbeDesktop');
  execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-sdk', sdk, '-o', exe, src], { stdio: 'pipe' });
  chmodSync(exe, 0o755);
  return exe;
}

function lineReader(proc: ChildProcess): () => Promise<Record<string, unknown>> {
  const queue: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  const rl = createInterface({ input: proc.stdout! });
  rl.on('line', (line) => {
    const w = waiters.shift();
    if (w) w(line);
    else queue.push(line);
  });
  return () => new Promise<Record<string, unknown>>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout reading helper line')), 10_000);
    const done = (line: string) => { clearTimeout(t); resolve(JSON.parse(line) as Record<string, unknown>); };
    const next = queue.shift();
    if (next !== undefined) done(next);
    else waiters.push(done);
  });
}

test('desktop.swift 源码绝不退回全局 .cghidEventTap', () => {
  const code = readFileSync(DESKTOP_SOURCE, 'utf8')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
  assert.equal(code.includes('.cghidEventTap'), false, '键盘事件不得退回全局 .cghidEventTap');
  assert.equal(code.includes('post(tap:'), false, '不得通过全局 tap 投递键盘事件');
  assert.match(code, /ev\.postToPid\(pid\)/, '键盘事件必须按锁定 pid 投递');
});

test('desktop.swift 实测：目标应用中途退出时立即中止 type/key，无 RunLoop 下实时感知退出且不退回全局投递', async (t) => {
  const sdk = macosSdk();
  if (!sdk) { t.skip('macOS Swift toolchain unavailable'); return; }

  const dir = tmp('desktop-exit');
  const helperBin = join(dir, 'antevoro-perception');
  execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-sdk', sdk, '-o', helperBin, HELPER_SOURCE, DESKTOP_SOURCE, LOOK_SOURCE], { stdio: 'pipe' });

  const bundleId = `co.antevoro.test.desktop.${process.pid}.${Date.now()}`;
  const probeExe = buildProbeApp(dir, sdk, bundleId);
  const target = spawn(probeExe, [], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 400));

  const helper = spawn(helperBin, ['--desktop', bundleId], { stdio: ['pipe', 'pipe', 'pipe'] });
  const nextLine = lineReader(helper);
  try {
    const hello = await nextLine();
    assert.equal(hello.id, 'hello');
    assert.equal(hello.ok, true);
    assert.equal(hello.running, true);
    assert.equal(hello.pid, target.pid);

    if (hello.ax === true) {
      // 非法按键在目标存活时明确返回不认识的按键
      helper.stdin!.write(`${JSON.stringify({ id: 1, op: 'key', key: 'not_a_key' })}\n`);
      const badKey = await nextLine();
      assert.equal(badKey.ok, false);
      assert.match(String(badKey.error ?? ''), /不认识的按键/);

      // 长文本输入中途终止目标应用：必须立即中止且 typed < 总长度
      const killTimer = setTimeout(() => { target.kill('SIGTERM'); }, 150);
      helper.stdin!.write(`${JSON.stringify({ id: 2, op: 'type', text: 'a'.repeat(80) })}\n`);
      const typeReply = await nextLine();
      clearTimeout(killTimer);
      assert.equal(typeReply.ok, false);
      assert.match(String(typeReply.error ?? ''), /已退出/);
      assert.ok(typeof typeReply.typed === 'number' && typeReply.typed < 80, `期望提前中止，实际 typed=${String(typeReply.typed)}`);
    } else {
      target.kill('SIGTERM');
    }

    await new Promise<void>((resolve) => {
      if (target.exitCode !== null || target.signalCode !== null) resolve();
      else target.once('exit', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 100));

    // 无 RunLoop 的 CLI 模式下，目标退出后 info 必须立即感知 running=false
    helper.stdin!.write(`${JSON.stringify({ id: 3, op: 'info' })}\n`);
    const infoReply = await nextLine();
    assert.equal(infoReply.ok, true);
    assert.equal(infoReply.running, false);

    if (hello.ax === true) {
      // 目标退出后发送 key 必须失败
      helper.stdin!.write(`${JSON.stringify({ id: 4, op: 'key', key: 'return' })}\n`);
      const keyReply = await nextLine();
      assert.equal(keyReply.ok, false);
    }
  } finally {
    helper.kill('SIGTERM');
    if (target.exitCode === null && target.signalCode === null) target.kill('SIGTERM');
  }
});
