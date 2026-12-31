// ============================================================================
// autoUpdater — the server updates ITSELF.
//
// updateGuard.ts answers "is there a newer release?". This file acts on that
// answer without asking anybody:
//
//   1. Download the published server installer to <dataDir>/updates/.
//   2. Take a SQLite backup first (an update must never cost a business its
//      stock history).
//   3. Write update.pending.json — the marker that tells the gateway tray and
//      the scheduled task "this exit is an update, do not respawn the API".
//   4. Launch a detached helper (PowerShell on Windows) that waits for this
//      process to disappear, runs the installer silently, and starts the
//      server again (Windows service first, gateway launcher as fallback).
//   5. Shut this process down gracefully so the installer can replace the
//      files it has open.
//
// On the NEXT boot, finalizePendingUpdate() compares the version that is now
// running with the version we asked for and records success or failure in
// update.state.json, which is what /api/version and the tray display.
//
// Safety rails (all overridable in gateway.env):
//   AUTO_UPDATE=off|on|download      default "on"
//                                    "download" = fetch but never install
//   AUTO_UPDATE_STARTUP_GRACE_MS     default 60000 — no self-update in the
//                                    first minute after boot, so a half-written
//                                    install cannot loop.
//   AUTO_UPDATE_RETRY_MS             default 3600000 — cooldown after a failure
//   AUTO_UPDATE_MAX_ATTEMPTS         default 5 — then give up until a human or
//                                    a NEWER release comes along
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gatewayPaths } from '../paths.js';
import { SERVER_VERSION } from '../version.js';
import { createBackupSafe } from '../db/backup.js';

// ---------------------------------------------------------------------------
// Public state
// ---------------------------------------------------------------------------
export type AutoUpdatePhase =
  /** AUTO_UPDATE=off — the guard only warns, it never installs. */
  | 'disabled'
  /** This platform has no published installer asset to install. */
  | 'unsupported'
  /** Nothing to do, or the last update finished. */
  | 'idle'
  /** Fetching the installer. */
  | 'downloading'
  /** Installer launched; this process is about to exit and be replaced. */
  | 'installing'
  /** Last attempt failed. See `error`. */
  | 'failed';

export interface AutoUpdateState {
  enabled: boolean;
  /** true when the installer is also executed (AUTO_UPDATE=on). */
  installs: boolean;
  phase: AutoUpdatePhase;
  /** Version we are (or were) trying to install. */
  targetVersion: string | null;
  error: string | null;
  /** Download progress, in bytes. `totalBytes` is null when unknown. */
  downloadedBytes: number;
  totalBytes: number | null;
  /** Count of failed attempts against `targetVersion`. */
  attempts: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  /** Version installed by the most recent successful self-update. */
  lastSuccessVersion: string | null;
  /** True while update.pending.json exists (an installer owns the machine). */
  pending: boolean;
}

const PHASE_FALLBACK: AutoUpdateState = {
  enabled: false,
  installs: false,
  phase: 'idle',
  targetVersion: null,
  error: null,
  downloadedBytes: 0,
  totalBytes: null,
  attempts: 0,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastSuccessVersion: null,
  pending: false,
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
function readMode(): { enabled: boolean; installs: boolean } {
  const raw = (process.env.AUTO_UPDATE ?? 'on').trim().toLowerCase();
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'never') {
    return { enabled: false, installs: false };
  }
  if (raw === 'download' || raw === 'download-only' || raw === 'stage') {
    return { enabled: true, installs: false };
  }
  return { enabled: true, installs: true };
}

const MODE = readMode();
const STARTUP_GRACE_MS = Number(process.env.AUTO_UPDATE_STARTUP_GRACE_MS ?? 60_000);
const RETRY_MS = Number(process.env.AUTO_UPDATE_RETRY_MS ?? 60 * 60 * 1000);
const MAX_ATTEMPTS = Number(process.env.AUTO_UPDATE_MAX_ATTEMPTS ?? 5);

const IS_WINDOWS = process.platform === 'win32';

/** A pending marker older than this is considered a crash, not an update. */
const PENDING_TTL_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Persisted files
// ---------------------------------------------------------------------------
interface PersistedState {
  targetVersion?: string | null;
  attempts?: number;
  lastAttemptAt?: string | null;
  lastError?: string | null;
  lastSuccessAt?: string | null;
  lastSuccessVersion?: string | null;
}

interface PendingUpdate {
  fromVersion?: string;
  version?: string;
  installer?: string;
  apiPid?: number;
  requestedAt?: string;
  reason?: string;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.warn(`[autoUpdate] could not write ${file}:`, (err as Error)?.message);
  }
}

const persisted: PersistedState = readJson<PersistedState>(gatewayPaths.updateStateFile) ?? {};

// In-memory state (what /api/version reports).
const state: AutoUpdateState = {
  ...PHASE_FALLBACK,
  enabled: MODE.enabled,
  installs: MODE.installs,
  targetVersion: persisted.targetVersion ?? null,
  attempts: persisted.attempts ?? 0,
  lastAttemptAt: persisted.lastAttemptAt ?? null,
  error: persisted.lastError ?? null,
  lastSuccessAt: persisted.lastSuccessAt ?? null,
  lastSuccessVersion: persisted.lastSuccessVersion ?? null,
  pending: fs.existsSync(gatewayPaths.pendingUpdateFile),
};

if (!IS_WINDOWS && MODE.enabled) {
  state.phase = 'unsupported';
}

function persist(): void {
  writeJson(gatewayPaths.updateStateFile, {
    targetVersion: state.targetVersion,
    attempts: state.attempts,
    lastAttemptAt: state.lastAttemptAt,
    lastError: state.error,
    lastSuccessAt: state.lastSuccessAt,
    lastSuccessVersion: state.lastSuccessVersion,
  } satisfies PersistedState);
}

export function getAutoUpdateState(): AutoUpdateState {
  return { ...state, pending: fs.existsSync(gatewayPaths.pendingUpdateFile) };
}

export function isAutoUpdateEnabled(): boolean {
  return MODE.enabled;
}

/**
 * Does a self-update own this machine right now?
 * Exported for the gateway tray: while this is true the supervisor must NOT
 * respawn the API, or it would re-launch the old build under the installer.
 */
export function pendingUpdateActive(): boolean {
  const pending = readJson<PendingUpdate>(gatewayPaths.pendingUpdateFile);
  if (!pending) return false;
  try {
    const age = Date.now() - fs.statSync(gatewayPaths.pendingUpdateFile).mtimeMs;
    if (age > PENDING_TTL_MS) return false;
  } catch {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Boot-time bookkeeping
// ---------------------------------------------------------------------------
/**
 * Called once at startup. If a previous boot handed the machine to an
 * installer, decide here whether that installer actually replaced the code,
 * and clear the marker either way so normal supervision resumes.
 */
export function finalizePendingUpdate(): void {
  const pending = readJson<PendingUpdate>(gatewayPaths.pendingUpdateFile);
  if (!pending) return;

  const wanted = (pending.version ?? '').trim();
  const running = SERVER_VERSION;
  const ageMs = (() => {
    try {
      return Date.now() - fs.statSync(gatewayPaths.pendingUpdateFile).mtimeMs;
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  })();

  try {
    if (wanted && wanted !== running) {
      console.log(
        `[autoUpdate] self-update complete: ${pending.fromVersion ?? '?'} -> v${running} ` +
          `(requested v${wanted})`,
      );
      state.phase = 'idle';
      state.error = null;
      state.attempts = 0;
      state.lastSuccessAt = new Date().toISOString();
      state.lastSuccessVersion = running;
      state.targetVersion = null;
      persist();
    } else {
      // Same version is still running: the installer failed, was declined, or
      // the marker is a leftover from a crashed helper.
      console.error(
        `[autoUpdate] self-update did NOT take effect (still v${running}, wanted v${wanted || '?'}, ` +
          `marker age ${Math.round(ageMs / 1000)}s). The installer either failed or was blocked by UAC. ` +
          'It will be retried on a later check.',
      );
      state.phase = 'failed';
      state.error = 'Installer ran but the installed version did not change.';
      state.attempts = (persisted.attempts ?? 0) + 1;
      persist();
    }
  } finally {
    // Always clear: leaving it would freeze the supervisor permanently.
    try {
      fs.rmSync(gatewayPaths.pendingUpdateFile, { force: true });
    } catch {
      /* ignore */
    }
    state.pending = false;
  }

  pruneInstallers();
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------
function installerFileName(version: string): string {
  const safe = version.replace(/[^0-9A-Za-z._-]/g, '_').slice(0, 40) || 'latest';
  return `AvocadoStockServer-${safe}-Setup.exe`;
}

/** Keep the updates/ folder from growing one installer per release forever. */
function pruneInstallers(): void {
  try {
    const dir = gatewayPaths.updateDir;
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.exe'))
      .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(3)) {
      try {
        fs.unlinkSync(path.join(dir, stale.name));
      } catch {
        /* in use, or already gone */
      }
    }
  } catch {
    /* nothing to prune */
  }
}

async function downloadInstaller(url: string, version: string): Promise<string> {
  const target = path.join(gatewayPaths.updateDir, installerFileName(version));
  fs.mkdirSync(gatewayPaths.updateDir, { recursive: true });

  console.log(`[autoUpdate] downloading v${version} installer from ${url}`);
  state.phase = 'downloading';
  state.targetVersion = version;
  state.downloadedBytes = 0;
  state.totalBytes = null;
  state.error = null;

  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'Avocado-Stock-Server-AutoUpdate' },
  });
  if (!res.ok || !res.body) {
    throw new Error(`Installer download failed with HTTP ${res.status}.`);
  }

  const declared = Number(res.headers.get('content-length') ?? '');
  state.totalBytes = Number.isFinite(declared) && declared > 0 ? declared : null;

  const tmp = `${target}.part`;
  const hash = createHash('sha256');
  const source = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
  source.on('data', (chunk: Buffer) => {
    state.downloadedBytes += chunk.length;
    hash.update(chunk);
  });

  try {
    await pipeline(source, fs.createWriteStream(tmp));

    // A truncated download would brick the install: verify size and magic.
    const size = fs.statSync(tmp).size;
    if (state.totalBytes && size !== state.totalBytes) {
      throw new Error(`Download incomplete (${size} of ${state.totalBytes} bytes).`);
    }
    const head = Buffer.alloc(2);
    const fd = fs.openSync(tmp, 'r');
    try {
      fs.readSync(fd, head, 0, 2, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (head.toString('binary') !== 'MZ') {
      throw new Error('Downloaded file is not a Windows executable.');
    }

    fs.rmSync(target, { force: true });
    fs.renameSync(tmp, target);
    console.log(
      `[autoUpdate] installer staged: ${target} (${size} bytes, sha256 ${hash.digest('hex')})`,
    );
    return target;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The detached installer helper (Windows)
// ---------------------------------------------------------------------------
/** PowerShell single-quote escaping. */
function psQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function writeInstallScript(installerPath: string): string {
  const installRoot = gatewayPaths.installRoot;
  const runtimeNode = path.join(installRoot, 'runtime', 'node.exe');
  const trayMain = path.join(installRoot, 'tray', 'dist', 'main.js');
  const launcher = path.join(installRoot, 'run-gateway.ps1');
  const winsw = path.join(installRoot, 'winsw.exe');
  const apiPid = process.pid;
  const logFile = path.join(gatewayPaths.logDir, 'update.log');
  const scriptPath = path.join(gatewayPaths.updateDir, 'apply-update.ps1');

  const script = `# ============================================================================
# apply-update.ps1 - installed by the Avocado Stock Server self-updater.
# Runs detached: waits for the API to exit, replaces the install silently,
# then brings the server back up. Log: ${logFile}
# ============================================================================
$ErrorActionPreference = 'Continue'
$LogFile     = ${psQuote(logFile)}
$Installer   = ${psQuote(installerPath)}
$ApiPid      = ${apiPid}
$InstallRoot = ${psQuote(installRoot)}
$Runtime     = ${psQuote(runtimeNode)}
$TrayMain    = ${psQuote(trayMain)}
$Launcher    = ${psQuote(launcher)}
$Winsw       = ${psQuote(winsw)}

function Log([string]$m) {
  try {
    New-Item -ItemType Directory -Path (Split-Path $LogFile -Parent) -Force | Out-Null
    Add-Content -Path $LogFile -Value "($(Get-Date -Format 'o')) $m"
  } catch { }
}

Log "helper started: installing $Installer (waiting for API pid $ApiPid to exit)"

# 1. Wait for the API to exit on its own (it shuts itself down gracefully).
#    Give it 30s, then take over: kill the API and the gateway tray so NSIS can
#    replace the files they have open.
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  $p = Get-Process -Id $ApiPid -ErrorAction SilentlyContinue
  if (-not $p) { break }
  Start-Sleep -Milliseconds 500
}
if (Get-Process -Id $ApiPid -ErrorAction SilentlyContinue) {
  Log "API pid $ApiPid did not exit in 30s - stopping it"
  Stop-Process -Id $ApiPid -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}

# Any gateway/tray or bundled-runtime process still holding files in the
# install folder is ours as well; close them before the installer runs.
Get-Process -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -and $_.Path.StartsWith($InstallRoot, [System.StringComparison]::OrdinalIgnoreCase) -and $_.Id -ne $PID
} | ForEach-Object {
  Log "closing $($_.Path) (pid $($_.Id))"
  Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 2

# 2. Run the installer silently.
#    /S     = NSIS silent
#    /UPDATE=1 = tells our installer hooks this is an unattended update
$exit = $null
try {
  Log "running installer (silent)"
  $proc = Start-Process -FilePath $Installer -ArgumentList '/S','/UPDATE=1' -Wait -PassThru
  $exit = if ($proc) { $proc.ExitCode } else { -1 }
  Log "installer exit code: $exit"
} catch {
  Log "direct installer run failed: $($_.Exception.Message)"
}

# 3. If the direct run needed elevation and could not get it, ask for it once.
if ($exit -ne 0) {
  try {
    Log "retrying installer with elevation"
    $proc2 = Start-Process -FilePath $Installer -ArgumentList '/S','/UPDATE=1' -Verb RunAs -Wait -PassThru
    $exit = if ($proc2) { $proc2.ExitCode } else { -1 }
    Log "elevated installer exit code: $exit"
  } catch {
    Log "elevated installer run failed: $($_.Exception.Message)"
  }
}

# 4. Bring the server back.
#    a) Windows service mode: the service stopped itself during the update.
$started = $false
if (Test-Path $Winsw) {
  try {
    Log "attempting Windows service restart"
    & net start AvocadoStockServer 2>&1 | Out-Null
    & "$Winsw" restart 2>&1 | Out-Null
    Start-Sleep -Seconds 3
    $health = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 'http://127.0.0.1:3001/health'
    if ($health.StatusCode -eq 200) { $started = $true; Log "service restarted" }
  } catch { }
}

#    b) Gateway mode: the logon launcher is idempotent (it probes /health).
if (-not $started -and (Test-Path $Launcher)) {
  try {
    Log "starting gateway via run-gateway.ps1"
    Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File', $Launcher -WindowStyle Hidden
    Start-Sleep -Seconds 4
    $health = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 'http://127.0.0.1:3001/health'
    if ($health.StatusCode -eq 200) { $started = $true; Log "gateway restarted" }
  } catch { }
}

#    c) Last resort: launch the tray directly.
if (-not $started -and (Test-Path $Runtime) -and (Test-Path $TrayMain)) {
  try {
    Log "starting gateway directly"
    Start-Process -FilePath $Runtime -ArgumentList $TrayMain -WorkingDirectory $InstallRoot -WindowStyle Hidden
  } catch { }
}

if ($started) { Log 'self-update helper finished' } else { Log 'self-update helper finished WITHOUT a healthy server - check the gateway / service' }
`;

  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

/** True when this process already has administrator rights. */
function windowsIsElevated(): boolean {
  try {
    const { execFileSync } = require('node:child_process');
    execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The action
// ---------------------------------------------------------------------------
let inFlight = false;

export interface TriggerAutoUpdateOptions {
  version: string;
  downloadUrl: string;
  /** 'auto' = the periodic guard, 'manual' = an operator pressed the button. */
  reason?: 'auto' | 'manual';
}

/**
 * Download and install the published server update, then exit so the installer
 * can replace this process.
 *
 * `onShutdown` is how the caller (main.ts) performs the graceful close: this
 * service must not reach into the Fastify instance itself.
 */
export async function runServerAutoUpdate(
  opts: TriggerAutoUpdateOptions,
  onShutdown: (reason: string) => void,
): Promise<boolean> {
  const { version, downloadUrl, reason = 'auto' } = opts;

  if (!MODE.enabled) {
    console.log('[autoUpdate] disabled (AUTO_UPDATE=off) - update left to the operator.');
    state.phase = 'disabled';
    return false;
  }

  if (inFlight || state.phase === 'installing') {
    console.log('[autoUpdate] an update is already in progress.');
    return false;
  }

  if (!downloadUrl) {
    console.error('[autoUpdate] the latest release has no server installer URL - cannot auto-update.');
    state.phase = 'failed';
    state.error = 'No server installer asset in the latest release.';
    persist();
    return false;
  }

  if (!IS_WINDOWS) {
    console.warn(
      `[autoUpdate] self-update is only packaged for Windows today (platform=${process.platform}). ` +
        `Re-run install-linux.sh to move from v${SERVER_VERSION} to v${version}.`,
    );
    state.phase = 'unsupported';
    state.error = `Unsupported platform for self-update: ${process.platform}`;
    persist();
    return false;
  }

  // Cooldown + attempt ceiling, so a broken installer cannot restart the
  // business server in a loop.
  if (reason === 'auto') {
    if (Date.now() - Date.parse(state.lastAttemptAt ?? '') < RETRY_MS && state.phase === 'failed') {
      console.log(`[autoUpdate] previous attempt failed less than ${Math.round(RETRY_MS / 60000)}m ago - waiting.`);
      return false;
    }
    if (state.targetVersion === version && state.attempts >= MAX_ATTEMPTS) {
      console.warn(
        `[autoUpdate] gave up on v${version} after ${state.attempts} attempts. ` +
          'Install manually, or press "Update now" in the gateway tray to retry.',
      );
      state.phase = 'failed';
      return false;
    }
  }

  inFlight = true;
  state.phase = 'downloading';
  state.targetVersion = version;
  state.attempts += 1;
  state.lastAttemptAt = new Date().toISOString();
  state.error = null;
  persist();

  try {
    const installerPath = await downloadInstaller(downloadUrl, version);

    if (!MODE.installs) {
      console.log(
        `[autoUpdate] installer staged at ${installerPath}; AUTO_UPDATE=download will not execute it.`,
      );
      state.phase = 'idle';
      inFlight = false;
      return true;
    }

    // A backup is the one thing that makes an unattended update safe.
    const backup = createBackupSafe(`before-update-${version}`);
    if (backup.ok) {
      console.log(`[autoUpdate] database backup taken: ${backup.name}`);
    } else {
      console.warn(`[autoUpdate] pre-update backup FAILED (${backup.error}) - continuing anyway.`);
    }

    const elevated = windowsIsElevated();
    console.log(
      `[autoUpdate] installing v${version} (this process is ${elevated ? 'elevated' : 'NOT elevated'}` +
        ' - a UAC prompt appears only if the installer needs rights it does not have)',
    );

    // Tell every supervisor BEFORE we exit, so nobody respawns the old build.
    writeJson(gatewayPaths.pendingUpdateFile, {
      fromVersion: SERVER_VERSION,
      version,
      installer: installerPath,
      apiPid: process.pid,
      requestedAt: state.lastAttemptAt,
      reason,
    } satisfies PendingUpdate);
    state.pending = true;

    const scriptPath = writeInstallScript(installerPath);
    const helper = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    helper.on('error', (err) => {
      console.error('[autoUpdate] installer helper could not start:', (err as Error).message);
      try {
        fs.rmSync(gatewayPaths.pendingUpdateFile, { force: true });
      } catch {
        /* ignore */
      }
    });
    helper.unref();

    console.log('[autoUpdate] helper launched - shutting the API down so the installer can run.');
    state.phase = 'installing';
    persist();

    // Hand over. main.ts performs the graceful close and exits.
    onShutdown(`auto-update to v${version}`);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[autoUpdate] failed to install v${version}: ${message}`);
    state.phase = 'failed';
    state.error = message;
    state.pending = false;
    persist();
    try {
      fs.rmSync(gatewayPaths.pendingUpdateFile, { force: true });
    } catch {
      /* ignore */
    }
    return false;
  } finally {
    if (state.phase !== 'installing') inFlight = false;
  }
}

/** Operator-initiated retry that ignores the cooldown and attempt ceiling. */
export async function forceServerAutoUpdate(
  opts: Omit<TriggerAutoUpdateOptions, 'reason'>,
  onShutdown: (reason: string) => void,
): Promise<boolean> {
  state.attempts = 0;
  state.phase = 'idle';
  return runServerAutoUpdate({ ...opts, reason: 'manual' }, onShutdown);
}

/** True when a self-update in the first minute after boot should be deferred. */
export function insideStartupGrace(): boolean {
  return STARTUP_GRACE_MS > 0 && process.uptime() * 1000 < STARTUP_GRACE_MS;
}
