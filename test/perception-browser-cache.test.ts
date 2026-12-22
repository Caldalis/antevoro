import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { DESKTOP_SOURCE, HELPER_SOURCE, LOOK_SOURCE, Perception, stateFile } from '../src/daemon/perception.ts';

function macosSdk(): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    return execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

function buildProbeBrowser(dir: string, sdk: string, bundleId: string): string {
  const macosDir = join(dir, 'ProbeBrowser.app', 'Contents', 'MacOS');
  mkdirSync(macosDir, { recursive: true });
  writeFileSync(
    join(dir, 'ProbeBrowser.app', 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>ProbeBrowser</string>
<key>CFBundleExecutable</key><string>ProbeBrowser</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>`,
  );
  const src = join(dir, 'probe-browser.swift');
  writeFileSync(src, `import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
DispatchQueue.main.asyncAfter(deadline: .now() + 20.0) { exit(0) }
app.run()
`);
  const exe = join(macosDir, 'ProbeBrowser');
  execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-sdk', sdk, '-o', exe, src], { stdio: 'pipe' });
  chmodSync(exe, 0o755);
  return exe;
}

async function waitForEvent(proc: ChildProcess, pred: (ev: Record<string, unknown>) => boolean, timeoutMs = 6_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: proc.stdout! });
    const timer = setTimeout(() => { rl.close(); reject(new Error('timeout waiting for perception event')); }, timeoutMs);
    rl.on('line', (line) => {
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (pred(ev)) {
          clearTimeout(timer);
          rl.close();
          resolve(ev);
        }
      } catch { /* ignore */ }
    });
  });
}

test('Perception 接收动态 browsers 事件：从 not-running 刷新为 granted 后立即更新快照与落盘状态', () => {
  const dir = tmp('perc-browser-refresh');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const p = new Perception({
    home: dir,
    config: { enabled: true, browser: true, titles: true, excludedApps: [], excludedHosts: [], sampleSeconds: 5, retentionDays: 14, look: { browser: false, terminal: false, editor: false, chat: false, other: false, screen: false } },
    store, bus, log: () => {},
  });

  p.ingestLine(JSON.stringify({ kind: 'hello', ts: '2026-12-22T01:00:00Z', browsers: { 'com.google.Chrome': 'not-running' }, locked: false }));
  assert.equal(p.snapshot().browsers['com.google.Chrome'], 'not-running');

  p.ingestLine(JSON.stringify({ kind: 'browsers', ts: '2026-12-22T01:01:00Z', browsers: { 'com.google.Chrome': 'granted' } }));
  assert.equal(p.snapshot().browsers['com.google.Chrome'], 'granted');
  const saved = JSON.parse(readFileSync(stateFile(dir), 'utf8')) as { browsers: Record<string, string> };
  assert.equal(saved.browsers['com.google.Chrome'], 'granted');

  p.ingestLine(JSON.stringify({ kind: 'sample', ts: '2026-12-22T01:01:05Z', app: 'Google Chrome', bundle: 'com.google.Chrome', idle_s: 1, locked: false, asleep: false, tab: { title: 'Antevoro', url: 'https://github.com/example/antevoro' } }));
  assert.equal(p.snapshot().front?.host, 'github.com');
  assert.equal(p.snapshot().front?.title, 'Antevoro');
  store.close();
});

test('main.swift 实测：启动时未运行的浏览器不永久缓存 not-running，启动与退出后自动重查并推送 browsers 更新', async (t) => {
  const sdk = macosSdk();
  if (!sdk) { t.skip('macOS Swift toolchain unavailable'); return; }

  const dir = tmp('browser-perm-cache');
  const bundleId = `co.antevoro.test.browser.${process.pid}.${Date.now()}`;
  const probeExe = buildProbeBrowser(dir, sdk, bundleId);

  // 在临时副本注入测试浏览器并缩短非 granted 的 TTL 为 1 秒，验证真实 AEDeterminePermissionToAutomateTarget + 缓存刷新链路
  const patchedMain = readFileSync(HELPER_SOURCE, 'utf8')
    .replace('"com.apple.Safari":', `"${bundleId}": "tell application id \\"${bundleId}\\" to get name",\n  "com.apple.Safari":`)
    .replace('func browserPresent(_ bundle: String) -> Bool {\n  NSWorkspace.shared', `func browserPresent(_ bundle: String) -> Bool {\n  if bundle == "${bundleId}" { return true }\n  return NSWorkspace.shared`)
    .replace('let PERM_TTL_RETRY: TimeInterval = 15', 'let PERM_TTL_RETRY: TimeInterval = 1');
  const tmpMain = join(dir, 'main.swift');
  writeFileSync(tmpMain, patchedMain);

  const helperBin = join(dir, 'antevoro-perception-test');
  execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-sdk', sdk, '-o', helperBin, tmpMain, DESKTOP_SOURCE, LOOK_SOURCE], { stdio: 'pipe' });

  // 同时验证未修改的真实 main.swift 的 --tabs 输出纯净（不混入 browsers 行）
  const prodBin = join(dir, 'antevoro-perception-prod');
  execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-sdk', sdk, '-o', prodBin, HELPER_SOURCE, DESKTOP_SOURCE, LOOK_SOURCE], { stdio: 'pipe' });
  const tabsOut = execFileSync(prodBin, ['--tabs'], { encoding: 'utf8' });
  for (const line of tabsOut.split('\n').filter(Boolean)) {
    const obj = JSON.parse(line) as { kind?: string };
    assert.equal(obj.kind, 'tabs');
  }

  const daemon = spawn(helperBin, ['--sample-ms', '350'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let browserProc: ChildProcess | null = null;
  try {
    const hello = await waitForEvent(daemon, (e) => e.kind === 'hello');
    const initBrowsers = hello.browsers as Record<string, string>;
    assert.equal(initBrowsers[bundleId], 'not-running', '启动时浏览器未打开，初始状态应为 not-running');

    // 启动浏览器：因 not-running 未被缓存，下一次扫查必须走出 not-running 并推送 browsers 事件
    const runningPromise = waitForEvent(daemon, (e) => e.kind === 'browsers' && typeof (e.browsers as Record<string, string>)[bundleId] === 'string' && (e.browsers as Record<string, string>)[bundleId] !== 'not-running');
    browserProc = spawn(probeExe, [], { stdio: 'ignore' });
    const afterLaunch = await runningPromise;
    assert.notEqual((afterLaunch.browsers as Record<string, string>)[bundleId], 'not-running');

    // 退出浏览器：非 granted 状态（如 would-prompt/denied）在短 TTL 过期后也必须重查并回到 not-running
    const backPromise = waitForEvent(daemon, (e) => e.kind === 'browsers' && (e.browsers as Record<string, string>)[bundleId] === 'not-running');
    browserProc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      if (browserProc!.exitCode !== null || browserProc!.signalCode !== null) resolve();
      else browserProc!.once('exit', () => resolve());
    });
    browserProc = null;
    const afterExit = await backPromise;
    assert.equal((afterExit.browsers as Record<string, string>)[bundleId], 'not-running');
  } finally {
    if (browserProc && browserProc.exitCode === null && browserProc.signalCode === null) browserProc.kill('SIGTERM');
    daemon.stdin!.end();
    daemon.kill('SIGTERM');
  }
});
