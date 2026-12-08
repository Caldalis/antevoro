import { Badge, Button, Notice, Row, Section, Toggle } from './components.tsx';
import { Markdown } from './Markdown.tsx';
import { ago } from './format.ts';
import { useLang, useT } from './i18n/index.ts';
import type { CoreMessages } from './i18n/types.ts';
import { useToast } from './overlays.tsx';
import {
  cancelUpdateDownload,
  checkForUpdates,
  dismissUpdateBanner,
  downloadUpdate,
  formatBytes,
  openUpdateInstaller,
  openUpdateRelease,
  revealUpdateInstaller,
  setAutoCheckUpdates,
  skipUpdateVersion,
  useUpdate,
  type UpdateState,
} from './update.ts';

function errorMessage(u: UpdateState, tu: CoreMessages['update']): string {
  switch (u.errorCode) {
    case 'network': return tu.errors.network(u.errorDetail);
    case 'rate_limited': return tu.errors.rate_limited;
    case 'no_release': return tu.errors.no_release;
    case 'no_asset': return tu.errors.no_asset;
    case 'invalid_url': return tu.errors.invalid_url;
    case 'sha_fetch': return tu.errors.sha_fetch;
    case 'sha_mismatch': return tu.errors.sha_mismatch;
    case 'download_incomplete': return tu.errors.download_incomplete;
    case 'open_failed': return tu.errors.open_failed(u.errorDetail);
    default: return tu.errors.unknown(u.errorDetail);
  }
}

function ProgressBar({ downloaded, total, indeterminate }: { downloaded: number; total: number | null; indeterminate?: boolean }) {
  const pct = total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
  return (
    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-paper/70">
      <div
        className="h-full rounded-full bg-accent transition-[width] duration-150"
        style={{ width: indeterminate ? '100%' : pct !== null ? `${Math.max(pct, downloaded > 0 ? 3 : 0)}%` : '35%' }}
      />
    </div>
  );
}

export function UpdateBanner({ go }: { go: (to: string) => void }) {
  const u = useUpdate();
  const t = useT();
  const tu = t.update;
  const toast = useToast();

  if (!u || !u.bannerVisible) return null;
  const rel = u.release;

  const openDmg = async () => {
    const r = await openUpdateInstaller();
    if (!r.ok) toast({ tone: 'bad', title: tu.bannerErrorTitle, detail: tu.errors.open_failed(r.error) });
  };

  if (u.status === 'downloading' && rel) {
    const pct = u.totalBytes && u.totalBytes > 0 ? Math.min(100, Math.round((u.downloadedBytes / u.totalBytes) * 100)) : null;
    return (
      <Notice
        tone="info"
        title={tu.bannerDownloadingTitle(rel.version)}
        action={<Button small onClick={() => void cancelUpdateDownload()}>{t.common.cancel}</Button>}
      >
        <div>{tu.bannerDownloadingBody(formatBytes(u.downloadedBytes), u.totalBytes ? formatBytes(u.totalBytes) : null, pct)}</div>
        <ProgressBar downloaded={u.downloadedBytes} total={u.totalBytes} />
      </Notice>
    );
  }

  if (u.status === 'verifying' && rel) {
    return (
      <Notice
        tone="info"
        title={tu.bannerVerifyingTitle(rel.version)}
        action={<Button small onClick={() => void cancelUpdateDownload()}>{t.common.cancel}</Button>}
      >
        <div>{tu.bannerVerifyingBody}</div>
        <ProgressBar downloaded={1} total={1} indeterminate />
      </Notice>
    );
  }

  if (u.status === 'downloaded' && rel) {
    return (
      <Notice
        tone="ok"
        title={tu.bannerReadyTitle(rel.version)}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button small variant="primary" onClick={() => void openDmg()}>{tu.openInstallerBtn}</Button>
            <Button small onClick={() => void revealUpdateInstaller()}>{tu.revealInstallerBtn}</Button>
            <Button small variant="ghost" onClick={() => void dismissUpdateBanner()}>{t.common.close}</Button>
          </div>
        }
      >
        <div>{tu.bannerReadyBody(u.verified)}</div>
        {u.errorCode === 'open_failed' && <div className="mt-1 text-xs text-bad">{errorMessage(u, tu)}</div>}
      </Notice>
    );
  }

  if (u.status === 'error' && u.errorPhase === 'download' && rel) {
    return (
      <Notice
        tone="bad"
        title={tu.bannerErrorTitle}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button small variant="primary" onClick={() => void downloadUpdate()}>{t.common.retry}</Button>
            <Button small onClick={() => void openUpdateRelease()}>{tu.viewReleaseBtn}</Button>
            <Button small variant="ghost" onClick={() => void dismissUpdateBanner()}>{t.common.close}</Button>
          </div>
        }
      >
        {errorMessage(u, tu)}
      </Notice>
    );
  }

  if (u.status === 'available' && rel) {
    const dlLabel = rel.assetSize ? tu.downloadWithSize(formatBytes(rel.assetSize)) : tu.downloadBtn;
    return (
      <Notice
        tone="info"
        title={tu.bannerAvailableTitle(rel.version)}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button small variant="primary" onClick={() => void downloadUpdate()}>{dlLabel}</Button>
            <Button small onClick={() => go('settings/service')}>{tu.detailsBtn}</Button>
            <Button small variant="ghost" onClick={() => void dismissUpdateBanner()}>{tu.laterBtn}</Button>
            <Button small variant="ghost" onClick={() => void skipUpdateVersion(rel.version)}>{tu.skipBtn}</Button>
          </div>
        }
      >
        {tu.bannerAvailableBody(u.currentVersion, rel.version)}
      </Notice>
    );
  }

  return null;
}

export function UpdateSection() {
  const u = useUpdate();
  const lang = useLang();
  const t = useT();
  const tu = t.update;
  const toast = useToast();

  if (!u) return null;
  const rel = u.release;
  const busyCheck = u.status === 'checking';
  const downloading = u.status === 'downloading' || u.status === 'verifying';
  const pct = u.totalBytes && u.totalBytes > 0 ? Math.min(100, Math.round((u.downloadedBytes / u.totalBytes) * 100)) : null;

  const openDmg = async () => {
    const r = await openUpdateInstaller();
    if (!r.ok) toast({ tone: 'bad', title: tu.bannerErrorTitle, detail: tu.errors.open_failed(r.error) });
  };

  return (
    <Section title={tu.sectionTitle} hint={tu.sectionHint}>
      <div className="flex flex-wrap items-center gap-3 border-b border-line pb-3.5 pt-0.5">
        <div className="min-w-44 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-medium text-ink">{tu.currentVersion(u.currentVersion)}</span>
            {!u.packaged && <Badge tone="neutral">{tu.devBadge}</Badge>}
            {u.status === 'up-to-date' && <Badge tone="ok">{tu.upToDateBadge}</Badge>}
            {u.status === 'available' && rel && <Badge tone="info">{tu.availableBadge(rel.version)}</Badge>}
            {u.status === 'downloaded' && <Badge tone="ok">{tu.readyBadge}</Badge>}
            {u.status === 'downloaded' && u.verified && <Badge tone="ok">{tu.verifiedBadge}</Badge>}
          </div>
          <div className="mt-0.5 text-xs text-mute">
            {u.checkedAt ? tu.lastChecked(ago(u.checkedAt, lang)) : tu.neverChecked}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {downloading ? (
            <Button onClick={() => void cancelUpdateDownload()}>{t.common.cancel}</Button>
          ) : u.status === 'downloaded' ? (
            <>
              <Button variant="primary" onClick={() => void openDmg()}>{tu.openInstallerBtn}</Button>
              <Button onClick={() => void revealUpdateInstaller()}>{tu.revealInstallerBtn}</Button>
              <Button variant="ghost" busy={busyCheck} onClick={() => void checkForUpdates()}>{tu.checkBtn}</Button>
            </>
          ) : (u.status === 'available' || (u.status === 'error' && u.errorPhase === 'download')) && rel ? (
            <>
              <Button variant="primary" onClick={() => void downloadUpdate()}>
                {u.status === 'error' ? t.common.retry : rel.assetSize ? tu.downloadWithSize(formatBytes(rel.assetSize)) : tu.downloadBtn}
              </Button>
              <Button busy={busyCheck} onClick={() => void checkForUpdates()}>{tu.checkBtn}</Button>
            </>
          ) : (
            <Button busy={busyCheck} onClick={() => void checkForUpdates()}>
              {busyCheck ? tu.checking : tu.checkBtn}
            </Button>
          )}
        </div>
      </div>

      {downloading && rel && (
        <div className="mt-3 rounded-xl bg-info-soft px-4 py-3 text-sm text-info">
          <div className="font-medium">
            {u.status === 'verifying' ? tu.bannerVerifyingTitle(rel.version) : tu.bannerDownloadingTitle(rel.version)}
          </div>
          <div className="mt-0.5 text-xs opacity-90">
            {u.status === 'verifying'
              ? tu.bannerVerifyingBody
              : tu.bannerDownloadingBody(formatBytes(u.downloadedBytes), u.totalBytes ? formatBytes(u.totalBytes) : null, pct)}
          </div>
          <ProgressBar downloaded={u.downloadedBytes} total={u.totalBytes} indeterminate={u.status === 'verifying'} />
        </div>
      )}

      {u.status === 'downloaded' && rel && (
        <div className="mt-3">
          <Notice tone="ok" title={tu.bannerReadyTitle(rel.version)}>
            <div>{tu.bannerReadyBody(u.verified)}</div>
            {u.errorCode === 'open_failed' && <div className="mt-1 text-xs text-bad">{errorMessage(u, tu)}</div>}
          </Notice>
        </div>
      )}

      {u.status === 'error' && (
        <div className="mt-3">
          <Notice
            tone="bad"
            title={u.errorPhase === 'download' ? tu.bannerErrorTitle : undefined}
            action={<Button small onClick={() => void openUpdateRelease()}>{tu.viewReleaseBtn}</Button>}
          >
            {errorMessage(u, tu)}
          </Notice>
        </div>
      )}

      {rel && u.skippedVersion === rel.version && u.status === 'available' && (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-fill/75 px-3.5 py-2.5 text-xs text-mute">
          <span>{tu.skippedNote(rel.version)}</span>
          <Button small variant="ghost" onClick={() => void skipUpdateVersion(null)}>{tu.unskip}</Button>
        </div>
      )}

      {rel && (
        <div className="mt-3 rounded-xl border border-line bg-paper/65 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-ink">{tu.releaseNotesTitle(rel.version)}</div>
            <Button small variant="ghost" onClick={() => void openUpdateRelease()}>{tu.viewReleaseBtn}</Button>
          </div>
          {rel.notes && (
            <div className="mt-2 max-h-56 overflow-auto pr-1">
              <Markdown text={rel.notes} className="text-sm" />
            </div>
          )}
        </div>
      )}

      <div className="pt-2.5">
        <Row label={tu.autoCheckLabel} hint={tu.autoCheckHint}>
          <Toggle value={u.autoCheck} onChange={(v) => void setAutoCheckUpdates(v)} />
        </Row>
      </div>
    </Section>
  );
}
