import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import type { UpdateState } from '../src/desktop/api.ts';

const updaterMod = createRequire(import.meta.url)('../src/desktop/shell/updater.cjs') as {
  parseVersion(raw: unknown): { major: number; minor: number; patch: number; pre: string[]; normalized: string } | null;
  compareVersions(a: string, b: string): number | null;
  isSafeUrl(rawUrl: string, allowLocalhost?: boolean): boolean;
  isAllowedReleaseUrl(rawUrl: string, allowLocalhost?: boolean): boolean;
  safeAssetFileName(raw: string): string | null;
  parseSha256(text: string, fileName?: string): string | null;
  cleanPrefs(raw: unknown): { autoCheck: boolean; skippedVersion: string | null };
  parseGitHubRelease(payload: unknown, arch?: string, allowLocalhost?: boolean): Record<string, unknown> | null;
  createUpdater(opts: Record<string, unknown>): {
    getState(): UpdateState;
    start(): void;
    stop(): void;
    check(params?: { manual?: boolean }): Promise<UpdateState>;
    download(): Promise<UpdateState>;
    cancelDownload(): UpdateState;
    openInstaller(): Promise<{ ok: boolean; error: string }>;
    revealInstaller(): boolean;
    openReleasePage(): Promise<boolean>;
    setAutoCheck(enabled: boolean): UpdateState;
    skipVersion(version?: string | null): UpdateState;
    dismiss(): UpdateState;
  };
};

async function startFixtureServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const srv = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    }),
  };
}

test('更新器纯函数：版本比较、安全 URL/文件名校验、SHA-256 解析、Release 资产挑选、偏好清洗', () => {
  assert.equal(updaterMod.compareVersions('v0.0.3', '0.0.2'), 1);
  assert.equal(updaterMod.compareVersions('0.10.0', '0.2.9'), 1);
  assert.equal(updaterMod.compareVersions('0.0.2', 'v0.0.2'), 0);
  assert.equal(updaterMod.compareVersions('0.0.3', '0.0.3-beta.1'), 1);
  assert.equal(updaterMod.compareVersions('0.0.3-beta.2', '0.0.3-beta.1'), 1);
  assert.equal(updaterMod.compareVersions('bad', '0.0.2'), null);

  assert.equal(updaterMod.isSafeUrl('https://github.com/Caldalis/antevoro/releases'), true);
  assert.equal(updaterMod.isSafeUrl('http://github.com/Caldalis/antevoro'), false);
  assert.equal(updaterMod.isSafeUrl('https://user:pass@github.com/Caldalis/antevoro'), false);
  assert.equal(updaterMod.isSafeUrl('https://127.0.0.1/file.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://192.168.1.5/file.dmg'), false);
  assert.equal(updaterMod.isSafeUrl('https://169.254.169.254/latest'), false);
  assert.equal(updaterMod.isSafeUrl('https://[::1]/file.dmg'), false);
  assert.equal(updaterMod.isAllowedReleaseUrl('https://api.github.com/repos/Caldalis/antevoro/releases/latest'), true);
  assert.equal(updaterMod.isAllowedReleaseUrl('https://objects.githubusercontent.com/a/b'), true);
  assert.equal(updaterMod.isAllowedReleaseUrl('https://evil.example/Antevoro.dmg'), false);

  assert.equal(updaterMod.safeAssetFileName('Antevoro-0.0.3-arm64.dmg'), 'Antevoro-0.0.3-arm64.dmg');
  assert.equal(updaterMod.safeAssetFileName('../Antevoro-0.0.3-arm64.dmg'), null);
  assert.equal(updaterMod.safeAssetFileName('sub/Antevoro-0.0.3-arm64.dmg'), null);
  assert.equal(updaterMod.safeAssetFileName('Antevoro-0.0.3-arm64.zip'), null);

  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);
  assert.equal(updaterMod.parseSha256(`${h1}  Antevoro-0.0.3-arm64.dmg\n`, 'Antevoro-0.0.3-arm64.dmg'), h1);
  assert.equal(updaterMod.parseSha256(`${h1}  other.dmg\n${h2} *Antevoro-0.0.3-arm64.dmg\n`, 'Antevoro-0.0.3-arm64.dmg'), h2);
  assert.equal(updaterMod.parseSha256(h1), h1);
  assert.equal(updaterMod.parseSha256('not-a-hash'), null);

  const rel = updaterMod.parseGitHubRelease({
    tag_name: 'v0.0.3',
    name: 'v0.0.3',
    body: 'Bug fixes',
    html_url: 'https://github.com/Caldalis/antevoro/releases/tag/v0.0.3',
    assets: [
      { name: 'Antevoro-0.0.3-x64.dmg', browser_download_url: 'https://github.com/Caldalis/antevoro/releases/download/v0.0.3/Antevoro-0.0.3-x64.dmg', size: 100 },
      { name: 'Antevoro-0.0.3-arm64.dmg', browser_download_url: 'https://github.com/Caldalis/antevoro/releases/download/v0.0.3/Antevoro-0.0.3-arm64.dmg', size: 200 },
      { name: 'Antevoro-0.0.3-arm64.dmg.sha256', browser_download_url: 'https://github.com/Caldalis/antevoro/releases/download/v0.0.3/Antevoro-0.0.3-arm64.dmg.sha256', size: 90 },
    ],
  }, 'arm64');
  assert.ok(rel);
  assert.equal(rel.version, '0.0.3');
  assert.equal(rel.assetName, 'Antevoro-0.0.3-arm64.dmg');
  assert.match(String(rel.sha256Url), /\.dmg\.sha256$/);

  assert.equal(updaterMod.parseGitHubRelease({ tag_name: 'v0.0.3', draft: true, assets: [] }, 'arm64'), null);
  assert.equal(updaterMod.parseGitHubRelease({ tag_name: 'v0.0.3', prerelease: true, assets: [] }, 'arm64'), null);
  assert.equal(updaterMod.parseGitHubRelease({
    tag_name: 'v0.0.3',
    assets: [{ name: 'Antevoro-0.0.3-arm64.dmg', browser_download_url: 'https://evil.example/Antevoro-0.0.3-arm64.dmg' }],
  }, 'arm64'), null, '非 GitHub 资产链接会被过滤');

  assert.deepEqual(updaterMod.cleanPrefs(null), { autoCheck: true, skippedVersion: null });
  assert.deepEqual(updaterMod.cleanPrefs({ autoCheck: false, skippedVersion: 'v0.0.4', extra: 1 }), { autoCheck: false, skippedVersion: '0.0.4' });
  assert.deepEqual(updaterMod.cleanPrefs({ autoCheck: 'no', skippedVersion: 'invalid' }), { autoCheck: true, skippedVersion: null });
});

test('更新器端到端：检查不自动下载、用户同意后走重定向流式下载、SHA-256 校验通过后打开并支持缓存复用', async () => {
  const dir = tmp('updater-ok');
  const userDataDir = join(dir, 'userData');
  const downloadsDir = join(dir, 'downloads');
  const dmgContent = Buffer.from('fake-dmg-payload-'.repeat(4096));
  const dmgHash = createHash('sha256').update(dmgContent).digest('hex');

  let dmgRequests = 0;
  const srv = await startFixtureServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v0.0.3',
        name: 'Antevoro 0.0.3',
        body: '## Highlights\n- Added update check',
        published_at: '2026-12-08T00:00:00Z',
        html_url: `${srv.baseUrl}/releases/tag/v0.0.3`,
        assets: [
          { name: 'Antevoro-0.0.3-arm64.dmg', browser_download_url: `${srv.baseUrl}/download/dmg`, size: dmgContent.length },
          { name: 'Antevoro-0.0.3-arm64.dmg.sha256', browser_download_url: `${srv.baseUrl}/download/sha256`, size: 96 },
        ],
      }));
      return;
    }
    if (req.url === '/download/sha256') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${dmgHash}  Antevoro-0.0.3-arm64.dmg\n`);
      return;
    }
    if (req.url === '/download/dmg') {
      res.writeHead(302, { location: '/cdn/Antevoro-0.0.3-arm64.dmg' });
      res.end();
      return;
    }
    if (req.url === '/cdn/Antevoro-0.0.3-arm64.dmg') {
      dmgRequests++;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(dmgContent.length) });
      res.end(dmgContent);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const opened: string[] = [];
  const revealed: string[] = [];
  const updater = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir,
    downloadsDir,
    apiUrl: `${srv.baseUrl}/releases/latest`,
    releasesPageUrl: `${srv.baseUrl}/releases`,
    arch: 'arm64',
    allowLocalhost: true,
    openPath: async (p: string) => { opened.push(p); return ''; },
    revealPath: (p: string) => { revealed.push(p); },
  });

  try {
    const checked = await updater.check({ manual: true });
    assert.equal(checked.status, 'available');
    assert.equal(checked.release?.version, '0.0.3');
    assert.equal(dmgRequests, 0, '检查更新绝不会自动下载安装包');
    assert.equal(checked.bannerVisible, true);

    const downloaded = await updater.download();
    assert.equal(downloaded.status, 'downloaded');
    assert.equal(downloaded.verified, true);
    assert.equal(dmgRequests, 1);
    const expectedPath = join(downloadsDir, 'Antevoro-0.0.3-arm64.dmg');
    assert.equal(downloaded.installerPath, expectedPath);
    assert.deepEqual(readFileSync(expectedPath), dmgContent);
    assert.deepEqual(opened, [expectedPath]);
    assert.deepEqual(readdirSync(downloadsDir), ['Antevoro-0.0.3-arm64.dmg'], '不残留临时 .part 文件');

    assert.equal(updater.revealInstaller(), true);
    assert.deepEqual(revealed, [expectedPath]);

    // 再次触发同一版本下载：直接复用已验证的本地 DMG，不再发网络请求
    const reused = await updater.download();
    assert.equal(reused.status, 'downloaded');
    assert.equal(reused.verified, true);
    assert.equal(dmgRequests, 1, '已校验存在的 DMG 直接复用');
    assert.equal(opened.length, 2);
  } finally {
    updater.stop();
    await srv.close();
  }
});

test('更新器防护：SHA-256 不匹配删文件不打开、.sha256 拉取失败中止、取消下载清临时文件、不安全重定向被拒', async () => {
  const dir = tmp('updater-fail');
  const userDataDir = join(dir, 'userData');
  const downloadsDir = join(dir, 'downloads');
  let mode: 'mismatch' | 'sha_fail' | 'slow' | 'bad_redirect' = 'mismatch';

  const srv = await startFixtureServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v0.0.4',
        body: 'Notes',
        html_url: `${srv.baseUrl}/releases/tag/v0.0.4`,
        assets: [
          { name: 'Antevoro-0.0.4-arm64.dmg', browser_download_url: `${srv.baseUrl}/download/dmg`, size: 1024 },
          { name: 'Antevoro-0.0.4-arm64.dmg.sha256', browser_download_url: `${srv.baseUrl}/download/sha256`, size: 96 },
        ],
      }));
      return;
    }
    if (req.url === '/download/sha256') {
      if (mode === 'sha_fail') { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${'f'.repeat(64)}  Antevoro-0.0.4-arm64.dmg\n`);
      return;
    }
    if (req.url === '/download/dmg') {
      if (mode === 'bad_redirect') {
        res.writeHead(302, { location: 'http://evil.example/Antevoro-0.0.4-arm64.dmg' });
        res.end();
        return;
      }
      if (mode === 'slow') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100000' });
        res.write(Buffer.alloc(1024, 1));
        const timer = setTimeout(() => { res.end(); }, 10_000);
        timer.unref();
        req.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.from('tampered-dmg-bytes'));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const opened: string[] = [];
  const updater = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir,
    downloadsDir,
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
    openPath: async (p: string) => { opened.push(p); return ''; },
  });

  try {
    await updater.check({ manual: true });

    // 1. SHA-256 不匹配：拒绝落盘、删除临时文件、不打开
    mode = 'mismatch';
    const mismatch = await updater.download();
    assert.equal(mismatch.status, 'error');
    assert.equal(mismatch.errorCode, 'sha_mismatch');
    assert.equal(mismatch.errorPhase, 'download');
    assert.equal(opened.length, 0);
    assert.deepEqual(readdirSync(downloadsDir), [], '校验失败不留下任何文件');

    // 2. .sha256 拉取失败：中止下载，绝不跳过校验
    mode = 'sha_fail';
    const shaFail = await updater.download();
    assert.equal(shaFail.status, 'error');
    assert.equal(shaFail.errorCode, 'sha_fetch');
    assert.equal(opened.length, 0);

    // 3. 跳转到非 HTTPS 外部地址：被拦截
    mode = 'bad_redirect';
    const badRedir = await updater.download();
    assert.equal(badRedir.status, 'error');
    assert.equal(badRedir.errorCode, 'invalid_url');
    assert.equal(opened.length, 0);

    // 4. 下载中途取消：回到 available 且清理临时文件
    mode = 'slow';
    const dlPromise = updater.download();
    await new Promise((r) => setTimeout(r, 80));
    updater.cancelDownload();
    const cancelled = await dlPromise;
    assert.equal(cancelled.status, 'available');
    assert.equal(cancelled.errorCode, null);
    assert.deepEqual(readdirSync(downloadsDir), [], '取消下载不残留 .part 文件');
  } finally {
    updater.stop();
    await srv.close();
  }
});

test('更新器静默检查、跳过/稍后偏好持久化和已是最新版状态', async () => {
  const dir = tmp('updater-prefs');
  const userDataDir = join(dir, 'userData');
  const downloadsDir = join(dir, 'downloads');
  mkdirSync(downloadsDir, { recursive: true });
  let apiMode: 'rate_limit' | 'same_version' | 'newer' = 'rate_limit';

  const srv = await startFixtureServer((req, res) => {
    if (req.url !== '/releases/latest') { res.writeHead(404); res.end(); return; }
    if (apiMode === 'rate_limit') { res.writeHead(403); res.end('rate limit'); return; }
    const tag = apiMode === 'same_version' ? 'v0.0.2' : 'v0.0.5';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      tag_name: tag,
      html_url: `${srv.baseUrl}/releases/tag/${tag}`,
      assets: [{ name: `Antevoro-${tag.slice(1)}-arm64.dmg`, browser_download_url: `${srv.baseUrl}/dl/${tag}` }],
    }));
  });

  const make = () => updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir,
    downloadsDir,
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
  });

  try {
    const u1 = make();
    try {
    // 后台静默检查失败不进入 error 打扰用户
    const silentFail = await u1.check({ manual: false });
    assert.equal(silentFail.status, 'idle');
    assert.equal(silentFail.errorCode, null);

    // 手动检查遇到限流明确报错
    const manualFail = await u1.check({ manual: true });
    assert.equal(manualFail.status, 'error');
    assert.equal(manualFail.errorCode, 'rate_limited');
    assert.equal(manualFail.bannerVisible, false, '检查出错不弹顶部横幅');

    // 已是最新
    apiMode = 'same_version';
    const same = await u1.check({ manual: true });
    assert.equal(same.status, 'up-to-date');
    assert.equal(same.release, null);

    // 发现新版 → 稍后收起 → 跳过版本并持久化
    apiMode = 'newer';
    const found = await u1.check({ manual: true });
    assert.equal(found.status, 'available');
    assert.equal(found.bannerVisible, true);

    const dismissed = u1.dismiss();
    assert.equal(dismissed.bannerVisible, false);

    // 再次手动检查会重新解除本次会话的 dismiss
    const rechecked = await u1.check({ manual: true });
    assert.equal(rechecked.bannerVisible, true);

    const skipped = u1.skipVersion('0.0.5');
    assert.equal(skipped.skippedVersion, '0.0.5');
    assert.equal(skipped.bannerVisible, false);

    u1.setAutoCheck(false);
    assert.ok(existsSync(join(userDataDir, 'update.json')));
  } finally {
    u1.stop();
  }

    // 新实例重启后读回持久化偏好
    const u2 = make();
    try {
      assert.equal(u2.getState().autoCheck, false);
      assert.equal(u2.getState().skippedVersion, '0.0.5');
    } finally {
      u2.stop();
    }
  } finally {
    await srv.close();
  }
});

test('更新器边界：无 sha256 资产不标已校验、下载截断拦截、并发请求去重、删除安装包后回退、网络异常区分静默与手动', async () => {
  const dir = tmp('updater-edge');
  const userDataDir = join(dir, 'userData');
  const downloadsDir = join(dir, 'downloads');
  let checkCalls = 0;
  let dmgCalls = 0;
  let truncate = false;

  const srv = await startFixtureServer((req, res) => {
    if (req.url === '/releases/latest') {
      checkCalls++;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v0.0.6',
          html_url: `${srv.baseUrl}/releases/tag/v0.0.6`,
          assets: [
            { name: 'Antevoro-0.0.6-arm64.dmg', browser_download_url: `${srv.baseUrl}/download/dmg`, size: 64 },
          ],
        }));
      }, 40);
      return;
    }
    if (req.url === '/download/dmg') {
      dmgCalls++;
      if (truncate) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '1024' });
        res.write(Buffer.from('short'), () => { res.socket?.destroy(); });
        return;
      }
      setTimeout(() => {
        const body = Buffer.alloc(64, 7);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) });
        res.end(body);
      }, 40);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const updater = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir,
    downloadsDir,
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
    openPath: async () => '',
  });

  try {
    // 并发检查去重
    const [c1, c2] = await Promise.all([updater.check({ manual: true }), updater.check({ manual: true })]);
    assert.equal(c1.status, 'available');
    assert.equal(c2.status, 'available');
    assert.equal(checkCalls, 1, '并发检查复用同一个请求');

    // 服务端截断流：报 download_incomplete 并清掉 .part
    truncate = true;
    const trunc = await updater.download();
    assert.equal(trunc.status, 'error');
    assert.equal(trunc.errorCode, 'download_incomplete');
    assert.deepEqual(readdirSync(downloadsDir), []);

    // 无 sha256 资产：可正常下载但 verified=false；并发下载去重
    truncate = false;
    dmgCalls = 0;
    const [d1, d2] = await Promise.all([updater.download(), updater.download()]);
    assert.equal(d1.status, 'downloaded');
    assert.equal(d2.status, 'downloaded');
    assert.equal(d1.verified, false, '没有 sha256 资产时不伪称已校验');
    assert.equal(dmgCalls, 1, '并发下载复用同一次任务');

    // 用户删掉 DMG 后再点打开：报错并安全回退到 available
    assert.ok(d1.installerPath);
    rmSync(d1.installerPath, { force: true });
    const openRes = await updater.openInstaller();
    assert.equal(openRes.ok, false);
    assert.equal(updater.getState().status, 'available');
    assert.equal(updater.getState().installerPath, null);
  } finally {
    updater.stop();
    await srv.close();
  }

  // 网络直接异常：静默不报错，手动报错 network
  const offline = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir: join(dir, 'offline'),
    downloadsDir,
    apiUrl: 'https://api.github.com/repos/Caldalis/antevoro/releases/latest',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  try {
    const s = await offline.check({ manual: false });
    assert.equal(s.status, 'idle');
    assert.equal(s.errorCode, null);
    const m = await offline.check({ manual: true });
    assert.equal(m.status, 'error');
    assert.equal(m.errorCode, 'network');
    assert.match(m.errorDetail ?? '', /ECONNREFUSED/);
  } finally {
    offline.stop();
  }
});

test('更新器健壮性：静默检查升级为手动、下载停滞超时、下载目录不可写不崩溃、打开失败可重试、开发态不自动检查', async () => {
  const dir = tmp('updater-robust');
  let apiCalls = 0;
  let dmgCalls = 0;
  let apiFail = true;

  const srv = await startFixtureServer((req, res) => {
    if (req.url === '/releases/latest') {
      apiCalls++;
      setTimeout(() => {
        if (apiFail) { res.writeHead(500); res.end('err'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v0.0.7',
          html_url: `${srv.baseUrl}/releases/tag/v0.0.7`,
          assets: [{ name: 'Antevoro-0.0.7-arm64.dmg', browser_download_url: `${srv.baseUrl}/download/dmg`, size: 4096 }],
        }));
      }, 40);
      return;
    }
    if (req.url === '/download/dmg') {
      dmgCalls++;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '4096' });
      res.write(Buffer.alloc(64, 9));
      const timer = setTimeout(() => { res.end(); }, 10_000);
      timer.unref();
      req.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // 1. 静默检查进行中并发点手动检查 → 失败必须可见（升级为 manual）
  const downloadsDir = join(dir, 'downloads');
  try {
  const u1 = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir: join(dir, 'u1'),
    downloadsDir,
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
    stallTimeoutMs: 120,
  });
  try {
    const pSilent = u1.check({ manual: false });
    const pManual = u1.check({ manual: true });
    const [r1, r2] = await Promise.all([pSilent, pManual]);
    assert.equal(r1.status, 'error');
    assert.equal(r2.status, 'error');
    assert.equal(r2.errorCode, 'network');
    assert.equal(apiCalls, 1);

    // 2. 下载停滞超时：触发 stallTimeoutMs 报错并清理 .part，不是当成取消
    apiFail = false;
    await u1.check({ manual: true });
    const stalled = await u1.download();
    assert.equal(stalled.status, 'error');
    assert.equal(stalled.errorCode, 'network');
    assert.match(stalled.errorDetail ?? '', /timed out/i);
    assert.deepEqual(readdirSync(downloadsDir), []);
  } finally {
    u1.stop();
  }

  // 3. 下载目录本身是个普通文件（不可写）→ 不抛未捕获异常，优雅返回 error
  const blockedDownloads = join(dir, 'not-a-dir');
  writeFileSync(blockedDownloads, 'file');
  const uBadDir = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir: join(dir, 'u-bad'),
    downloadsDir: blockedDownloads,
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
  });
  try {
    await uBadDir.check({ manual: true });
    const failed = await uBadDir.download();
    assert.equal(failed.status, 'error');
    assert.equal(failed.errorPhase, 'download');
  } finally {
    uBadDir.stop();
  }

  // 4. 开发态（packaged: false）调用 start() 不启动后台自动检查；打包态自动检查且不自动下载
  const devBefore = apiCalls;
  const uDev = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: false,
    userDataDir: join(dir, 'u-dev'),
    downloadsDir: join(dir, 'dl-dev'),
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
    initialDelayMs: 20,
    intervalMs: 60_000,
  });
  uDev.start();
  await new Promise((r) => setTimeout(r, 90));
  uDev.stop();
  assert.equal(apiCalls, devBefore, '开发态不会启动后台自动检查');

  const pkgBeforeApi = apiCalls;
  const pkgBeforeDmg = dmgCalls;
  const uPkg = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir: join(dir, 'u-pkg'),
    downloadsDir: join(dir, 'dl-pkg'),
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
    initialDelayMs: 20,
    intervalMs: 60_000,
  });
  uPkg.start();
  await new Promise((r) => setTimeout(r, 150));
  uPkg.stop();
  assert.ok(apiCalls > pkgBeforeApi, '打包态按计划自动检查一次');
  assert.equal(dmgCalls, pkgBeforeDmg, '自动检查发现新版后绝不自动下载');
  assert.equal(uPkg.getState().status, 'available');

  // 5. openPath 首次失败保留 downloaded 状态并标记 open_failed，再次成功则清除错误
  let openShouldFail = true;
  const uOpen = updaterMod.createUpdater({
    currentVersion: '0.0.2',
    packaged: true,
    userDataDir: join(dir, 'u-open'),
    downloadsDir: join(dir, 'dl-open'),
    apiUrl: `${srv.baseUrl}/releases/latest`,
    arch: 'arm64',
    allowLocalhost: true,
    fetchImpl: async (input: string) => {
      if (input.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v0.0.8',
          html_url: `${srv.baseUrl}/releases/tag/v0.0.8`,
          assets: [{ name: 'Antevoro-0.0.8-arm64.dmg', browser_download_url: `${srv.baseUrl}/ok.dmg`, size: 4 }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(Buffer.from('DMG!'), { status: 200, headers: { 'content-length': '4' } });
    },
    openPath: async () => (openShouldFail ? 'Finder busy' : ''),
  });
  try {
    await uOpen.check({ manual: true });
    const d = await uOpen.download();
    assert.equal(d.status, 'downloaded');
    assert.equal(d.errorCode, 'open_failed');
    openShouldFail = false;
    const retryOpen = await uOpen.openInstaller();
    assert.equal(retryOpen.ok, true);
    assert.equal(uOpen.getState().errorCode, null);
  } finally {
    uOpen.stop();
  }
  } finally {
    await srv.close();
  }
});
