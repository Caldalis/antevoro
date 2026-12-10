import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';

export const DEFAULT_CERT_CN = 'Antevoro Local Signing';
export const HELPER_IDENTIFIER = 'co.antevoro.perception';

const MACHO_MAGICS = new Set([0xcffaedfe, 0xfeedfacf, 0xcefaedfe, 0xfeedface, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

const exec = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });

export function defaultSigningDir(env = process.env) {
  if (env.ANTEVORO_SIGN_DIR?.trim()) return env.ANTEVORO_SIGN_DIR.trim();
  const home = env.ANTEVORO_HOME?.trim() || join(homedir(), '.antevoro');
  return join(home, 'signing');
}

export function isMachOFile(filePath) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size < 4) return false;
    const fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    try {
      if (readSync(fd, buf, 0, 4, 0) < 4) return false;
    } finally {
      closeSync(fd);
    }
    return MACHO_MAGICS.has(buf.readUInt32BE(0));
  } catch {
    return false;
  }
}

export function buildDesignatedRequirement(identifier, certSha1) {
  const id = String(identifier ?? '').trim();
  const sha1 = String(certSha1 ?? '').trim().toLowerCase();
  if (!id || /["\r\n]/.test(id)) throw new Error(`Invalid bundle identifier for DR: ${id}`);
  if (!/^[0-9a-f]{40}$/.test(sha1)) throw new Error(`Invalid SHA-1 certificate fingerprint: ${certSha1}`);
  return `=designated => identifier "${id}" and certificate root = H"${sha1}"`;
}

export function isAdHocRequirement(dr) {
  return !dr || /\bcdhash\b/i.test(dr);
}

export function certSha1FromPem(certPath) {
  const out = exec('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha1']);
  const m = /=\s*([0-9A-Fa-f:]+)/.exec(out);
  if (!m) throw new Error(`Could not read SHA-1 fingerprint from ${certPath}`);
  return m[1].replace(/:/g, '').toLowerCase();
}

function exportPkcs12(keyPath, certPath, p12Path, password) {
  const base = ['pkcs12', '-export', '-inkey', keyPath, '-in', certPath, '-out', p12Path, '-passout', `pass:${password}`];
  try {
    // OpenSSL 3 defaults to ciphers that older macOS Security.framework rejects without -legacy
    exec('openssl', [base[0], base[1], '-legacy', ...base.slice(2)]);
  } catch {
    // macOS system LibreSSL does not support -legacy and already writes compatible PKCS#12
    exec('openssl', base);
  }
}

export function ensureLocalSigningIdentity(signDir = defaultSigningDir(), cn = DEFAULT_CERT_CN) {
  mkdirSync(signDir, { recursive: true, mode: 0o700 });
  chmodSync(signDir, 0o700);
  const p12Path = join(signDir, 'cert.p12');
  const certPath = join(signDir, 'cert.pem');
  const passPath = join(signDir, 'cert.pass');
  if (existsSync(p12Path) && existsSync(certPath) && existsSync(passPath)) {
    const password = readFileSync(passPath, 'utf8').trim();
    const sha1 = certSha1FromPem(certPath);
    return { p12Path, certPath, passPath, password, sha1, signDir, created: false };
  }

  const work = mkdtempSync(join(signDir, '.gen-'));
  try {
    const password = randomBytes(24).toString('hex');
    const cnfPath = join(work, 'openssl.cnf');
    const keyPath = join(work, 'key.pem');
    const tmpCert = join(work, 'cert.pem');
    const tmpP12 = join(work, 'cert.p12');
    const tmpPass = join(work, 'cert.pass');
    writeFileSync(cnfPath, [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = codesign_ext',
      'prompt = no',
      '',
      '[dn]',
      `CN = ${cn}`,
      'O = Antevoro',
      '',
      '[codesign_ext]',
      'basicConstraints = critical, CA:FALSE',
      'keyUsage = critical, digitalSignature',
      'extendedKeyUsage = critical, codeSigning',
      'subjectKeyIdentifier = hash',
      '',
    ].join('\n'));
    exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', tmpCert, '-days', '3650', '-config', cnfPath]);
    exportPkcs12(keyPath, tmpCert, tmpP12, password);
    writeFileSync(tmpPass, `${password}\n`, { mode: 0o600 });
    chmodSync(tmpP12, 0o600);
    chmodSync(tmpCert, 0o644);
    chmodSync(tmpPass, 0o600);
    renameSync(tmpP12, p12Path);
    renameSync(tmpCert, certPath);
    renameSync(tmpPass, passPath);
    const sha1 = certSha1FromPem(certPath);
    return { p12Path, certPath, passPath, password, sha1, signDir, created: true };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function resolveSigningConfig({ env = process.env, adHoc = false, signDir } = {}) {
  const explicit = env.ANTEVORO_SIGN_IDENTITY?.trim() || '';
  if (adHoc || explicit === '-') {
    return { mode: 'ad-hoc', identity: '-', label: 'ad-hoc' };
  }
  if (explicit) {
    return {
      mode: 'identity',
      identity: explicit,
      keychain: env.ANTEVORO_SIGN_KEYCHAIN?.trim() || null,
      entitlements: env.ANTEVORO_SIGN_ENTITLEMENTS?.trim() || null,
      hardened: env.ANTEVORO_SIGN_HARDENED === '1',
      label: explicit,
    };
  }
  const p12Spec = env.ANTEVORO_SIGN_P12?.trim() || '';
  if (p12Spec) {
    return {
      mode: 'p12',
      p12Spec,
      password: env.ANTEVORO_SIGN_P12_PASSWORD ?? '',
      entitlements: env.ANTEVORO_SIGN_ENTITLEMENTS?.trim() || null,
      hardened: env.ANTEVORO_SIGN_HARDENED === '1',
      label: p12Spec.startsWith('base64:') ? 'env:ANTEVORO_SIGN_P12(base64)' : p12Spec,
    };
  }
  const local = ensureLocalSigningIdentity(signDir || defaultSigningDir(env));
  return {
    mode: 'local-cert',
    ...local,
    label: `${DEFAULT_CERT_CN} (${local.sha1.slice(0, 12)})`,
  };
}

function withTempKeychain({ p12Path, p12Base64, password, expectedSha1 }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'antevoro-sign-'));
  chmodSync(dir, 0o700);
  const kc = join(dir, 'sign.keychain-db');
  const kcPass = randomBytes(18).toString('hex');
  try {
    let sourceP12 = p12Path;
    if (!sourceP12 && p12Base64) {
      sourceP12 = join(dir, 'import.p12');
      writeFileSync(sourceP12, Buffer.from(p12Base64, 'base64'), { mode: 0o600 });
    }
    exec('security', ['create-keychain', '-p', kcPass, kc]);
    exec('security', ['set-keychain-settings', kc]);
    exec('security', ['unlock-keychain', '-p', kcPass, kc]);
    exec('security', ['import', sourceP12, '-k', kc, '-P', password, '-T', '/usr/bin/codesign', '-T', '/usr/bin/security']);
    exec('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', kcPass, kc]);
    let sha1 = expectedSha1?.toLowerCase() || '';
    if (!sha1) {
      const ids = exec('security', ['find-identity', '-p', 'codesigning', kc]);
      const m = /\b([0-9A-Fa-f]{40})\b/.exec(ids);
      if (!m) throw new Error('No code signing identity found in imported PKCS#12 archive');
      sha1 = m[1].toLowerCase();
    }
    return fn({ keychain: kc, identity: sha1, sha1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function collectNestedBundles(frameworksDir) {
  const frameworks = [];
  const helpers = [];
  if (!existsSync(frameworksDir)) return { frameworks, helpers };
  for (const entry of readdirSync(frameworksDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const full = join(frameworksDir, entry.name);
    if (entry.name.endsWith('.framework')) frameworks.push(full);
    else if (entry.name.endsWith('.app')) helpers.push(full);
  }
  frameworks.sort();
  helpers.sort();
  return { frameworks, helpers };
}

function collectInnerFrameworkBinaries(frameworksDir) {
  return walkFiles(frameworksDir)
    .filter((fp) => {
      if (!isMachOFile(fp)) return false;
      const parts = relative(frameworksDir, fp).split(sep);
      return fp.endsWith('.dylib') || parts.includes('Helpers') || parts.includes('Resources');
    })
    .sort();
}

function collectNativeAddons(nodeModulesDir) {
  return walkFiles(nodeModulesDir)
    .filter((fp) => (fp.endsWith('.node') || fp.endsWith('.dylib')) && isMachOFile(fp))
    .sort();
}

export function inspectSignature(targetPath) {
  let dr = '';
  try {
    dr = exec('codesign', ['-d', '-r', '-', targetPath]).trim();
  } catch {
    dr = '';
  }
  const drLine = dr.split('\n').map((l) => l.trim()).find((l) => l.includes('designated =>')) || dr;
  const adhoc = isAdHocRequirement(drLine);
  return { dr: drLine, adhoc };
}

export function signAppBundle(appPath, { bundleId = 'co.antevoro.app', adHoc = false, env = process.env, signDir } = {}) {
  const cfg = resolveSigningConfig({ env, adHoc, signDir });
  const contents = join(appPath, 'Contents');
  const frameworksDir = join(contents, 'Frameworks');
  const appDir = join(contents, 'Resources', 'app');
  const helperBin = join(appDir, 'bin', 'antevoro-perception');
  const nativeAddons = collectNativeAddons(join(appDir, 'node_modules'));
  const innerFrameworkBins = collectInnerFrameworkBinaries(frameworksDir);
  const { frameworks, helpers } = collectNestedBundles(frameworksDir);

  const runSign = ({ identity, keychain, sha1, pinLocalDr, hardened, entitlements }) => {
    const signOne = (target, extra = []) => {
      const args = ['--force'];
      if (keychain) args.push('--keychain', keychain);
      if (hardened) args.push('--options', 'runtime', '--timestamp');
      else if (identity !== '-') args.push('--timestamp=none');
      if (entitlements) args.push('--entitlements', entitlements);
      args.push('--sign', identity, ...extra, target);
      exec('codesign', args);
    };

    // 1. Prebuilt perception helper & native Node addons (leave OpenAI-signed codex intact)
    if (isMachOFile(helperBin)) {
      const helperExtra = ['--identifier', HELPER_IDENTIFIER];
      if (pinLocalDr && sha1) helperExtra.push('-r', buildDesignatedRequirement(HELPER_IDENTIFIER, sha1));
      signOne(helperBin, helperExtra);
    }
    for (const addon of nativeAddons) signOne(addon);

    // 2. Inside-out: nested executables/dylibs -> frameworks -> helper apps -> main app
    for (const bin of innerFrameworkBins) signOne(bin);
    for (const fw of frameworks) signOne(fw);
    for (const h of helpers) signOne(h);

    const mainExtra = pinLocalDr && sha1 ? ['-r', buildDesignatedRequirement(bundleId, sha1)] : [];
    signOne(appPath, mainExtra);
  };

  let certSha1 = null;
  if (cfg.mode === 'ad-hoc') {
    runSign({ identity: '-', keychain: null, sha1: null, pinLocalDr: false, hardened: false, entitlements: null });
  } else if (cfg.mode === 'identity') {
    runSign({ identity: cfg.identity, keychain: cfg.keychain, sha1: null, pinLocalDr: false, hardened: cfg.hardened, entitlements: cfg.entitlements });
  } else if (cfg.mode === 'p12') {
    const p12Base64 = cfg.p12Spec.startsWith('base64:') ? cfg.p12Spec.slice('base64:'.length) : null;
    const p12Path = p12Base64 ? null : cfg.p12Spec;
    withTempKeychain({ p12Path, p12Base64, password: cfg.password }, ({ keychain, identity, sha1 }) => {
      certSha1 = sha1;
      runSign({ identity, keychain, sha1, pinLocalDr: false, hardened: cfg.hardened, entitlements: cfg.entitlements });
    });
  } else {
    withTempKeychain({ p12Path: cfg.p12Path, password: cfg.password, expectedSha1: cfg.sha1 }, ({ keychain, identity, sha1 }) => {
      certSha1 = sha1;
      runSign({ identity, keychain, sha1, pinLocalDr: true, hardened: false, entitlements: null });
    });
  }

  // Strict deep verification (after temp keychain is already removed)
  exec('codesign', ['--verify', '--deep', '--strict', appPath]);
  const info = inspectSignature(appPath);
  if (cfg.mode !== 'ad-hoc' && info.adhoc) {
    throw new Error(`Expected stable Designated Requirement without cdhash, got: ${info.dr || '(empty)'}`);
  }

  return {
    mode: cfg.mode,
    label: cfg.label,
    dr: info.dr,
    adhoc: info.adhoc,
    certSha1,
    signDir: cfg.signDir ?? null,
    created: !!cfg.created,
    appName: basename(appPath),
  };
}
