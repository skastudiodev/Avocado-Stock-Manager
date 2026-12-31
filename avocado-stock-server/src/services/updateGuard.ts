// ============================================================================
// serverVersion — the piece that lets the server "know" an update exists, and
// then applies it by itself.
//
// It does four things:
//   1. Reads the version of the code that is ACTUALLY RUNNING on this machine
//      (from the installed avocado-stock-server/package.json).
//   2. Periodically fetches the latest GitHub release and locates its client
//      and server installer assets.
//   3. Compares the server version. If newer, it logs a WARN line, fires an OS
//      toast, and exposes both installers on GET /api/version.
//   4. Hands the installer to autoUpdater.ts, which downloads it, backs up the
//      database, runs it silently and relaunches the new server — no operator
//      action required. Set AUTO_UPDATE=off in gateway.env to keep the old
//      warn-only behaviour, or AUTO_UPDATE=download to stage without running.
// ============================================================================

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { IS_UNKNOWN_VERSION, SERVER_VERSION } from '../version.js';
import {
  forceServerAutoUpdate,
  getAutoUpdateState,
  insideStartupGrace,
  isAutoUpdateEnabled,
  runServerAutoUpdate,
} from './autoUpdater.js';
import type { AutoUpdateState } from './autoUpdater.js';

const execFileAsync = promisify(execFile);

export interface VersionStatus {
  /** Version of the server code running on this machine. */
  current: string;
  /** Latest server installer version published in the GitHub release. */
  latest: string | null;
  /** True when `latest` is strictly newer than `current`. */
  updateAvailable: boolean;
  /** Where the GitHub release check was performed. */
  source: string | null;
  /** Server installer download URL for `latest`. */
  downloadUrl: string | null;
  /** Latest client version and direct installer URL from the same release. */
  clientLatest: string | null;
  clientDownloadUrl: string | null;
  releaseName: string | null;
  releaseUrl: string | null;
  /** ISO timestamp of the last successful/attempted remote check. */
  checkedAt: string | null;
  /** Last error message from the remote check, for diagnostics. */
  lastError: string | null;
  /** What the self-updater is doing about `latest` right now. */
  autoUpdate: AutoUpdateState;
}

// ---------------------------------------------------------------------------
// Local (running) version
// ---------------------------------------------------------------------------
// Resolution moved to src/version.ts so /health and this check can never
// disagree. It also accepts BOTH package names: the server manifest was renamed
// from 'avocado-stock-manager' (a copy of the client's) to 'avocado-stock-server',
// and the old hard-coded name filter made an installed server report 0.0.0.
const CURRENT_VERSION = SERVER_VERSION;

// ---------------------------------------------------------------------------
// Remote (published) version
// ---------------------------------------------------------------------------
const DEFAULT_REPO = 'skastudiodev/avocado-stock-manager';

/** Derive "owner/repo" from the local git remote, falling back to DEFAULT_REPO. */
async function resolveRepo(): Promise<string> {
  const envRepo = process.env.UPDATE_CHECK_REPO?.trim();
  if (envRepo) return envRepo;

  const serverDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  try {
    const { stdout } = await execFileAsync('git', ['-C', serverDir, 'remote', 'get-url', 'origin'], {
      windowsHide: true,
      timeout: 8000,
    });
    const url = stdout.trim();
    const m = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
    if (m) return `${m[1]}/${m[2]}`;
  } catch {
    /* no git / no remote — use the default */
  }
  return DEFAULT_REPO;
}

interface RemoteRelease {
  serverVersion: string | null;
  clientVersion: string | null;
  source: string;
  error: string | null;
  serverDownloadUrl: string | null;
  clientDownloadUrl: string | null;
  releaseName: string | null;
  releaseUrl: string | null;
}

function semverFromAsset(name: string, type: 'client' | 'server'): string | null {
  const pattern = type === 'client'
    ? /^Avocado\.Stock\.Manager\.Setup\.(\d+\.\d+\.\d+(?:-[\w.-]+)?)\.exe$/i
    : /^AvocadoStockServer-(\d+\.\d+\.\d+(?:-[\w.-]+)?)-Setup\.exe$/i;
  return name.match(pattern)?.[1] ?? null;
}

function releaseVersion(name: string, tag: string): string | null {
  return [name, tag]
    .map((value) => value.match(/(?:^|[^0-9])v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:$|[^0-9])/i)?.[1])
    .find((value): value is string => !!value) ?? null;
}

function safeReleaseUrl(value: unknown, repo: string): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' &&
      url.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/releases/`) ? url.toString() : null;
  } catch {
    return null;
  }
}

async function fetchRemoteRelease(): Promise<RemoteRelease> {
  const repo = await resolveRepo();
  const source = `https://api.github.com/repos/${repo}/releases/latest`;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let res: Response;
    try {
      res = await fetch(source, {
        signal: controller.signal,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'Avocado-Stock-Manager',
        },
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!res.ok) throw new Error(`GitHub release API returned HTTP ${res.status}`);

    const json = await res.json() as {
      name?: unknown
      tag_name?: unknown
      html_url?: unknown
      assets?: Array<{ name?: unknown; browser_download_url?: unknown }>
    }
    const name = typeof json.name === 'string' ? json.name : '';
    const tag = typeof json.tag_name === 'string' ? json.tag_name : '';
    const assets = Array.isArray(json.assets) ? json.assets : [];
    const clientAsset = assets.find((asset) =>
      typeof asset.name === 'string' && semverFromAsset(asset.name, 'client'),
    )
    const serverAsset = assets.find((asset) =>
      typeof asset.name === 'string' && semverFromAsset(asset.name, 'server'),
    )
    const version = releaseVersion(name, tag)
    const serverVersion =
      (typeof serverAsset?.name === 'string' && semverFromAsset(serverAsset.name, 'server')) || version
    const clientVersion =
      (typeof clientAsset?.name === 'string' && semverFromAsset(clientAsset.name, 'client')) || version
    if (!serverVersion && !clientVersion) throw new Error('Latest GitHub release has no parseable client/server version.')

    return {
      serverVersion: serverVersion ?? null,
      clientVersion: clientVersion ?? null,
      source,
      error: null,
      serverDownloadUrl: safeReleaseUrl(serverAsset?.browser_download_url, repo),
      clientDownloadUrl: safeReleaseUrl(clientAsset?.browser_download_url, repo),
      releaseName: name || tag || null,
      releaseUrl: safeReleaseUrl(json.html_url, repo),
    }
  } catch (err) {
    return {
      serverVersion: null,
      clientVersion: null,
      source,
      error: err instanceof Error ? err.message : String(err),
      serverDownloadUrl: null,
      clientDownloadUrl: null,
      releaseName: null,
      releaseUrl: null,
    }
  }
}

// ---------------------------------------------------------------------------
// Release tags may add a build identifier to the same app version, e.g.
// 1.2.2-00628d30. GitHub's latest-release endpoint establishes which build is
// newer, so a different suffix on the same numeric version is an update.
// ---------------------------------------------------------------------------
export function isNewerReleaseAvailable(current: string, latest: string): boolean {
  const normalize = (value: string) => value.trim().replace(/^[v=]+/i, '').toLowerCase();
  const currentVersion = normalize(current);
  const latestVersion = normalize(latest);
  const parseCore = (value: string): number[] | null => {
    const match = value.match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
    if (!match) return null;
    return match.slice(1, 4).map(Number);
  };
  const currentCore = parseCore(currentVersion);
  const latestCore = parseCore(latestVersion);
  if (!currentCore || !latestCore) return false;

  for (let index = 0; index < currentCore.length; index++) {
    if (currentCore[index] !== latestCore[index]) {
      return currentCore[index] < latestCore[index];
    }
  }
  return currentVersion !== latestVersion;
}

// ---------------------------------------------------------------------------
// Cached status + background poller
// ---------------------------------------------------------------------------
const status: VersionStatus = {
  current: CURRENT_VERSION,
  latest: null,
  updateAvailable: false,
  source: null,
  downloadUrl: null,
  clientLatest: null,
  clientDownloadUrl: null,
  releaseName: null,
  releaseUrl: null,
  checkedAt: null,
  lastError: null,
  autoUpdate: getAutoUpdateState(),
};

let lastToastFor: string | null = null;

/**
 * How the guard shuts the server down once the installer is ready.
 * main.ts supplies it: closing Fastify, checkpointing SQLite and clearing the
 * single-instance lock is the API's job, not this module's.
 */
let performShutdown: (reason: string) => void = (reason) => {
  console.error(
    `[updateGuard] no shutdown handler registered - the server was NOT restarted for ${reason}. ` +
      'Restart it manually to finish the update.',
  );
};

/**
 * Decide what to do with a newly published server installer and, unless the
 * operator opted out, hand it to the self-updater.
 */
async function applyServerUpdate(): Promise<void> {
  status.autoUpdate = getAutoUpdateState();
  if (!status.updateAvailable || !status.latest) return;

  if (!isAutoUpdateEnabled()) {
    console.warn(
      `[updateGuard] UPDATE AVAILABLE: installed v${status.current} -> published v${status.latest}. ` +
        'AUTO_UPDATE=off, so nothing was installed: re-run the installer to update.',
    );
    if (lastToastFor !== status.latest) {
      lastToastFor = status.latest;
      void toast(
        'Avocado Stock Server update available',
        `Version ${status.latest} is published. Installed: ${status.current}. Auto-update is disabled, so re-run the installer to update.`,
      );
    }
    return;
  }

  if (insideStartupGrace()) {
    console.log(
      `[updateGuard] v${status.latest} published but the server has only been up for ` +
        `${Math.round(process.uptime())}s - deferring the self-update until the next check.`,
    );
    status.autoUpdate = getAutoUpdateState();
    return;
  }

  if (lastToastFor !== status.latest) {
    lastToastFor = status.latest;
    void toast(
      'Avocado Stock Server is updating itself',
      `Installed ${status.current} -> published ${status.latest}. Downloading the update now; the server restarts on its own.`,
    );
  }

  await runServerAutoUpdate(
    { version: status.latest, downloadUrl: status.downloadUrl ?? '', reason: 'auto' },
    performShutdown,
  );
  status.autoUpdate = getAutoUpdateState();
}

async function refresh(): Promise<VersionStatus> {
  const release = await fetchRemoteRelease();
  const { serverVersion, clientVersion, source, error } = release;
  status.latest = serverVersion;
  status.source = source;
  status.downloadUrl = release.serverDownloadUrl;
  status.clientLatest = clientVersion;
  status.clientDownloadUrl = release.clientDownloadUrl;
  status.releaseName = release.releaseName;
  status.releaseUrl = release.releaseUrl;
  status.checkedAt = new Date().toISOString();
  status.lastError = error;
  status.updateAvailable = serverVersion !== null && isNewerReleaseAvailable(status.current, serverVersion);

  if (status.updateAvailable) {
    await applyServerUpdate();
  } else if (error) {
    console.warn(`[updateGuard] remote version check failed: ${error}`);
    status.autoUpdate = getAutoUpdateState();
  } else {
    console.log(`[updateGuard] up to date (v${status.current}).`);
    status.autoUpdate = getAutoUpdateState();
  }

  return { ...status, autoUpdate: getAutoUpdateState() };
}

/** Cached status without hitting the network (what /api/version returns). */
export function getVersionStatus(): VersionStatus {
  return { ...status, autoUpdate: getAutoUpdateState() };
}

/** Force an immediate network check (used at boot and by ?refresh=1). */
export async function checkForServerUpdate(): Promise<VersionStatus> {
  return refresh();
}

/**
 * Install the published update right now, ignoring the retry cooldown and the
 * attempt ceiling. Used by the gateway tray's "Update now" button.
 */
export async function forceServerUpdateNow(): Promise<{ ok: boolean; status: VersionStatus }> {
  await refresh().catch(() => undefined);
  if (!status.updateAvailable || !status.latest) {
    return { ok: false, status: getVersionStatus() };
  }
  status.autoUpdate = getAutoUpdateState();
  const ok = await forceServerAutoUpdate(
    { version: status.latest, downloadUrl: status.downloadUrl ?? '' },
    performShutdown,
  );
  status.autoUpdate = getAutoUpdateState();
  return { ok, status: getVersionStatus() };
}

/**
 * Start the periodic check. Returns a stop function.
 * Interval defaults to 6h; set UPDATE_CHECK_INTERVAL_MS=0 to disable polling.
 * `onShutdown` is called when an update is ready to replace this process.
 */
export function startUpdateGuard(onShutdown?: (reason: string) => void): () => void {
  const pollMs = Number(process.env.UPDATE_CHECK_INTERVAL_MS ?? 6 * 60 * 60 * 1000);
  if (onShutdown) performShutdown = onShutdown;

  const mode = status.autoUpdate.installs
    ? 'auto-install'
    : status.autoUpdate.enabled
      ? 'download-only'
      : 'disabled';
  console.log(
    `[updateGuard] started (installed v${status.current}, poll=${pollMs > 0 ? `${pollMs}ms` : 'disabled'}, autoUpdate=${mode})`,
  );
  if (IS_UNKNOWN_VERSION) {
    console.warn('[updateGuard] installed version is unknown (0.0.0) - any published version will look like an update.');
  }
  if (status.autoUpdate.phase === 'unsupported') {
    console.warn('[updateGuard] this platform has no self-update installer; use the shell installer instead.');
  }

  // One check immediately at boot so /api/version has data right away.
  void refresh().catch(() => undefined);

  if (pollMs <= 0) return () => undefined;

  const timer = setInterval(() => void refresh().catch(() => undefined), pollMs);
  // Do not keep the event loop alive just for the version check.
  timer.unref?.();

  return () => {
    clearInterval(timer);
    console.log('[updateGuard] stopped.');
  };
}

// ---------------------------------------------------------------------------
// OS toast (same channels as powerGuard)
// ---------------------------------------------------------------------------
async function toast(title: string, message: string): Promise<void> {
  try {
    if (process.platform === 'linux') {
      await execFileAsync('notify-send', [title, message]);
    } else if (process.platform === 'win32') {
      const safeTitle = String(title).replace(/"/g, '""');
      const safeMsg = String(message).replace(/"/g, '""');
      const ps = `
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null;
        try {
          $xml = [xml]('<toast><visual><binding template="ToastGeneric"><text>${safeTitle}</text><text>${safeMsg}</text></binding></visual></toast>');
          $tmpl = New-Object Windows.UI.Notifications.ToastContent($xml);
          $n = New-Object Windows.UI.Notifications.ToastNotification($tmpl);
          [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('AvocadoStockServer').Show($n);
        } catch {}
      `;
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    }
  } catch {
    /* best-effort: the console WARN line is the durable record */
  }
}
