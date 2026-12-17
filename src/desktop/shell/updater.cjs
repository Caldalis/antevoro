// @ts-check
const { createHash } = require('node:crypto');
const { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');

// 应用更新器（B1）：只静默检查版本，用户同意后才流式下载 DMG、校验 SHA-256 并打开安装包。

const DEFAULT_API_URL = 'https://api.github.com/repos/Caldalis/antevoro/releases/latest';
const DEFAULT_RELEASES_PAGE = 'https://github.com/Caldalis/antevoro/releases';
const INITIAL_CHECK_DELAY_MS = 15_000;
const CHECK_INTERVAL_MS = 12 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const PROGRESS_THROTTLE_MS = 120;

/** @typedef {'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'verifying' | 'downloaded' | 'error'} UpdateStatus */
/** @typedef {'network' | 'rate_limited' | 'no_release' | 'no_asset' | 'invalid_url' | 'sha_fetch' | 'sha_mismatch' | 'download_incomplete' | 'open_failed' | 'unknown'} UpdateErrorCode */
/** @typedef {{ autoCheck: boolean, skippedVersion: string | null }} UpdatePrefs */
/**
 * @typedef {{
 *   version: string,
 *   tag: string,
 *   name: string,
 *   notes: string,
 *   publishedAt: string | null,
 *   releaseUrl: string,
 *   assetName: string,
 *   assetUrl: string,
 *   assetSize: number | null,
 *   sha256Url: string | null,
 * }} UpdateRelease
 */
/**
 * @typedef {{
 *   packaged: boolean,
 *   currentVersion: string,
 *   autoCheck: boolean,
 *   skippedVersion: string | null,
 *   dismissedVersion: string | null,
 *   status: UpdateStatus,
 *   checkedAt: string | null,
 *   release: UpdateRelease | null,
 *   downloadedBytes: number,
 *   totalBytes: number | null,
 *   installerPath: string | null,
 *   verified: boolean,
 *   errorCode: UpdateErrorCode | null,
 *   errorDetail: string | null,
 *   errorPhase: 'check' | 'download' | null,
 *   releasesPageUrl: string,
 *   bannerVisible: boolean,
 * }} UpdateState
 */

/** @param {unknown} raw */
function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const pre = m[4] ? m[4].split('.').filter(Boolean) : [];
  const normalized = pre.length ? `${major}.${minor}.${patch}-${pre.join('.')}` : `${major}.${minor}.${patch}`;
  return { major, minor, patch, pre, normalized };
}

/** @param {string} a @param {string} b @returns {number | null} */
function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return null;
  for (const k of /** @type {const} */ (['major', 'minor', 'patch'])) {
    if (va[k] !== vb[k]) return va[k] > vb[k] ? 1 : -1;
  }
  if (!va.pre.length && !vb.pre.length) return 0;
  if (!va.pre.length) return 1;
  if (!vb.pre.length) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    const pa = va.pre[i];
    const pb = vb.pre[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) return Number(pa) > Number(pb) ? 1 : -1;
    if (na !== nb) return na ? -1 : 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

/** @param {string} host */
function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || h.startsWith('::ffff:')) return true;
    const first = h.split(':')[0];
    return /^f[cd][0-9a-f]{2}$/.test(first) || /^fe[89ab][0-9a-f]$/.test(first);
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** @param {string} rawUrl @param {boolean} allowLocalhost */
function isSafeUrl(rawUrl, allowLocalhost = false) {
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) return false;
    if (allowLocalhost && (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
    if (u.protocol !== 'https:') return false;
    if (isPrivateHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/** @param {string} rawUrl @param {boolean} allowLocalhost */
function isAllowedReleaseUrl(rawUrl, allowLocalhost = false) {
  if (!isSafeUrl(rawUrl, allowLocalhost)) return false;
  const u = new URL(rawUrl);
  const h = u.hostname.toLowerCase();
  if (allowLocalhost && (h === '127.0.0.1' || h === 'localhost')) return true;
  return h === 'api.github.com' || h === 'github.com' || h.endsWith('.githubusercontent.com');
}

/** @param {string} raw @returns {string | null} */
function safeAssetFileName(raw) {
  if (typeof raw !== 'string') return null;
  const base = path.basename(raw.trim());
  if (!base || base !== raw.trim() || base.includes('..') || /[\\/\0]/.test(base)) return null;
  if (!/\.dmg$/i.test(base)) return null;
  return base;
}

/** @param {string} text @param {string} [fileName] @returns {string | null} */
function parseSha256(text, fileName) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  /** @type {string | null} */
  let fallback = null;
  for (const line of lines) {
    const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const target = m[2] ? path.basename(m[2].trim()) : '';
    if (fileName && target && target.toLowerCase() === fileName.toLowerCase()) return hash;
    if (!fallback && (!target || !fileName)) fallback = hash;
  }
  return fallback;
}

/** @param {unknown} raw @returns {UpdatePrefs} */
function cleanPrefs(raw) {
  const autoCheck = raw && typeof raw === 'object' && typeof (/** @type {any} */ (raw)).autoCheck === 'boolean'
    ? (/** @type {any} */ (raw)).autoCheck
    : true;
  const rawSkip = raw && typeof raw === 'object' ? (/** @type {any} */ (raw)).skippedVersion : null;
  const parsedSkip = parseVersion(rawSkip);
  return { autoCheck, skippedVersion: parsedSkip ? parsedSkip.normalized : null };
}

/**
 * 从 GitHub Release 响应里选出最适合当前架构的 DMG 资产和配套 sha256 资产。
 * @param {any} payload
 * @param {string} arch
 * @param {boolean} allowLocalhost
 * @returns {UpdateRelease | null}
 */
function parseGitHubRelease(payload, arch = process.arch, allowLocalhost = false) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.draft || payload.prerelease) return null;
  const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
  const parsed = parseVersion(tag);
  if (!parsed) return null;
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const dmgs = assets.filter((/** @type {any} */ a) =>
    a && typeof a.name === 'string' && safeAssetFileName(a.name) &&
    typeof a.browser_download_url === 'string' && isAllowedReleaseUrl(a.browser_download_url, allowLocalhost),
  );
  if (!dmgs.length) return null;

  const archPatterns = arch === 'x64' ? [/x64/i, /amd64/i, /x86_64/i] : [/arm64/i, /aarch64/i];
  const otherPatterns = arch === 'x64' ? [/arm64/i, /aarch64/i] : [/x64/i, /amd64/i, /x86_64/i];
  const dmg = dmgs.find((/** @type {any} */ a) => archPatterns.some((re) => re.test(a.name)))
    || dmgs.find((/** @type {any} */ a) => !otherPatterns.some((re) => re.test(a.name)))
    || null;
  if (!dmg) return null;

  const exactShaName = `${dmg.name}.sha256`.toLowerCase();
  const shaAsset = assets.find((/** @type {any} */ a) =>
    a && typeof a.name === 'string' && typeof a.browser_download_url === 'string' &&
    isAllowedReleaseUrl(a.browser_download_url, allowLocalhost) &&
    a.name.toLowerCase() === exactShaName,
  ) || assets.find((/** @type {any} */ a) =>
    a && typeof a.name === 'string' && typeof a.browser_download_url === 'string' &&
    isAllowedReleaseUrl(a.browser_download_url, allowLocalhost) &&
    /^(sha256sums(\.txt)?|checksums\.txt)$/i.test(a.name),
  ) || null;

  const releaseUrl = typeof payload.html_url === 'string' && isAllowedReleaseUrl(payload.html_url, allowLocalhost)
    ? payload.html_url
    : DEFAULT_RELEASES_PAGE;

  return {
    version: parsed.normalized,
    tag,
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : tag,
    notes: typeof payload.body === 'string' ? payload.body.trim() : '',
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
    releaseUrl,
    assetName: safeAssetFileName(dmg.name) || dmg.name,
    assetUrl: dmg.browser_download_url,
    assetSize: typeof dmg.size === 'number' && Number.isFinite(dmg.size) && dmg.size > 0 ? dmg.size : null,
    sha256Url: shaAsset ? shaAsset.browser_download_url : null,
  };
}

/** @param {string} filePath @param {AbortSignal} [signal] @returns {Promise<string>} */
function sha256File(filePath, signal) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    const onAbort = () => {
      stream.destroy();
      reject(new Error('Aborted'));
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => { cleanup(); reject(err); });
    stream.on('end', () => { cleanup(); resolve(hash.digest('hex')); });
  });
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} initialUrl
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal, allowLocalhost?: boolean, requireGitHubInitial?: boolean }} opts
 */
async function fetchSafe(fetchImpl, initialUrl, opts) {
  const allowLocalhost = !!opts.allowLocalhost;
  const checkInitial = opts.requireGitHubInitial ? isAllowedReleaseUrl : isSafeUrl;
  if (!checkInitial(initialUrl, allowLocalhost)) {
    const err = new Error('Blocked unsafe update URL');
    /** @type {any} */ (err).code = 'invalid_url';
    throw err;
  }
  let url = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(url, { headers: opts.headers, signal: opts.signal, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      await res.body?.cancel?.().catch(() => {});
      const next = new URL(loc, url).toString();
      if (!isSafeUrl(next, allowLocalhost)) {
        const err = new Error('Blocked unsafe redirect URL');
        /** @type {any} */ (err).code = 'invalid_url';
        throw err;
      }
      url = next;
      continue;
    }
    return res;
  }
  const err = new Error('Too many redirects');
  /** @type {any} */ (err).code = 'network';
  throw err;
}

/**
 * @param {{
 *   currentVersion: string,
 *   packaged: boolean,
 *   userDataDir: string,
 *   downloadsDir: string,
 *   apiUrl?: string,
 *   releasesPageUrl?: string,
 *   arch?: string,
 *   allowLocalhost?: boolean,
 *   initialDelayMs?: number,
 *   intervalMs?: number,
 *   requestTimeoutMs?: number,
 *   stallTimeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   openPath?: (p: string) => Promise<string>,
 *   revealPath?: (p: string) => void,
 *   openExternal?: (url: string) => Promise<void>,
 *   onChange?: (state: UpdateState) => void,
 * }} opts
 */
function createUpdater(opts) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const apiUrl = opts.apiUrl || DEFAULT_API_URL;
  const releasesPageUrl = opts.releasesPageUrl || DEFAULT_RELEASES_PAGE;
  const arch = opts.arch || process.arch;
  const allowLocalhost = !!opts.allowLocalhost;
  const initialDelayMs = opts.initialDelayMs ?? INITIAL_CHECK_DELAY_MS;
  const intervalMs = opts.intervalMs ?? CHECK_INTERVAL_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const stallTimeoutMs = opts.stallTimeoutMs ?? DOWNLOAD_STALL_TIMEOUT_MS;
  const prefsPath = path.join(opts.userDataDir, 'update.json');
  const userAgent = `Antevoro/${opts.currentVersion}`;

  /** @param {Omit<UpdateState, 'bannerVisible'>} s @returns {boolean} */
  function computeBannerVisible(s) {
    if (s.status === 'downloading' || s.status === 'verifying') return true;
    if (!s.release) return false;
    if (s.status === 'downloaded') return s.dismissedVersion !== s.release.version;
    if (s.status === 'error' && s.errorPhase === 'download') return s.dismissedVersion !== s.release.version;
    if (s.status === 'available') return s.skippedVersion !== s.release.version && s.dismissedVersion !== s.release.version;
    return false;
  }

  /** @returns {UpdatePrefs} */
  function loadPrefs() {
    try { return cleanPrefs(JSON.parse(readFileSync(prefsPath, 'utf8'))); } catch { return cleanPrefs(null); }
  }

  /** @param {UpdatePrefs} next */
  function savePrefs(next) {
    const clean = cleanPrefs(next);
    try {
      mkdirSync(path.dirname(prefsPath), { recursive: true });
      writeFileSync(`${prefsPath}.tmp`, `${JSON.stringify(clean, null, 2)}\n`);
      renameSync(`${prefsPath}.tmp`, prefsPath);
    } catch { /* ignore write failure */ }
    return clean;
  }

  const saved = loadPrefs();
  /** @type {UpdateState} */
  let state = {
    packaged: !!opts.packaged,
    currentVersion: opts.currentVersion,
    autoCheck: saved.autoCheck,
    skippedVersion: saved.skippedVersion,
    dismissedVersion: null,
    status: 'idle',
    checkedAt: null,
    release: null,
    downloadedBytes: 0,
    totalBytes: null,
    installerPath: null,
    verified: false,
    errorCode: null,
    errorDetail: null,
    errorPhase: null,
    releasesPageUrl,
    bannerVisible: false,
  };

  /** @type {Promise<UpdateState> | null} */
  let activeCheck = null;
  let activeCheckManual = false;
  /** @type {AbortController | null} */
  let checkAbort = null;
  let checkSeq = 0;
  /** @type {Promise<UpdateState> | null} */
  let activeDownload = null;
  /** @type {AbortController | null} */
  let downloadAbort = null;
  /** @type {NodeJS.Timeout | null} */
  let initialTimer = null;
  /** @type {NodeJS.Timeout | null} */
  let intervalTimer = null;

  function cancelCheck() {
    checkSeq++;
    if (checkAbort) { checkAbort.abort(); checkAbort = null; }
    activeCheck = null;
    activeCheckManual = false;
  }

  /** @returns {UpdateState} */
  const snapshot = () => ({ ...state, release: state.release ? { ...state.release } : null, bannerVisible: computeBannerVisible(state) });

  /** @param {Partial<UpdateState>} patch */
  function update(patch) {
    state = { ...state, ...patch };
    state.bannerVisible = computeBannerVisible(state);
    opts.onChange?.(snapshot());
  }

  function clearTimers() {
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  }

  function schedule() {
    clearTimers();
    if (!state.packaged || !state.autoCheck) return;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      void check({ manual: false });
    }, initialDelayMs);
    initialTimer.unref?.();
    intervalTimer = setInterval(() => { void check({ manual: false }); }, intervalMs);
    intervalTimer.unref?.();
  }

  /** @param {{ manual?: boolean }} [params] @returns {Promise<UpdateState>} */
  async function check(params = {}) {
    const manual = !!params.manual;
    if (activeDownload || state.status === 'downloading' || state.status === 'verifying') return snapshot();
    if (activeCheck) {
      if (manual && !activeCheckManual) {
        activeCheckManual = true;
        if (state.status !== 'checking') update({ status: 'checking', errorCode: null, errorDetail: null, errorPhase: null });
      }
      return activeCheck;
    }

    const prevStatus = state.status;
    const prevRelease = state.release;
    const seq = ++checkSeq;
    const isStale = () => seq !== checkSeq || !!activeDownload || state.status === 'downloading' || state.status === 'verifying';
    activeCheckManual = manual;
    if (manual || state.status === 'idle') {
      update({ status: 'checking', errorCode: null, errorDetail: null, errorPhase: null });
    }

    const job = (async () => {
      const controller = new AbortController();
      checkAbort = controller;
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, requestTimeoutMs);
      timeout.unref?.();
      try {
        const res = await fetchSafe(fetchImpl, apiUrl, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent },
          signal: controller.signal,
          allowLocalhost,
          requireGitHubInitial: true,
        });
        if (isStale()) return snapshot();
        if (res.status === 404) {
          if (activeCheckManual) update({ status: 'up-to-date', checkedAt: new Date().toISOString(), release: null, errorCode: null, errorDetail: null, errorPhase: null });
          else update({ status: prevStatus === 'checking' ? 'idle' : prevStatus });
          return snapshot();
        }
        if (res.status === 403 || res.status === 429) {
          if (activeCheckManual) update({ status: 'error', checkedAt: new Date().toISOString(), errorCode: 'rate_limited', errorDetail: `HTTP ${res.status}`, errorPhase: 'check' });
          else update({ status: prevStatus === 'checking' ? 'idle' : prevStatus });
          return snapshot();
        }
        if (!res.ok) {
          if (activeCheckManual) update({ status: 'error', checkedAt: new Date().toISOString(), errorCode: 'network', errorDetail: `HTTP ${res.status}`, errorPhase: 'check' });
          else update({ status: prevStatus === 'checking' ? 'idle' : prevStatus });
          return snapshot();
        }

        const payload = await res.json();
        if (isStale()) return snapshot();
        const checkedAt = new Date().toISOString();
        const tag = typeof payload?.tag_name === 'string' ? payload.tag_name : '';
        const cmp = compareVersions(tag, state.currentVersion);
        if (cmp === null) {
          if (activeCheckManual) update({ status: 'error', checkedAt, errorCode: 'no_release', errorDetail: tag || null, errorPhase: 'check' });
          else update({ status: prevStatus === 'checking' ? 'idle' : prevStatus });
          return snapshot();
        }
        if (cmp <= 0) {
          update({ status: 'up-to-date', checkedAt, release: null, installerPath: null, verified: false, errorCode: null, errorDetail: null, errorPhase: null });
          return snapshot();
        }

        const release = parseGitHubRelease(payload, arch, allowLocalhost);
        if (!release) {
          if (activeCheckManual) update({ status: 'error', checkedAt, errorCode: 'no_asset', errorDetail: tag, errorPhase: 'check' });
          else update({ status: prevStatus === 'checking' ? 'idle' : prevStatus });
          return snapshot();
        }

        const sameDownloaded = prevRelease && prevRelease.version === release.version && state.installerPath && existsSync(state.installerPath);
        update({
          status: sameDownloaded ? 'downloaded' : 'available',
          checkedAt,
          release,
          dismissedVersion: activeCheckManual && state.dismissedVersion === release.version ? null : state.dismissedVersion,
          downloadedBytes: sameDownloaded ? state.downloadedBytes : 0,
          totalBytes: sameDownloaded ? state.totalBytes : release.assetSize,
          installerPath: sameDownloaded ? state.installerPath : null,
          verified: sameDownloaded ? state.verified : false,
          errorCode: null,
          errorDetail: null,
          errorPhase: null,
        });
        return snapshot();
      } catch (e) {
        if (isStale() || (!timedOut && controller.signal.aborted)) return snapshot();
        const code = /** @type {any} */ (e)?.code === 'invalid_url' ? 'invalid_url' : 'network';
        const detail = e instanceof Error ? e.message : String(e);
        if (activeCheckManual) {
          update({ status: 'error', checkedAt: new Date().toISOString(), errorCode: code, errorDetail: detail, errorPhase: 'check' });
        } else {
          update({ status: prevStatus === 'checking' ? 'idle' : prevStatus });
        }
        return snapshot();
      } finally {
        clearTimeout(timeout);
        if (checkAbort === controller) checkAbort = null;
        if (activeCheck === job) {
          activeCheck = null;
          activeCheckManual = false;
        }
      }
    })();

    activeCheck = job;
    return job;
  }

  /** @param {UpdateRelease} release @param {AbortSignal} signal @returns {Promise<string | null>} */
  async function fetchExpectedSha256(release, signal) {
    if (!release.sha256Url) return null;
    const shaController = new AbortController();
    const onAbort = () => shaController.abort();
    if (signal.aborted) shaController.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => shaController.abort(), requestTimeoutMs);
    timeout.unref?.();
    try {
      const res = await fetchSafe(fetchImpl, release.sha256Url, {
        headers: { 'User-Agent': userAgent },
        signal: shaController.signal,
        allowLocalhost,
        requireGitHubInitial: true,
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        /** @type {any} */ (err).code = 'sha_fetch';
        throw err;
      }
      const hash = parseSha256(await res.text(), release.assetName);
      if (!hash) {
        const err = new Error('Invalid SHA-256 checksum file');
        /** @type {any} */ (err).code = 'sha_fetch';
        throw err;
      }
      return hash;
    } catch (e) {
      if (!signal.aborted && shaController.signal.aborted) {
        const err = new Error('Timed out fetching SHA-256 checksum');
        /** @type {any} */ (err).code = 'sha_fetch';
        throw err;
      }
      throw e;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** @returns {Promise<UpdateState>} */
  async function download() {
    if (activeDownload) return activeDownload;
    const release = state.release;
    if (!release) return snapshot();

    const fileName = safeAssetFileName(release.assetName);
    if (!fileName) {
      update({ status: 'error', errorCode: 'no_asset', errorDetail: release.assetName, errorPhase: 'download' });
      return snapshot();
    }

    cancelCheck();
    const controller = new AbortController();
    downloadAbort = controller;

    const job = (async () => {
      const finalPath = path.join(opts.downloadsDir, fileName);
      const partPath = `${finalPath}.${process.pid}.${Date.now()}.part`;
      /** @type {import('node:fs').WriteStream | null} */
      let out = null;
      /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
      let reader = null;
      /** @type {Error | null} */
      let writeError = null;
      /** @type {NodeJS.Timeout | null} */
      let stallTimer = null;
      let stalled = false;
      let expectedContentLength = 0;
      let receivedBytes = 0;

      const clearStall = () => {
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      };
      const bumpStall = () => {
        clearStall();
        stallTimer = setTimeout(() => {
          stalled = true;
          controller.abort();
        }, stallTimeoutMs);
        stallTimer.unref?.();
      };

      try {
        mkdirSync(opts.downloadsDir, { recursive: true });
        update({
          status: 'downloading',
          downloadedBytes: 0,
          totalBytes: release.assetSize,
          installerPath: null,
          verified: false,
          errorCode: null,
          errorDetail: null,
          errorPhase: null,
        });

        const expectedSha = await fetchExpectedSha256(release, controller.signal);

        // 若目标目录已有同名安装包且 SHA-256 吻合，直接复用，不重复下载
        if (expectedSha && existsSync(finalPath)) {
          update({ status: 'verifying' });
          const existingSha = await sha256File(finalPath, controller.signal);
          if (existingSha === expectedSha) {
            const existingSize = statSync(finalPath).size;
            update({ status: 'downloaded', downloadedBytes: existingSize, totalBytes: existingSize, installerPath: finalPath, verified: true });
            await openInstaller();
            return snapshot();
          }
          update({ status: 'downloading' });
        }

        bumpStall();
        const res = await fetchSafe(fetchImpl, release.assetUrl, {
          headers: { 'User-Agent': userAgent },
          signal: controller.signal,
          allowLocalhost,
          requireGitHubInitial: true,
        });
        if (!res.ok || !res.body) {
          const err = new Error(`HTTP ${res.status}`);
          /** @type {any} */ (err).code = 'network';
          throw err;
        }

        const headerLen = Number(res.headers.get('content-length') || '');
        expectedContentLength = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0;
        const totalBytes = expectedContentLength > 0 ? expectedContentLength : release.assetSize;
        if (totalBytes && totalBytes > MAX_DOWNLOAD_BYTES) {
          const err = new Error('Download exceeds size limit');
          /** @type {any} */ (err).code = 'download_incomplete';
          throw err;
        }
        update({ totalBytes });

        out = createWriteStream(partPath, { mode: 0o644 });
        out.on('error', (err) => { writeError = err; });
        const hash = createHash('sha256');
        reader = res.body.getReader();
        let received = 0;
        let lastEmit = 0;

        while (true) {
          bumpStall();
          const { done, value } = await reader.read();
          if (writeError) throw writeError;
          if (done) break;
          if (!value || !value.byteLength) continue;
          received += value.byteLength;
          receivedBytes = received;
          if (received > MAX_DOWNLOAD_BYTES) {
            const err = new Error('Download exceeds size limit');
            /** @type {any} */ (err).code = 'download_incomplete';
            throw err;
          }
          hash.update(value);
          if (!out.write(value)) {
            await new Promise((resolve, reject) => {
              if (writeError) { reject(writeError); return; }
              const stream = out;
              if (!stream) { resolve(undefined); return; }
              const onDrain = () => { stream.off('error', onErr); resolve(undefined); };
              const onErr = (/** @type {Error} */ err) => { stream.off('drain', onDrain); reject(err); };
              stream.once('drain', onDrain);
              stream.once('error', onErr);
            });
          }
          const now = Date.now();
          if (now - lastEmit >= PROGRESS_THROTTLE_MS) {
            lastEmit = now;
            update({ downloadedBytes: received, totalBytes });
          }
        }
        clearStall();
        reader = null;

        await new Promise((resolve, reject) => {
          if (writeError) { reject(writeError); return; }
          const stream = out;
          if (!stream) { resolve(undefined); return; }
          const onErr = (/** @type {Error} */ err) => { stream.off('finish', onFinish); reject(err); };
          const onFinish = () => { stream.off('error', onErr); resolve(undefined); };
          stream.once('error', onErr);
          stream.once('finish', onFinish);
          stream.end();
        });
        out = null;

        if (Number.isFinite(headerLen) && headerLen > 0 && received !== headerLen) {
          const err = new Error(`Expected ${headerLen} bytes, got ${received}`);
          /** @type {any} */ (err).code = 'download_incomplete';
          throw err;
        }

        update({ status: 'verifying', downloadedBytes: received, totalBytes: totalBytes ?? received });

        const actualSha = hash.digest('hex');
        if (expectedSha && actualSha !== expectedSha) {
          const err = new Error('SHA-256 digest mismatch');
          /** @type {any} */ (err).code = 'sha_mismatch';
          throw err;
        }

        renameSync(partPath, finalPath);
        update({
          status: 'downloaded',
          downloadedBytes: received,
          totalBytes: totalBytes ?? received,
          installerPath: finalPath,
          verified: !!expectedSha,
          errorCode: null,
          errorDetail: null,
          errorPhase: null,
        });
        await openInstaller();
        return snapshot();
      } catch (e) {
        clearStall();
        if (reader) { try { await reader.cancel(); } catch { /* ignore */ } reader = null; }
        if (out) { try { out.destroy(); } catch { /* ignore */ } out = null; }
        try { rmSync(partPath, { force: true }); } catch { /* ignore */ }
        if (controller.signal.aborted && !stalled) {
          update({ status: 'available', downloadedBytes: 0, installerPath: null, verified: false, errorCode: null, errorDetail: null, errorPhase: null });
          return snapshot();
        }
        const rawCode = /** @type {any} */ (e)?.code;
        const causeCode = /** @type {any} */ (e)?.cause?.code;
        const truncated = causeCode === 'UND_ERR_CONTENT_LENGTH_MISMATCH' || (expectedContentLength > 0 && receivedBytes > 0 && receivedBytes < expectedContentLength);
        /** @type {UpdateErrorCode} */
        const errorCode = ['invalid_url', 'sha_fetch', 'sha_mismatch', 'download_incomplete', 'network'].includes(rawCode)
          ? rawCode
          : stalled ? 'network' : truncated ? 'download_incomplete' : 'network';
        const errorDetail = stalled ? 'Download timed out' : (e instanceof Error ? e.message : String(e));
        update({
          status: 'error',
          downloadedBytes: 0,
          installerPath: null,
          verified: false,
          errorCode,
          errorDetail,
          errorPhase: 'download',
        });
        return snapshot();
      } finally {
        clearStall();
        if (downloadAbort === controller) downloadAbort = null;
        activeDownload = null;
      }
    })();

    activeDownload = job;
    return job;
  }

  function cancelDownload() {
    if (downloadAbort) downloadAbort.abort();
    return snapshot();
  }

  async function openInstaller() {
    if (!state.installerPath || !existsSync(state.installerPath)) {
      update({ status: state.release ? 'available' : 'idle', installerPath: null, verified: false, errorCode: null, errorDetail: null, errorPhase: null });
      return { ok: false, error: 'Installer file not found' };
    }
    if (!opts.openPath) return { ok: true, error: '' };
    const err = await opts.openPath(state.installerPath);
    if (err) {
      update({ errorCode: 'open_failed', errorDetail: err, errorPhase: 'download' });
      return { ok: false, error: err };
    }
    if (state.errorCode === 'open_failed') update({ errorCode: null, errorDetail: null, errorPhase: null });
    return { ok: true, error: '' };
  }

  function revealInstaller() {
    if (!state.installerPath || !existsSync(state.installerPath)) return false;
    opts.revealPath?.(state.installerPath);
    return true;
  }

  async function openReleasePage() {
    const url = state.release?.releaseUrl || releasesPageUrl;
    if (!isAllowedReleaseUrl(url, allowLocalhost)) return false;
    if (opts.openExternal) await opts.openExternal(url);
    return true;
  }

  /** @param {boolean} enabled */
  function setAutoCheck(enabled) {
    const savedNext = savePrefs({ autoCheck: !!enabled, skippedVersion: state.skippedVersion });
    update({ autoCheck: savedNext.autoCheck });
    schedule();
    return snapshot();
  }

  /** @param {string | null} [version] */
  function skipVersion(version) {
    const target = version === undefined ? (state.release?.version ?? null) : version;
    const savedNext = savePrefs({ autoCheck: state.autoCheck, skippedVersion: target });
    update({ skippedVersion: savedNext.skippedVersion });
    return snapshot();
  }

  function dismiss() {
    if (state.release) update({ dismissedVersion: state.release.version });
    return snapshot();
  }

  function start() { schedule(); }

  function stop() {
    clearTimers();
    cancelCheck();
    if (downloadAbort) downloadAbort.abort();
  }

  return {
    getState: snapshot,
    start,
    stop,
    check,
    download,
    cancelDownload,
    openInstaller,
    revealInstaller,
    openReleasePage,
    setAutoCheck,
    skipVersion,
    dismiss,
  };
}

module.exports = {
  DEFAULT_API_URL,
  DEFAULT_RELEASES_PAGE,
  parseVersion,
  compareVersions,
  isSafeUrl,
  isAllowedReleaseUrl,
  safeAssetFileName,
  parseSha256,
  cleanPrefs,
  parseGitHubRelease,
  createUpdater,
};
