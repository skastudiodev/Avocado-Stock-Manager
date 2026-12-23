// ============================================================================
// serverVersion — the piece that lets the server "know" an update exists.
//
// It does three things:
//   1. Reads the version of the code that is ACTUALLY RUNNING on this machine
//      (from the installed avocado-stock-server/package.json).
//   2. Periodically fetches the version of avocado-stock-server/package.json
//      from the GitHub repository (raw file, no clone, no download).
//   3. Compares them. If the repo is newer, it logs a WARN line, fires an OS
//      toast, and exposes the result on GET /api/version so the Windows app can
//      show a popup telling the operator to re-run the installer.
//
// Nothing here downloads or applies an update — it only detects one. Applying
// it is still `install-windows.ps1` / `install-linux.sh` (git fetch + npm i),
// which is the safe behaviour for a machine holding a live SQLite database.
// ============================================================================

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { IS_UNKNOWN_VERSION, SERVER_VERSION } from '../version.js';

const execFileAsync = promisify(execFile);

export interface VersionStatus {
  /** Version of the server code running on this machine. */
  current: string;
  /** Version published in the repository, or null if it could not be read. */
  latest: string | null;
  /** True when `latest` is strictly newer than `current`. */
  updateAvailable: boolean;
  /** Where `latest` came from (raw URL) — null when the check has not run. */
  source: string | null;
  /** Installer URL for `latest`, when the release manifest published one. */
  downloadUrl: string | null;
  /** ISO timestamp of the last successful/attempted remote check. */
  checkedAt: string | null;
  /** Last error message from the remote check, for diagnostics. */
  lastError: string | null;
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
const DEFAULT_SUBTREE = 'avocado-stock-server';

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

interface RemoteVersion {
  version: string | null;
  source: string;
  error: string | null;
  /** Installer download URL, when the channel published one. */
  downloadUrl: string | null;
}

/**
 * Prefer the release manifest (`latest.json`), which is what the gateway
 * installer needs anyway: it carries the .exe URL + checksum alongside the
 * version. Fall back to the raw package.json so older tags / branches without a
 * manifest still report an update correctly.
 */
async function fetchRemoteVersion(): Promise<RemoteVersion> {
  const repo = await resolveRepo();
  const branch = (process.env.UPDATE_CHECK_BRANCH || 'master').trim();
  const subtree = (process.env.UPDATE_CHECK_SUBTREE || DEFAULT_SUBTREE).trim();
  const rawBase = `https://raw.githubusercontent.com/${repo}`;

  const candidates: Array<{ source: string; pick: (json: any) => { version?: string; url?: string } }> = [
    {
      // Published by CI on every release; also readable straight from master.
      source: process.env.UPDATE_CHECK_MANIFEST_URL || `${rawBase}/master/latest.json`,
      pick: (j) => ({ version: j?.server?.version, url: j?.server?.url }),
    },
    {
      source: `${rawBase}/${branch}/${subtree}/package.json`,
      pick: (j) => ({ version: j?.version }),
    },
  ];

  let lastError = 'no reachable version source';
  for (const { source, pick } of candidates) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(source, { signal: controller.signal, headers: { accept: 'application/json' } });
      clearTimeout(timeout);
      if (!res.ok) {
        lastError = `HTTP ${res.status} from ${source}`;
        continue;
      }

      const json = await res.json();
      const { version, url } = pick(json) ?? {};
      if (typeof version !== 'string') {
        lastError = `no server version field in ${source}`;
        continue;
      }
      return { version, source, error: null, downloadUrl: typeof url === 'string' ? url : null };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return { version: null, source: candidates[candidates.length - 1].source, error: lastError, downloadUrl: null };
}

// ---------------------------------------------------------------------------
// Version comparison (numeric semver tuples: 1.0.10 > 1.0.9)
// ---------------------------------------------------------------------------
export function isOlderThan(current: string, latest: string): boolean {
  const parse = (v: string): number[] =>
    String(v)
      .replace(/^[v=]+/, '')
      .split(/[.-]/)
      .map((n) => (Number.isFinite(Number(n)) ? Number(n) : 0));

  const a = parse(current);
  const b = parse(latest);
  const len = Math.max(a.length, b.length);

  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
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
  checkedAt: null,
  lastError: null,
};

let lastToastFor: string | null = null;

async function refresh(): Promise<VersionStatus> {
  const { version, source, error, downloadUrl } = await fetchRemoteVersion();
  status.latest = version;
  status.source = source;
  status.downloadUrl = downloadUrl;
  status.checkedAt = new Date().toISOString();
  status.lastError = error;
  status.updateAvailable = version !== null && isOlderThan(status.current, version);

  if (status.updateAvailable) {
    console.warn(
      `[updateGuard] UPDATE AVAILABLE: installed v${status.current} -> published v${status.latest}. ` +
        `Re-run the installer (install-windows.ps1 / install-linux.sh) to update, then the server restarts automatically.`
    );
    if (lastToastFor !== status.latest) {
      lastToastFor = status.latest;
      void toast(
        'Avocado Stock Server update available',
        `Version ${status.latest} is published. Installed: ${status.current}. Re-run the installer to update — the scheduled task restarts the server for you.`
      );
    }
  } else if (error) {
    console.warn(`[updateGuard] remote version check failed: ${error}`);
  } else {
    console.log(`[updateGuard] up to date (v${status.current}).`);
  }

  return status;
}

/** Cached status without hitting the network (what /api/version returns). */
export function getVersionStatus(): VersionStatus {
  return { ...status };
}

/** Force an immediate network check (used at boot and by ?refresh=1). */
export async function checkForServerUpdate(): Promise<VersionStatus> {
  return refresh();
}

/**
 * Start the periodic check. Returns a stop function.
 * Interval defaults to 6h; set UPDATE_CHECK_INTERVAL_MS=0 to disable polling.
 */
export function startUpdateGuard(): () => void {
  const pollMs = Number(process.env.UPDATE_CHECK_INTERVAL_MS ?? 6 * 60 * 60 * 1000);

  console.log(
    `[updateGuard] started (installed v${status.current}, poll=${pollMs > 0 ? `${pollMs}ms` : 'disabled'})`
  );
  if (IS_UNKNOWN_VERSION) {
    console.warn('[updateGuard] installed version is unknown (0.0.0) - any published version will look like an update.');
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
