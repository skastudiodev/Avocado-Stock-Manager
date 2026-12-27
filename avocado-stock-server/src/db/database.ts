// ============================================================================
// Database bootstrap: opens the SQLite file, applies schema, exposes typed
// helpers used by the business-logic modules. Pure Node/TS (no Electron).
// ============================================================================

import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';

export type Db = Database.Database;

let db: Db | null = null;
let dbFilePath = '';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Resolve the folder that holds the DB + backups. */
function resolveDataDir(dbPath: string): string {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getDbFilePath(): string {
  return dbFilePath;
}

export function getDataDir(): string {
  return path.dirname(dbFilePath);
}

/**
 * Locate schema.sql.
 *
 * tsc does not copy non-TS assets, so the compiled layout is
 *   dist/db/*.js  +  dist/db/schema.sql   (the latter only because
 *   scripts/copy-assets.mjs put it there). Probing a few candidates keeps the
 *   server startable whether it runs from src/ through tsx, from dist/, or from
 *   an installed gateway folder — and produces a clear error instead of an
 *   ENOENT stack if the packaging step was skipped.
 */
function findSchemaFile(): string {
  const candidates = [
    path.join(__dirname, 'schema.sql'), // tsx: src/db | compiled: dist/db
    path.join(__dirname, '..', 'src', 'db', 'schema.sql'), // dist -> src
    path.resolve(process.cwd(), 'src', 'db', 'schema.sql'), // cwd == server root
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `[DB] schema.sql not found (looked in: ${candidates.join(', ')}). ` +
      'Run "npm run build:api" so scripts/copy-assets.mjs copies schema.sql next to the compiled modules.',
  );
}

/**
 * Transfer-note workflow v2 migration.
 *
 * Older databases carry `status CHECK (PENDING|COMPLETED|DISCREPANCY)`. SQLite
 * cannot relax a CHECK, so the notes table is rebuilt in place (create-new →
 * copy with status mapping → swap) whenever the stored DDL still lacks the
 * 'IN_TRANSIT' label. Legacy labels are mapped:
 *   PENDING     → IN_TRANSIT  (nothing confirmed yet)
 *   DISCREPANCY → ON_HOLD     (received short: difference still in transit)
 *   COMPLETED   → CLOSED when a shortfall was left behind, else COMPLETED
 *
 * Idempotent: runs once per database.
 */
function migrateTransferNotesV2(db: Db): void {
  const ddl = get<{ sql: string }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transfer_notes'`,
  )?.sql ?? '';

  const needsRebuild = !ddl.includes('IN_TRANSIT');

  if (needsRebuild) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN IMMEDIATE');

      db.exec(`
        CREATE TABLE transfer_notes_v2 (
          id                    INTEGER PRIMARY KEY AUTOINCREMENT,
          note_no               TEXT NOT NULL UNIQUE COLLATE NOCASE,
          from_branch_id        INTEGER NOT NULL REFERENCES branches(id),
          from_storage_id       INTEGER NOT NULL REFERENCES storage_locations(id),
          to_branch_id          INTEGER NOT NULL REFERENCES branches(id),
          to_storage_id         INTEGER NOT NULL REFERENCES storage_locations(id),
          movement_date         TEXT NOT NULL,
          notes                 TEXT,
          vehicle_no            TEXT,
          driver_name           TEXT,
          receiver_name         TEXT,
          status                TEXT NOT NULL DEFAULT 'IN_TRANSIT'
                                CHECK (status IN ('IN_TRANSIT','ON_HOLD','COMPLETED','CLOSED','CANCELLED')),
          created_at            TEXT NOT NULL DEFAULT (datetime('now')),
          created_by_user_id    INTEGER REFERENCES users(id),
          completed_at          TEXT,
          completed_by_user_id  INTEGER REFERENCES users(id),
          received_by_name      TEXT,
          received_at           TEXT,
          received_movement_date TEXT,
          received_notes        TEXT,
          all_ok                INTEGER NOT NULL DEFAULT 0 CHECK (all_ok IN (0,1)),
          hold_pcs              INTEGER NOT NULL DEFAULT 0,
          resolved_at           TEXT,
          resolved_by_user_id   INTEGER REFERENCES users(id),
          cancel_reason         TEXT,
          voided_at             TEXT
        )
      `);

      // Copy legacy rows, mapping the old status labels onto the new lifecycle.
      db.exec(`
        INSERT INTO transfer_notes_v2
          (id, note_no, from_branch_id, from_storage_id, to_branch_id, to_storage_id,
           movement_date, notes, vehicle_no, driver_name, receiver_name, status,
           created_at, created_by_user_id, completed_at, completed_by_user_id,
           received_by_name, received_at, received_movement_date)
        SELECT
          id, note_no, from_branch_id, from_storage_id, to_branch_id, to_storage_id,
          movement_date, notes, vehicle_no, driver_name, receiver_name,
          CASE
            WHEN status = 'COMPLETED' THEN
              CASE WHEN EXISTS (
                SELECT 1 FROM transfer_note_lines tnl
                 WHERE tnl.note_id = transfer_notes.id
                   AND IFNULL(tnl.received_pcs, 0) < tnl.sent_pcs
              ) THEN 'CLOSED' ELSE 'COMPLETED' END
            WHEN status = 'DISCREPANCY' THEN 'ON_HOLD'
            ELSE 'IN_TRANSIT'
          END,
          created_at, created_by_user_id, completed_at, completed_by_user_id,
          received_by_name, received_at, substr(received_at, 1, 10)
        FROM transfer_notes
      `);

      db.exec(`DROP TABLE transfer_notes`);
      db.exec(`ALTER TABLE transfer_notes_v2 RENAME TO transfer_notes`);

      db.exec(`CREATE INDEX IF NOT EXISTS idx_tn_status ON transfer_notes(status)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_tn_date ON transfer_notes(movement_date)`);

      db.exec('COMMIT');
      console.log('[DB] transfer_notes rebuilt for the in-transit / on-hold workflow');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      console.error('[DB] transfer_notes v2 rebuild failed:', (err as Error)?.message);
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  // Line-level hold + settlement columns (transfer_note_lines has no CHECK to relax,
  // so plain ALTERs are enough here).
  const tnlCols = new Set(
    db.prepare(`PRAGMA table_info(transfer_note_lines)`).all().map((c: any) => c.name),
  );
  if (!tnlCols.has('hold_pcs')) {
    db.exec(`ALTER TABLE transfer_note_lines ADD COLUMN hold_pcs INTEGER NOT NULL DEFAULT 0`);
  }
  if (!tnlCols.has('returned_pcs')) {
    db.exec(`ALTER TABLE transfer_note_lines ADD COLUMN returned_pcs INTEGER NOT NULL DEFAULT 0`);
  }
  if (!tnlCols.has('damaged_pcs')) {
    db.exec(`ALTER TABLE transfer_note_lines ADD COLUMN damaged_pcs INTEGER NOT NULL DEFAULT 0`);
  }
  if (!tnlCols.has('settled_at')) {
    db.exec(`ALTER TABLE transfer_note_lines ADD COLUMN settled_at TEXT`);
  }
  if (!tnlCols.has('settlement_notes')) {
    db.exec(`ALTER TABLE transfer_note_lines ADD COLUMN settlement_notes TEXT`);
  }
  // Pre-settlement-column builds recorded a single disposition per line. That model
  // always settled the whole shortfall, so fold it into the settlement quantities.
  if (tnlCols.has('disposition')) {
    try {
      db.exec(
        `UPDATE transfer_note_lines
            SET returned_pcs = CASE WHEN disposition = 'RETURNED_TO_ORIGIN'
                                    THEN sent_pcs - IFNULL(received_pcs, 0) ELSE 0 END,
                damaged_pcs  = CASE WHEN disposition = 'DAMAGE_IN_TRANSIT'
                                    THEN sent_pcs - IFNULL(received_pcs, 0) ELSE 0 END,
                hold_pcs     = CASE WHEN disposition IS NOT NULL THEN 0 ELSE hold_pcs END,
                settled_at   = disposition_at,
                settlement_notes = disposition_notes
          WHERE disposition IS NOT NULL`,
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[DB] transfer disposition backfill skipped:', (err as Error)?.message);
    }
  }

  // Backfill the unsettled "in transit" quantity for confirmed-but-unresolved notes.
  try {
    db.exec(
      `UPDATE transfer_note_lines
          SET hold_pcs = sent_pcs - IFNULL(received_pcs, 0)
        WHERE received_pcs IS NOT NULL
          AND hold_pcs = 0 AND returned_pcs = 0 AND damaged_pcs = 0`,
    );
    db.exec(
      `UPDATE transfer_notes
          SET hold_pcs = (SELECT IFNULL(SUM(tnl.hold_pcs), 0)
                            FROM transfer_note_lines tnl
                           WHERE tnl.note_id = transfer_notes.id)
        WHERE status IN ('IN_TRANSIT','ON_HOLD')`,
    );
    // A confirmed note with a shortfall is on hold; one with nothing short keeps its status.
    db.exec(
      `UPDATE transfer_notes
          SET status = CASE WHEN hold_pcs > 0 THEN 'ON_HOLD' ELSE status END
        WHERE status = 'IN_TRANSIT'
          AND received_at IS NOT NULL`,
    );
  } catch (err) {
    // Never block startup on the backfill.
    // eslint-disable-next-line no-console
    console.warn('[DB] transfer-note hold backfill skipped:', (err as Error)?.message);
  }
}

/**
 * Open (and if needed create) the database.
 * @param dbPath Full path to the SQLite file (from config)
 */
export function openDatabase(dbPath: string): Db {
  if (db) return db;

  dbFilePath = dbPath;
  const dir = resolveDataDir(dbPath);
  const schemaPath = findSchemaFile();

  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const schema = fs.readFileSync(schemaPath, 'utf8');
  db.exec(schema);
  console.log(`[DB] schema applied from ${schemaPath}`);

  // Live migrations for databases created before new columns existed.
  // Idempotent: each ALTER runs only when the column is missing.
  const poCols = new Set(
    db.prepare(`PRAGMA table_info(mt_purchase_orders)`).all().map((c: any) => c.name),
  );
  if (!poCols.has('invoice_number')) {
    db.exec(`ALTER TABLE mt_purchase_orders ADD COLUMN invoice_number TEXT`);
  }
  const poAuditColumns: Array<[string, string]> = [
    ['created_by_user_id', 'INTEGER REFERENCES users(id)'],
    ['last_modified_at', 'TEXT'],
    ['last_modified_by', 'INTEGER REFERENCES users(id)'],
    ['received_by_user_id', 'INTEGER REFERENCES users(id)'],
    ['received_modified_at', 'TEXT'],
    ['received_modified_by', 'INTEGER REFERENCES users(id)'],
    ['voided_at', 'TEXT'],
  ];
  for (const [name, definition] of poAuditColumns) {
    if (!poCols.has(name)) {
      db.exec(`ALTER TABLE mt_purchase_orders ADD COLUMN ${name} ${definition}`);
    }
  }

  const poLineCols = new Set(
    db.prepare(`PRAGMA table_info(mt_po_lines)`).all().map((c: any) => c.name),
  );
  if (!poLineCols.has('superseded_at')) {
    db.exec(`ALTER TABLE mt_po_lines ADD COLUMN superseded_at TEXT`);
  }

  const tnCols = new Set(
    db.prepare(`PRAGMA table_info(transfer_notes)`).all().map((c: any) => c.name),
  );
  if (!tnCols.has('vehicle_no')) {
    db.exec(`ALTER TABLE transfer_notes ADD COLUMN vehicle_no TEXT`);
  }
  if (!tnCols.has('driver_name')) {
    db.exec(`ALTER TABLE transfer_notes ADD COLUMN driver_name TEXT`);
  }
  if (!tnCols.has('receiver_name')) {
    db.exec(`ALTER TABLE transfer_notes ADD COLUMN receiver_name TEXT`);
  }
  // Transfer-note workflow v2: in-transit / on-hold lifecycle.
  migrateTransferNotesV2(db);
  const migratedTnCols = new Set(
    db.prepare(`PRAGMA table_info(transfer_notes)`).all().map((c: any) => c.name),
  );
  if (!migratedTnCols.has('received_movement_date')) {
    db.exec(`ALTER TABLE transfer_notes ADD COLUMN received_movement_date TEXT`);
  }

  const movCols = new Set(
    db.prepare(`PRAGMA table_info(stock_movements)`).all().map((c: any) => c.name),
  );
  if (!movCols.has('created_by_user_id')) {
    db.exec(`ALTER TABLE stock_movements ADD COLUMN created_by_user_id INTEGER REFERENCES users(id)`);
  }
  if (!movCols.has('invoice_number')) {
    db.exec(`ALTER TABLE stock_movements ADD COLUMN invoice_number TEXT`);
  }
  if (!movCols.has('txn_group')) {
    db.exec(`ALTER TABLE stock_movements ADD COLUMN txn_group TEXT`);
  }
  if (!movCols.has('voided_at')) {
    db.exec(`ALTER TABLE stock_movements ADD COLUMN voided_at TEXT`);
  }

  // Older import movements were not grouped. Treat each legacy row as a
  // correction-safe receipt so future edits never sweep in sibling receipts.
  db.exec(`
    INSERT OR IGNORE INTO import_receipts
      (id, container_id, branch_id, storage_location_id, movement_date,
       status, created_at, created_by_user_id)
    SELECT 'I-LEGACY-' || m.id, m.container_id, m.to_branch_id, m.to_storage_id,
           m.movement_date, 'ACTIVE', m.created_at, m.created_by_user_id
      FROM stock_movements m
     WHERE m.movement_type = 'IMPORT'
       AND m.txn_group IS NULL
       AND m.to_branch_id IS NOT NULL
       AND m.to_storage_id IS NOT NULL
  `);
  db.exec(`
    UPDATE stock_movements
       SET txn_group = 'I-LEGACY-' || id
     WHERE movement_type = 'IMPORT'
       AND txn_group IS NULL
       AND EXISTS (
         SELECT 1 FROM import_receipts r WHERE r.id = 'I-LEGACY-' || stock_movements.id
       )
  `);

  // One-time cleanup: 'Macadore' was wrongly seeded as an example brand in
  // earlier builds. Remove it from existing databases if unused.
  db.exec(
    `DELETE FROM brands
      WHERE name = 'Macadore'
        AND id NOT IN (SELECT DISTINCT brand_id FROM containers)`,
  );

  // One-time cleanup: earlier builds auto-seeded demo branches (MUM/DEL/BLR/HYD)
  // and their storage locations. These are operator data, not defaults, so we
  // strip them from existing databases. Each DELETE is guarded by NOT EXISTS so
  // anything real stock still references is left intact, and the whole block is
  // wrapped in try/catch so an FK surprise can never block server startup.
  try {
    const defaultBranchCodes = ['MUM', 'DEL', 'BLR', 'HYD'];
    const inList = defaultBranchCodes.map(() => '?').join(',');
    const params = defaultBranchCodes;

    // Drop demo storage locations first (child table), only when unused.
    db.prepare(
      `DELETE FROM storage_locations
        WHERE branch_id IN (SELECT id FROM branches WHERE code IN (${inList}))
          AND NOT EXISTS (SELECT 1 FROM inventory i WHERE i.storage_location_id = storage_locations.id)
          AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.from_storage_id = storage_locations.id OR m.to_storage_id = storage_locations.id)
          AND NOT EXISTS (SELECT 1 FROM mt_purchase_orders po WHERE po.storage_location_id = storage_locations.id)`,
    ).run(...params);

    // Drop demo branches, but only when nothing depends on them.
    db.prepare(
      `DELETE FROM branches
        WHERE code IN (${inList})
          AND NOT EXISTS (SELECT 1 FROM inventory i WHERE i.branch_id = branches.id)
          AND NOT EXISTS (
            SELECT 1 FROM stock_movements m
            WHERE m.from_branch_id = branches.id OR m.to_branch_id = branches.id
          )
          AND NOT EXISTS (SELECT 1 FROM mt_purchase_orders po WHERE po.branch_id = branches.id)`,
    ).run(...params);
  } catch (err) {
    // Never block startup on cleanup; log and continue.
    // eslint-disable-next-line no-console
    console.warn('[DB] demo branch/storage cleanup skipped:', (err as Error)?.message);
  }

  return db;
}

export function getDb(): Db {
  if (!db) throw new Error('Database not initialized — call openDatabase() first');
  return db;
}

export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
}

// ---------------------------------------------------------------------------
// Small typed helpers over better-sqlite3
// ---------------------------------------------------------------------------

export function all<T>(sql: string, params: Record<string, unknown> = {}): T[] {
  return getDb().prepare(sql).all(params) as T[];
}

export function get<T>(sql: string, params: Record<string, unknown> = {}): T | undefined {
  return getDb().prepare(sql).get(params) as T | undefined;
}

export function run(sql: string, params: Record<string, unknown> = {}): Database.RunResult {
  return getDb().prepare(sql).run(params);
}

/** Run fn inside an IMMEDIATE transaction (write lock up front). */
export function transact<T>(fn: () => T): T {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      d.exec('ROLLBACK');
    } catch {
      /* rollback on a dead txn is a no-op for our purposes */
    }
    throw err;
  }
}

/** Escape LIKE wildcards in user search input. */
export function likeParam(term: string): string {
  const escaped = term.replace(/[%_]/g, (m) => '\\' + m);
  return `%${escaped}%`;
}