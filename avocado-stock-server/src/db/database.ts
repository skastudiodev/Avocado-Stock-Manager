// ============================================================================
// Database bootstrap: opens the SQLite file, applies schema, exposes typed
// helpers used by the business-logic modules. Pure Node/TS (no Electron).
// ============================================================================

import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
// sync.ts also imports getDb() from this module. That cycle is safe: this
// module runs no top-level code that touches the bus, and sync.ts's use of
// getDb() happens only inside functions, after both modules are initialised.
import { bumpDataVersion, recordChange, usernameOf, type ChangeKind } from '../services/sync.js';
import { NotFoundError, StaleEditError } from '../services/errors.js';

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
 * Modern Trade v3 migration: PO → Receiving → GRN reconciliation.
 *
 * Older databases carry `mt_purchase_orders.status CHECK (DISPATCHED|RECEIVED)`
 * and an `inventory.pack_type CHECK` without the MIX pack buckets. SQLite cannot
 * relax a CHECK, so both tables are rebuilt in place (create-new → copy → swap)
 * whenever the stored DDL is missing the new labels. Existing data is preserved
 * verbatim; only the stage labels move:
 *   DISPATCHED (never GRN'd) → DISPATCHED  ("awaiting Receiving")
 *   RECEIVED   (old GRN)     → RECEIVED    ("awaiting GRN reconciliation")
 *
 * Also adds: party_branches (Modern Trade multi-branch), parties.parent_party_id,
 * mt_po_grn_differences, and the inventory pack columns used for MIX stock held
 * in boxes/crates. Idempotent — safe to run on every startup.
 */
function migrateModernTradeV3(db: Db): void {
  const invDdl = get<{ sql: string }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inventory'`,
  )?.sql ?? '';

  if (!invDdl.includes('MIX_BOX')) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(`
        CREATE TABLE inventory_v3 (
          id                   INTEGER PRIMARY KEY AUTOINCREMENT,
          brand_id             INTEGER NOT NULL REFERENCES brands(id),
          container_id         INTEGER NOT NULL REFERENCES containers(id),
          branch_id            INTEGER NOT NULL REFERENCES branches(id),
          storage_location_id  INTEGER NOT NULL REFERENCES storage_locations(id),
          count_code           TEXT NOT NULL REFERENCES count_sizes(code),
          pack_type            TEXT NOT NULL CHECK (pack_type IN
                                 ('BOX_4KG','CRATE_10KG','LOOSE_KG','REPACK_MIX','MIX_BOX','MIX_CRATE')),
          qty_pcs              INTEGER NOT NULL DEFAULT 0 CHECK (qty_pcs >= 0),
          qty_packs            REAL NOT NULL DEFAULT 0 CHECK (qty_packs >= 0),
          pcs_per_pack         INTEGER CHECK (pcs_per_pack IS NULL OR pcs_per_pack > 0),
          status               TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXHAUSTED')),
          updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (container_id, branch_id, storage_location_id, count_code, pack_type)
        )
      `);
      db.exec(`
        INSERT INTO inventory_v3
          (id, brand_id, container_id, branch_id, storage_location_id, count_code,
           pack_type, qty_pcs, qty_packs, pcs_per_pack, status, updated_at)
        SELECT id, brand_id, container_id, branch_id, storage_location_id, count_code,
               pack_type, qty_pcs, 0,
               CASE
                 WHEN pack_type = 'BOX_4KG'   THEN NULLIF(CAST(count_code AS INTEGER), 0)
                 WHEN pack_type = 'CRATE_10KG' THEN CASE
                   WHEN CAST(count_code AS INTEGER) > 0 THEN CAST(count_code AS INTEGER) * 2.5 ELSE NULL END
                 ELSE NULL
               END,
               status, updated_at
        FROM inventory
      `);
      db.exec(`DROP TABLE inventory`);
      db.exec(`ALTER TABLE inventory_v3 RENAME TO inventory`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_inventory_branch ON inventory(branch_id, qty_pcs)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_inventory_container ON inventory(container_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_inventory_brand ON inventory(brand_id)`);
      db.exec('COMMIT');
      console.log('[DB] inventory rebuilt for MIX box/crate stock');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      console.error('[DB] inventory v3 rebuild failed:', (err as Error)?.message);
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  const poDdl = get<{ sql: string }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mt_purchase_orders'`,
  )?.sql ?? '';

  if (!poDdl.includes('GRN_PENDING')) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(`
        CREATE TABLE mt_purchase_orders_v3 (
          id                    INTEGER PRIMARY KEY AUTOINCREMENT,
          po_number             TEXT NOT NULL UNIQUE COLLATE NOCASE,
          invoice_number        TEXT,
          party_id              INTEGER NOT NULL REFERENCES parties(id),
          container_id          INTEGER NOT NULL REFERENCES containers(id),
          brand_id              INTEGER NOT NULL REFERENCES brands(id),
          branch_id             INTEGER NOT NULL REFERENCES branches(id),
          storage_location_id   INTEGER NOT NULL REFERENCES storage_locations(id),
          count_code            TEXT NOT NULL REFERENCES count_sizes(code),
          dispatched_pcs        INTEGER NOT NULL,
          received_pcs          INTEGER NOT NULL DEFAULT 0,
          qc_loss_pcs           INTEGER NOT NULL DEFAULT 0,
          returned_pcs          INTEGER NOT NULL DEFAULT 0,
          grn_number            TEXT,
          grn_received_pcs      INTEGER,
          grn_qc_loss_pcs       INTEGER,
          grn_returned_pcs      INTEGER,
          grn_date              TEXT,
          grn_recorded_at       TEXT,
          grn_recorded_by       INTEGER REFERENCES users(id),
          grn_reconciled_at     TEXT,
          grn_reconciled_by     INTEGER REFERENCES users(id),
          status                TEXT NOT NULL DEFAULT 'DISPATCHED'
                                CHECK (status IN ('DISPATCHED','RECEIVED','GRN_PENDING','RECONCILED')),
          created_at            TEXT NOT NULL DEFAULT (datetime('now')),
          received_at           TEXT,
          created_by_user_id    INTEGER REFERENCES users(id),
          last_modified_at      TEXT,
          last_modified_by      INTEGER REFERENCES users(id),
          received_by_user_id   INTEGER REFERENCES users(id),
          received_modified_at  TEXT,
          received_modified_by  INTEGER REFERENCES users(id),
          voided_at             TEXT
        )
      `);
      // Legacy GRN figures become the Receiving record; the PO re-opens at the
      // GRN stage so the party's GRN is verified against them.
      db.exec(`
        INSERT INTO mt_purchase_orders_v3
          (id, po_number, invoice_number, party_id, container_id, brand_id, branch_id,
           storage_location_id, count_code, dispatched_pcs, received_pcs, qc_loss_pcs,
           returned_pcs, status, created_at, received_at, created_by_user_id,
           last_modified_at, last_modified_by, received_by_user_id,
           received_modified_at, received_modified_by, voided_at)
        SELECT id, po_number, invoice_number, party_id, container_id, brand_id, branch_id,
               storage_location_id, count_code, dispatched_pcs, received_pcs, qc_loss_pcs,
               returned_pcs, status, created_at, received_at, created_by_user_id,
               last_modified_at, last_modified_by, received_by_user_id,
               received_modified_at, received_modified_by, voided_at
        FROM mt_purchase_orders
      `);
      db.exec(`DROP TABLE mt_purchase_orders`);
      db.exec(`ALTER TABLE mt_purchase_orders_v3 RENAME TO mt_purchase_orders`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_po_status ON mt_purchase_orders(status)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_po_container ON mt_purchase_orders(container_id)`);
      db.exec('COMMIT');
      console.log('[DB] mt_purchase_orders rebuilt for the PO → Receiving → GRN workflow');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      console.error('[DB] mt_purchase_orders v3 rebuild failed:', (err as Error)?.message);
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS party_branches (
      party_id  INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      PRIMARY KEY (party_id, branch_id)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS mt_po_grn_differences (
      po_id          INTEGER NOT NULL REFERENCES mt_purchase_orders(id) ON DELETE CASCADE,
      component      TEXT NOT NULL CHECK (component IN ('ACCEPTED','QC','RETURNED')),
      receiving_pcs  INTEGER NOT NULL,
      grn_pcs        INTEGER NOT NULL,
      difference_pcs INTEGER NOT NULL,
      resolution     TEXT CHECK (resolution IN ('ACCEPTED','WASTAGE')),
      resolved_at    TEXT,
      resolved_by    INTEGER REFERENCES users(id),
      PRIMARY KEY (po_id, component)
    )
  `);

  const partyCols = new Set(
    db.prepare(`PRAGMA table_info(parties)`).all().map((c: any) => c.name),
  );
  if (!partyCols.has('parent_party_id')) {
    db.exec(`ALTER TABLE parties ADD COLUMN parent_party_id INTEGER REFERENCES parties(id)`);
  }

  // Backfill explicit party↔branch links from the data already recorded
  // (default branch, last used branch and every dispatch/sale origin).
  try {
    db.exec(`
      INSERT OR IGNORE INTO party_branches (party_id, branch_id)
      SELECT id, default_branch_id FROM parties WHERE default_branch_id IS NOT NULL
    `);
    db.exec(`
      INSERT OR IGNORE INTO party_branches (party_id, branch_id)
      SELECT id, last_branch_id FROM parties WHERE last_branch_id IS NOT NULL
    `);
    db.exec(`
      INSERT OR IGNORE INTO party_branches (party_id, branch_id)
      SELECT m.party_id, m.from_branch_id
        FROM stock_movements m
       WHERE m.party_id IS NOT NULL AND m.from_branch_id IS NOT NULL
    `);
    db.exec(`
      INSERT OR IGNORE INTO party_branches (party_id, branch_id)
      SELECT po.party_id, po.branch_id FROM mt_purchase_orders po
    `);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[DB] party_branches backfill skipped:', (err as Error)?.message);
  }

  // Box/crate lots get their exact pack balance backfilled from pcs + count.
  try {
    db.exec(`
      UPDATE inventory
         SET qty_packs = CASE
               WHEN pack_type = 'BOX_4KG' AND CAST(count_code AS INTEGER) > 0
                 THEN qty_pcs * 1.0 / CAST(count_code AS INTEGER)
               WHEN pack_type = 'CRATE_10KG' AND CAST(count_code AS INTEGER) > 0
                 THEN qty_pcs * 2.0 / (CAST(count_code AS INTEGER) * 5)
               ELSE 0
             END
       WHERE qty_packs = 0 AND qty_pcs > 0 AND count_code <> 'MIX'
    `);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[DB] inventory qty_packs backfill skipped:', (err as Error)?.message);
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
  // Insurance, not the main mechanism: transact() takes a write lock up front
  // so our own requests queue in-order. But a second reader process (a backup
  // script, sqlite3 CLI during support) can hold a lock briefly, and without a
  // busy timeout that shows up to an operator as a mysterious failure.
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');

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
  // Modern Trade workflow v3: PO → Receiving → GRN reconciliation + MIX packs.
  migrateModernTradeV3(db);
  const migratedTnCols = new Set(
    db.prepare(`PRAGMA table_info(transfer_notes)`).all().map((c: any) => c.name),
  );
  if (!migratedTnCols.has('received_movement_date')) {
    db.exec(`ALTER TABLE transfer_notes ADD COLUMN received_movement_date TEXT`);
  }

  // row_version: optimistic concurrency for the records two operators can
  // open at the same time. Without it a PATCH is silent last-write-wins; with
  // it a stale edit fails with 409 and the client reloads instead of
  // quietly discarding the other user's change.
  addRowVersion(db, 'sale_records');
  addRowVersion(db, 'wastage_records');
  addRowVersion(db, 'mt_purchase_orders');
  addRowVersion(db, 'transfer_notes');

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

/**
 * Run fn inside an IMMEDIATE transaction (write lock up front).
 *
 * Two things happen around every committed write, and both matter for a
 * multi-user install:
 *
 *   1. `data_version` is bumped INSIDE the transaction, together with the
 *      data. Version and rows therefore commit atomically — a client can never
 *      observe a version whose rows were rolled back, and two writes can never
 *      publish the same version.
 *   2. Only after a successful COMMIT do we announce the change on the live
 *      sync bus (SSE + the /api/changes history). Announcing before commit
 *      would tell other operators about a change that never happened.
 *
 * Rolled-back writes bump nothing and announce nothing.
 */
export function transact<T>(fn: () => T, meta?: { kind: ChangeKind; summary: string; actor?: string | null }): T {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    const version = bumpDataVersion();
    d.exec('COMMIT');
    recordChange({
      version,
      kind: meta?.kind ?? 'stock',
      summary: meta?.summary ?? 'Data changed',
      actor: meta?.actor ?? null,
      at: new Date().toISOString(),
    });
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

/**
 * transact() with a human-readable activity line, resolved from the acting
 * user. Keeps ledger call sites to one line:
 *   return mutate(userId, 'sale', 'Sale booked', () => { ... })
 */
export function mutate<T>(
  userId: number | null | undefined,
  kind: ChangeKind,
  summary: string,
  fn: () => T,
): T {
  return transact(fn, { kind, summary, actor: usernameOf(userId) });
}

/**
 * Add the row_version column to a table if it is missing, and seed existing
 * rows at 1. Plain ALTER is enough here (no CHECK to relax), so this is safe
 * to call on every startup.
 *
 * Table names are internal constants, never user input.
 */
function addRowVersion(db: Db, table: string): void {
  const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c: any) => c.name));
  if (!cols.has('row_version')) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN row_version INTEGER NOT NULL DEFAULT 1`);
  }
}

/**
 * Guard an edit against a concurrent change, then bump the row's version.
 *
 * The client sends the `rev` it loaded. If another user has already saved the
 * same record, the version no longer matches and we throw StaleEditError (409)
 * carrying the CURRENT version, so the client can re-fetch and re-apply instead
 * of silently throwing the other operator's work away.
 *
 * Must be called inside transact(): the read-and-bump has to be atomic.
 */
export function bumpRowVersion(
  table: 'sale_records' | 'wastage_records' | 'mt_purchase_orders' | 'transfer_notes',
  id: string | number,
  expectedRev: number | null | undefined,
  label: string,
): number {
  const row = get<{ row_version: number }>(`SELECT row_version FROM ${table} WHERE id = $id`, { id });
  if (!row) throw new NotFoundError(`${label} not found — it may have been deleted by another user.`);
  if (expectedRev != null && expectedRev !== row.row_version) {
    throw new StaleEditError(label, expectedRev, row.row_version);
  }
  const next = row.row_version + 1;
  run(`UPDATE ${table} SET row_version = $next WHERE id = $id`, { next, id });
  return next;
}

/**
 * Null out every column in the database that has a foreign key to users(id),
 * for one specific user.
 *
 * This is what makes DELETE /api/users/:id/hard actually work. The previous
 * version listed a handful of columns by hand and missed transfer_notes
 * (created_by_user_id / completed_by_user_id / resolved_by_user_id),
 * mt_purchase_orders (grn_recorded_by / grn_reconciled_by / ...),
 * import_receipts, transfer_note_photos and inventory_correction_audit — so
 * deleting any operator who had touched a PO or a transfer note failed with
 * "FOREIGN KEY constraint failed".
 *
 * Rather than keep a hand-maintained list, we read the foreign keys straight
 * out of the schema. Any table that later gains an audit column pointing at
 * users is covered automatically, and the audit history itself is preserved
 * (the column becomes NULL, meaning "a user who has since been deleted").
 *
 * Must run inside a transaction. Returns how many columns were cleared.
 */
export function clearUserAuditReferences(database: Db, userId: number): number {
  const tables = all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );

  let cleared = 0;
  for (const { name: table } of tables) {
    const fks = database.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
      table: string;
      from: string;
    }>;
    for (const fk of fks) {
      if (fk.table !== 'users') continue;
      // A hard delete must not cascade away business records — clear the
      // reference instead, then let the users row go.
      const result = database
        .prepare(`UPDATE ${table} SET ${fk.from} = NULL WHERE ${fk.from} = ?`)
        .run(userId);
      if (result.changes > 0) cleared++;
    }
  }
  return cleared;
}

/** Escape LIKE wildcards in user search input. */
export function likeParam(term: string): string {
  const escaped = term.replace(/[%_]/g, (m) => '\\' + m);
  return `%${escaped}%`;
}