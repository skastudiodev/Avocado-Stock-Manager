// ============================================================================
// Timestamped SQLite backups via the native backup API (safe during WAL).
// Backups land in <dataDir>/backups/avocado-stock-YYYYMMDD-HHmmss.db
// ============================================================================

import path from 'path';
import fs from 'fs';
import { config } from '../config.js';
import { getDb, getDataDir } from './database.js';

// Both installers write BACKUP_RETENTION_DAYS into .env, so the retention must
// come from config rather than a local constant that silently ignores it.
const KEEP = config.backupRetentionDays > 0 ? config.backupRetentionDays : 30;

export interface BackupInfo {
  file: string;
  name: string;
  size_bytes: number;
  created_at: string;
}

export function getBackupDir(): string {
  const dir = path.join(getDataDir(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Create a timestamped backup. `tag` is appended for context,
 * e.g. 'before-import', 'manual'. Returns the backup file name.
 */
export async function createBackup(tag = 'auto'): Promise<string> {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safeTag = tag.replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
  const name = `avocado-stock-${stamp}-${safeTag}.db`;
  const target = path.join(getBackupDir(), name);

  await getDb().backup(target);
  pruneBackups();
  return name;
}

/** Best-effort backup before destructive ops; failures should not block writes
 * in production, but we surface them in the result payload. */
export function createBackupSafe(tag: string): { ok: boolean; name?: string; error?: string } {
  try {
    const name = requireBackupSync(tag);
    return { ok: true, name };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Synchronous snapshot backup using VACUUM INTO — quick and transaction-safe.
 */
function requireBackupSync(tag: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safeTag = tag.replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
  const name = `avocado-stock-${stamp}-${safeTag}.db`;
  const target = path.join(getBackupDir(), name).replace(/'/g, "''");
  getDb().exec(`VACUUM INTO '${target}'`);
  pruneBackups();
  return name;
}

function pruneBackups(): void {
  const files = listBackups();
  if (files.length > KEEP) {
    for (const f of files.slice(KEEP)) {
      try {
        fs.unlinkSync(path.join(getBackupDir(), f.name));
      } catch {
        /* ignore */
      }
    }
  }
}

export function listBackups(): BackupInfo[] {
  const dir = getBackupDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('avocado-stock-') && f.endsWith('.db'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return {
        file: f,
        name: f,
        size_bytes: st.size,
        created_at: st.mtime.toISOString(),
      };
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1)); // newest first
}