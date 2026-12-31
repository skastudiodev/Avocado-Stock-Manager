// ============================================================================
// paths — resolves the gateway layout.
//
// Two roots matter and they must never be confused:
//
//   appRoot  the INSTALLED CODE (read-only at runtime)
//            dev      -> avocado-stock-server/
//            installed-> C:\Program Files\Avocado Stock Server\
//
//   dataDir  the MUTABLE DATA (db, backups, logs, gateway.env, state)
//            Windows -> %ProgramData%\avocado-stock
//            Linux   -> $HOME/avocado-data   (matches install-linux.sh)
//            override-> AVOCADO_HOME=<dir>
//
// dataDir lives outside appRoot on purpose:
//   * the optional Windows service starts BEFORE anyone logs on, so it cannot
//     read %USERPROFILE%;
//   * reinstalling / updating the app must never touch a live database.
//
// Legacy compatibility: install-windows.ps1 historically put everything in
// %USERPROFILE%\avocado-data. When that folder holds a database and the new
// ProgramData folder does not, the data is COPIED forward (never moved, never
// deleted) so an existing business keeps its stock history across the upgrade.
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Package names that identify "our own" package.json while walking up. */
export const SERVER_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  'avocado-stock-server',
  'avocado-stock-manager',
]);

export interface GatewayPaths {
  /** Folder containing the running server code (and its package.json). */
  appRoot: string;
  /** The folder the gateway installer unpacked: parent of api/ and runtime/. */
  installRoot: string;
  /** Mutable data folder: sqlite file, backups/, logs/, gateway.env, state. */
  dataDir: string;
  backupDir: string;
  logDir: string;
  /** updates/ — downloaded installers + the script that applies them. */
  updateDir: string;
  /** update.pending.json — "an installer is running right now" marker. */
  pendingUpdateFile: string;
  /** update.state.json — durable history of auto-update attempts. */
  updateStateFile: string;
  /** gateway.env — operator-editable config that survives reinstalls. */
  envFile: string;
  /** gateway.state.json — pid/port/startedAt, used as the single-instance lock. */
  stateFile: string;
  /** Full path to the package.json that owns this install. */
  packageFile: string;
  /** The pre-gateway per-user data folder, for migration reporting. */
  legacyDataDir: string;
  /** True when data was copied forward from legacyDataDir during this boot. */
  migratedFrom: string | null;
}

// ---------------------------------------------------------------------------
// appRoot
// ---------------------------------------------------------------------------
/**
 * Walk up from this module looking for our own package.json.
 * Works from src/ (tsx) and from dist/ (compiled), dev and installed.
 */
function findAppRoot(): { appRoot: string; packageFile: string } {
  for (let up = 0; up <= 8; up++) {
    const candidate = path.resolve(HERE, '..'.repeat(up), 'package.json');
    if (!fs.existsSync(candidate)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: string };
      if (typeof pkg.name === 'string' && SERVER_PACKAGE_NAMES.has(pkg.name)) {
        return { appRoot: path.dirname(candidate), packageFile: candidate };
      }
    } catch {
      /* keep walking */
    }
  }
  // No recognisable package.json: fall back to the folder above this module
  // (src/ or dist/) so paths stay stable rather than throwing at startup.
  const fallback = path.resolve(HERE, '..');
  return { appRoot: fallback, packageFile: path.join(fallback, 'package.json') };
}

// ---------------------------------------------------------------------------
// dataDir
// ---------------------------------------------------------------------------
function winLegacyDataDir(): string {
  return path.join(process.env.USERPROFILE || os.homedir(), 'avocado-data');
}

function winProgramDataDir(): string {
  const base = process.env.ProgramData || process.env.ALLUSERSPROFILE || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'avocado-stock');
}

function posixDataDir(): string {
  // install-linux.sh has always used ~/avocado-data; systemd units set
  // AVOCADO_HOME=/var/lib/avocado-stock for service mode.
  return path.join(process.env.HOME || os.homedir(), 'avocado-data');
}

function hasDatabase(dir: string): boolean {
  if (!dir) return false;
  try {
    return fs.readdirSync(dir).some((n) => n.endsWith('.db'));
  } catch {
    return false;
  }
}

function resolveDataDir(appRoot: string): { dataDir: string; legacyDataDir: string } {
  const override = process.env.AVOCADO_HOME?.trim();
  if (override) {
    const dir = path.resolve(override);
    return { dataDir: dir, legacyDataDir: dir };
  }

  if (process.platform === 'win32') {
    const programData = winProgramDataDir();
    const legacy = winLegacyDataDir();

    // Upgrade rule: if the legacy per-user folder still holds the database and
    // ProgramData is empty, keep using the legacy folder for this boot and let
    // migrateLegacyData() copy it forward. This never orphans an existing DB.
    if (legacy !== programData && hasDatabase(legacy) && !hasDatabase(programData)) {
      return { dataDir: legacy, legacyDataDir: legacy };
    }
    return { dataDir: programData, legacyDataDir: legacy };
  }

  const dir = posixDataDir();
  // A data folder inside the install tree is what config.ts used to default to
  // ('./data/avocado-stock.db'); treat that as legacy so nothing is orphaned.
  return { dataDir: dir, legacyDataDir: path.join(appRoot, 'data') };
}

// ---------------------------------------------------------------------------
// copy-forward migration
// ---------------------------------------------------------------------------
function copyIfMissing(fromFile: string, toFile: string): boolean {
  if (!fs.existsSync(fromFile) || fs.existsSync(toFile)) return false;
  fs.mkdirSync(path.dirname(toFile), { recursive: true });
  fs.copyFileSync(fromFile, toFile);
  return true;
}

/**
 * Non-destructive migration from the legacy folder into dataDir.
 * Only runs when dataDir has no .db of its own. The legacy files stay put.
 */
function migrateLegacyData(dataDir: string, legacyDataDir: string): string | null {
  try {
    if (!legacyDataDir || legacyDataDir === dataDir) return null;
    if (!hasDatabase(legacyDataDir)) return null;
    if (hasDatabase(dataDir)) return null;

    let copied = 0;

    for (const entry of fs.readdirSync(legacyDataDir)) {
      const from = path.join(legacyDataDir, entry);
      if (!fs.statSync(from).isFile()) continue;
      // Copy the primary db only: -wal/-shm must never be copied out from under
      // a running server, and SQLite rebuilds them.
      if (!entry.endsWith('.db')) continue;
      if (copyIfMissing(from, path.join(dataDir, entry))) copied++;
    }

    const legacyBackups = path.join(legacyDataDir, 'backups');
    if (fs.existsSync(legacyBackups)) {
      for (const entry of fs.readdirSync(legacyBackups)) {
        const from = path.join(legacyBackups, entry);
        if (fs.statSync(from).isFile() && copyIfMissing(from, path.join(dataDir, 'backups', entry))) copied++;
      }
    }

    if (copied > 0) {
      fs.writeFileSync(
        path.join(dataDir, 'MIGRATED-FROM.txt'),
        `Copied forward from ${legacyDataDir} on ${new Date().toISOString()}\n` +
          `Original files were left in place and are safe to delete once you have\n` +
          `confirmed the server and backups are healthy.\n`,
        'utf8',
      );
    }

    return legacyDataDir;
  } catch (err) {
    // Migration must never block startup.
    console.warn('[paths] legacy data migration skipped:', (err as Error)?.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// gateway.env loader (used by config.ts)
// ---------------------------------------------------------------------------
/**
 * Apply KEY=VALUE lines from a file without overriding anything already in
 * process.env. `protectedKeys` are the real environment the process was
 * launched with and always win over file values.
 */
export function applyEnvFile(file: string, protectedKeys: ReadonlySet<string>): number {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return 0;
  }

  let applied = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (!key) continue;

    // Strip matching surrounding quotes.
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }

    if (protectedKeys.has(key) || key in process.env) continue;
    process.env[key] = value;
    applied++;
  }
  return applied;
}

// ---------------------------------------------------------------------------
// state file (single-instance lock + gateway diagnostics)
// ---------------------------------------------------------------------------
export interface GatewayState {
  pid: number;
  port: number;
  host: string;
  version: string;
  startedAt: string;
  dataDir: string;
  mode: 'gateway' | 'service' | 'script';
}

export function readGatewayState(stateFile: string): GatewayState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as GatewayState;
    return typeof parsed?.pid === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeGatewayState(stateFile: string, state: GatewayState): void {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('[paths] could not write gateway state:', (err as Error)?.message);
  }
}

export function clearGatewayState(stateFile: string, pid: number): void {
  const existing = readGatewayState(stateFile);
  // Only clear our own lock, never one belonging to a live sibling process.
  if (!existing || existing.pid !== pid) return;
  try {
    fs.rmSync(stateFile, { force: true });
  } catch {
    /* nothing to do */
  }
}

/** Is the PID recorded in the state file still alive? */
export function statePidAlive(state: GatewayState | null): boolean {
  if (!state) return false;
  try {
    process.kill(state.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// the resolved layout
// ---------------------------------------------------------------------------
function build(): GatewayPaths {
  const { appRoot, packageFile } = findAppRoot();
  const { dataDir, legacyDataDir } = resolveDataDir(appRoot);

  const paths: GatewayPaths = {
    appRoot,
    // Installed layout is <root>\api\dist\main.js, so the installer root is the
    // folder above api/. In development (tsx from src/) that resolves to the
    // repository folder, which simply has no runtime/ or tray/ next to it.
    installRoot: path.dirname(appRoot),
    dataDir,
    backupDir: path.join(dataDir, 'backups'),
    logDir: path.join(dataDir, 'logs'),
    updateDir: path.join(dataDir, 'updates'),
    pendingUpdateFile: path.join(dataDir, 'update.pending.json'),
    updateStateFile: path.join(dataDir, 'update.state.json'),
    envFile: path.join(dataDir, 'gateway.env'),
    stateFile: path.join(dataDir, 'gateway.state.json'),
    packageFile,
    legacyDataDir,
    migratedFrom: null,
  };

  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.backupDir, { recursive: true });
  fs.mkdirSync(paths.logDir, { recursive: true });
  fs.mkdirSync(paths.updateDir, { recursive: true });

  paths.migratedFrom = migrateLegacyData(paths.dataDir, paths.legacyDataDir);

  return paths;
}

/** The gateway layout for this process. Resolved once, at import. */
export const gatewayPaths: GatewayPaths = build();
