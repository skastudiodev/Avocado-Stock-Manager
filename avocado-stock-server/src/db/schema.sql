-- ============================================================================
-- Avocado Stock Manager — SQLite schema (Server version)
-- Base accounting unit is ALWAYS pieces (pcs). inventory is a materialized
-- ledger: every mutation also appends a row to stock_movements (in a txn).
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Masters
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS brands (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS branches (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  code TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS storage_locations (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  name      TEXT NOT NULL,
  type      TEXT NOT NULL CHECK (type IN ('COLD_STORAGE','WAREHOUSE')),
  UNIQUE (branch_id, name)
);

CREATE TABLE IF NOT EXISTS count_sizes (
  code       TEXT PRIMARY KEY,             -- '10'..'38', custom, or 'MIX'
  is_mix     INTEGER NOT NULL DEFAULT 0 CHECK (is_mix IN (0,1)),
  sort_order INTEGER NOT NULL DEFAULT 100
);

CREATE TABLE IF NOT EXISTS parties (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL UNIQUE COLLATE NOCASE,
  channel           TEXT NOT NULL CHECK (channel IN ('MT','GT','TWO_NO')),
  default_branch_id INTEGER REFERENCES branches(id),
  last_branch_id    INTEGER REFERENCES branches(id),
  parent_party_id   INTEGER REFERENCES parties(id)
);

CREATE TABLE IF NOT EXISTS party_branches (
  party_id  INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  PRIMARY KEY (party_id, branch_id)
);

CREATE TABLE IF NOT EXISTS containers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  container_code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  brand_id       INTEGER NOT NULL REFERENCES brands(id),
  arrival_date   TEXT NOT NULL,            -- 'YYYY-MM-DD'
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------------------
-- Users & Auth
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,              -- bcrypt
  role          TEXT NOT NULL CHECK (role IN ('ADMIN','OPERATOR','VIEWER')),
  full_name     TEXT,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login    TEXT
);

-- Seed default admin (password = 'admin123' — change on first login!)
-- bcrypt hash for 'admin123' with cost 10
INSERT OR IGNORE INTO users (username, password_hash, role, full_name)
VALUES ('admin', '$2b$10$BP5yr5FLy55SosTDRl8rlOvOov6sjvV03AldNPG36NZ5lDIG6aXCm', 'ADMIN', 'System Administrator');

-- ---------------------------------------------------------------------------
-- Inventory (materialized pcs balances, one row per key)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS inventory (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id             INTEGER NOT NULL REFERENCES brands(id),
  container_id         INTEGER NOT NULL REFERENCES containers(id),
  branch_id            INTEGER NOT NULL REFERENCES branches(id),
  storage_location_id  INTEGER NOT NULL REFERENCES storage_locations(id),
  count_code           TEXT NOT NULL REFERENCES count_sizes(code),
  pack_type            TEXT NOT NULL CHECK (pack_type IN ('BOX_4KG','CRATE_10KG','LOOSE_KG','REPACK_MIX','MIX_BOX','MIX_CRATE')),
  qty_pcs              INTEGER NOT NULL DEFAULT 0 CHECK (qty_pcs >= 0),
  -- MIX stock physically held in boxes/crates whose piece count is unknown is
  -- tracked here in whole packages; qty_pcs stays 0 until the count is known.
  qty_packs            REAL NOT NULL DEFAULT 0 CHECK (qty_packs >= 0),
  -- Physical pieces per package, entered by the operator when a MIX pack lot
  -- is converted to/from pcs. NULL = count unknown (packages only).
  pcs_per_pack         INTEGER CHECK (pcs_per_pack IS NULL OR pcs_per_pack > 0),
  status               TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXHAUSTED')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (container_id, branch_id, storage_location_id, count_code, pack_type)
);

CREATE INDEX IF NOT EXISTS idx_inventory_branch ON inventory(branch_id, qty_pcs);
CREATE INDEX IF NOT EXISTS idx_inventory_container ON inventory(container_id);
CREATE INDEX IF NOT EXISTS idx_inventory_brand ON inventory(brand_id);

-- ---------------------------------------------------------------------------
-- Modern Trade POs (dispatch -> GRN reconcile -> MIX return)
-- ---------------------------------------------------------------------------

-- NOTE: a PO may draw from several lots; per-lot detail lives in mt_po_lines.
-- Parent container/branch/storage/count columns hold the FIRST lot and keep
-- older views working.
CREATE TABLE IF NOT EXISTS mt_purchase_orders (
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
  status                TEXT NOT NULL DEFAULT 'DISPATCHED' CHECK (status IN ('DISPATCHED','RECEIVED')),
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  received_at           TEXT,
  created_by_user_id    INTEGER REFERENCES users(id),
  last_modified_at      TEXT,
  last_modified_by      INTEGER REFERENCES users(id),
  received_by_user_id   INTEGER REFERENCES users(id),
  received_modified_at  TEXT,
  received_modified_by  INTEGER REFERENCES users(id),
  grn_number            TEXT,
  grn_received_pcs      INTEGER,
  grn_qc_loss_pcs       INTEGER,
  grn_returned_pcs      INTEGER,
  grn_date              TEXT,
  grn_recorded_at       TEXT,
  grn_recorded_by       INTEGER REFERENCES users(id),
  grn_reconciled_at     TEXT,
  grn_reconciled_by     INTEGER REFERENCES users(id),
  voided_at             TEXT
);

CREATE INDEX IF NOT EXISTS idx_po_status ON mt_purchase_orders(status);
CREATE INDEX IF NOT EXISTS idx_po_container ON mt_purchase_orders(container_id);

CREATE TABLE IF NOT EXISTS mt_po_lines (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id                 INTEGER NOT NULL REFERENCES mt_purchase_orders(id),
  container_id          INTEGER NOT NULL REFERENCES containers(id),
  brand_id              INTEGER NOT NULL REFERENCES brands(id),
  branch_id             INTEGER NOT NULL REFERENCES branches(id),
  storage_location_id   INTEGER NOT NULL REFERENCES storage_locations(id),
  count_code            TEXT NOT NULL,
  pack_type             TEXT NOT NULL,
  dispatched_pcs        INTEGER NOT NULL,
  received_pcs          INTEGER NOT NULL DEFAULT 0,
  qc_loss_pcs           INTEGER NOT NULL DEFAULT 0,
  returned_pcs          INTEGER NOT NULL DEFAULT 0,
  superseded_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_po_lines ON mt_po_lines(po_id);

CREATE TABLE IF NOT EXISTS mt_po_grn_differences (
  po_id            INTEGER NOT NULL REFERENCES mt_purchase_orders(id) ON DELETE CASCADE,
  component        TEXT NOT NULL CHECK (component IN ('ACCEPTED','QC','RETURNED')),
  receiving_pcs    INTEGER NOT NULL,
  grn_pcs          INTEGER NOT NULL,
  difference_pcs   INTEGER NOT NULL,
  resolution       TEXT CHECK (resolution IN ('ACCEPTED','WASTAGE')),
  resolved_at      TEXT,
  resolved_by      INTEGER REFERENCES users(id),
  PRIMARY KEY (po_id, component)
);

-- Import receipt headers group the append-only IMPORT movement rows so one
-- receipt can be corrected without touching other receipts on a shared container.
CREATE TABLE IF NOT EXISTS import_receipts (
  id                    TEXT PRIMARY KEY,
  container_id          INTEGER NOT NULL REFERENCES containers(id),
  branch_id             INTEGER NOT NULL REFERENCES branches(id),
  storage_location_id   INTEGER NOT NULL REFERENCES storage_locations(id),
  movement_date         TEXT NOT NULL,
  notes                 TEXT,
  status                TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EDITED','VOIDED')),
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  created_by_user_id    INTEGER REFERENCES users(id),
  last_modified_at      TEXT,
  last_modified_by      INTEGER REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_import_receipts_container ON import_receipts(container_id);
CREATE INDEX IF NOT EXISTS idx_import_receipts_date ON import_receipts(movement_date);

-- Immutable before/after snapshots for correction and void operations.
CREATE TABLE IF NOT EXISTS inventory_correction_audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type   TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  action        TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id),
  occurred_at   TEXT NOT NULL DEFAULT (datetime('now')),
  before_json   TEXT,
  after_json    TEXT
);

CREATE INDEX IF NOT EXISTS idx_correction_audit_entity
  ON inventory_correction_audit(entity_type, entity_id, occurred_at);

-- ---------------------------------------------------------------------------
-- Append-only stock ledger
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS stock_movements (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  movement_type       TEXT NOT NULL CHECK (movement_type IN
                        ('IMPORT','TRANSFER_OUT','TRANSFER_IN','MT_DISPATCH','MT_RECEIVED',
                         'MT_QC_LOSS','MT_RETURN_MIX','SALE_GT','SALE_MT','SALE_TWO_NO',
                         'WASTAGE','OPENING','ADJUSTMENT')),
  brand_id            INTEGER NOT NULL REFERENCES brands(id),
  container_id        INTEGER NOT NULL REFERENCES containers(id),
  from_branch_id      INTEGER REFERENCES branches(id),
  from_storage_id     INTEGER REFERENCES storage_locations(id),
  to_branch_id        INTEGER REFERENCES branches(id),
  to_storage_id       INTEGER REFERENCES storage_locations(id),
  party_id            INTEGER REFERENCES parties(id),
  po_id               INTEGER REFERENCES mt_purchase_orders(id),
  count_code          TEXT NOT NULL,
  pack_type           TEXT NOT NULL,
  pack_qty            REAL,
  loose_kg            REAL,
  delta_pcs           INTEGER NOT NULL,        -- signed
  reason              TEXT,
  movement_date       TEXT NOT NULL,           -- 'YYYY-MM-DD'
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  created_by_user_id  INTEGER REFERENCES users(id),
  invoice_number      TEXT,
  txn_group           TEXT,                    -- groups multi-line sale/wastage rows
  voided_at           TEXT                     -- set when the row is voided (audit)
);

CREATE INDEX IF NOT EXISTS idx_mov_container ON stock_movements(container_id, movement_date);
CREATE INDEX IF NOT EXISTS idx_mov_party ON stock_movements(party_id, movement_date);
CREATE INDEX IF NOT EXISTS idx_mov_date ON stock_movements(movement_date);
CREATE INDEX IF NOT EXISTS idx_mov_type ON stock_movements(movement_type, movement_date);
CREATE INDEX IF NOT EXISTS idx_mov_branch ON stock_movements(from_branch_id, to_branch_id);
CREATE INDEX IF NOT EXISTS idx_mov_user ON stock_movements(created_by_user_id);

-- ---------------------------------------------------------------------------
-- App settings
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Multi-line sale / wastage transaction groups
-- ---------------------------------------------------------------------------
-- A single "sale" or "wastage" record may span many stock lines; all its
-- stock_movements rows share a txn_group id. sale_records / wastage_records
-- hold the header (party/invoice/notes/dates) so edit-window checks and
-- history listing stay clean even after lines are re-written on edit.

CREATE TABLE IF NOT EXISTS sale_records (
  id                   TEXT PRIMARY KEY,     -- txn_group, e.g. 'S-20261218-001'
  party_id             INTEGER NOT NULL REFERENCES parties(id),
  movement_date        TEXT NOT NULL,
  invoice_number       TEXT,
  notes                TEXT,
  total_pcs            INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EDITED','VOIDED')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  created_by_user_id   INTEGER REFERENCES users(id),
  last_modified_at     TEXT,
  last_modified_by     INTEGER REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_sale_records_date ON sale_records(movement_date);
CREATE INDEX IF NOT EXISTS idx_sale_records_party ON sale_records(party_id);
CREATE INDEX IF NOT EXISTS idx_sale_records_user ON sale_records(created_by_user_id);

CREATE TABLE IF NOT EXISTS wastage_records (
  id                   TEXT PRIMARY KEY,     -- txn_group, e.g. 'W-20261218-001'
  movement_date        TEXT NOT NULL,
  reason               TEXT NOT NULL,
  invoice_number       TEXT,
  notes                TEXT,
  total_pcs            INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EDITED','VOIDED')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  created_by_user_id   INTEGER REFERENCES users(id),
  last_modified_at     TEXT,
  last_modified_by     INTEGER REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_wastage_records_date ON wastage_records(movement_date);
CREATE INDEX IF NOT EXISTS idx_wastage_records_user ON wastage_records(created_by_user_id);

CREATE INDEX IF NOT EXISTS idx_mov_txn ON stock_movements(txn_group);

-- ---------------------------------------------------------------------------
-- App settings
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- ---------------------------------------------------------------------------
-- Transfer notes (document-driven transfers)
-- A transfer note is created first (stock leaves source as TRANSFER_OUT,
-- going "in transit"). The destination receives it, verifies + signs the note,
-- photographs it, and the operator completes the note. On completion a
-- TRANSFER_IN is posted at the destination with the RECEIVED quantity; a
-- shortfall is intentionally NOT auto-wastaged — it is left as a visible gap
-- (sent > received on the note) for the operator to reconcile manually.
-- ---------------------------------------------------------------------------

-- Status lifecycle:
--   IN_TRANSIT  → created; stock deducted at source, waiting for the signed copy
--   ON_HOLD     → goods received short: the difference is still "in transit" and
--                 must be resolved (returned to origin or written off as transit damage)
--   COMPLETED   → everything sent was received and posted at the destination
--   CLOSED      → received + the difference was fully resolved (returned/damaged)
--   CANCELLED   → admin voided the note; stock went back to the source lot
CREATE TABLE IF NOT EXISTS transfer_notes (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  note_no               TEXT NOT NULL UNIQUE COLLATE NOCASE,  -- 'TN-YYYYMMDD-NNN'
  from_branch_id        INTEGER NOT NULL REFERENCES branches(id),
  from_storage_id       INTEGER NOT NULL REFERENCES storage_locations(id),
  to_branch_id          INTEGER NOT NULL REFERENCES branches(id),
  to_storage_id         INTEGER NOT NULL REFERENCES storage_locations(id),
  movement_date         TEXT NOT NULL,                          -- 'YYYY-MM-DD'
  notes                 TEXT,
  vehicle_no            TEXT,
  driver_name           TEXT,
  receiver_name         TEXT,
  status                TEXT NOT NULL DEFAULT 'IN_TRANSIT' CHECK (status IN ('IN_TRANSIT','ON_HOLD','COMPLETED','CLOSED','CANCELLED')),
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  created_by_user_id    INTEGER REFERENCES users(id),
  completed_at          TEXT,
  completed_by_user_id  INTEGER REFERENCES users(id),
  received_by_name      TEXT,                                    -- who signed at destination
  received_at           TEXT,
  received_movement_date TEXT,
  received_notes        TEXT,                                    -- receiver's remarks on the signed copy
  all_ok                INTEGER NOT NULL DEFAULT 0 CHECK (all_ok IN (0,1)), -- "received correctly" tick
  hold_pcs              INTEGER NOT NULL DEFAULT 0,              -- pcs still in transit (unsettled)
  resolved_at           TEXT,
  resolved_by_user_id   INTEGER REFERENCES users(id),
  cancel_reason         TEXT,
  voided_at             TEXT
);

CREATE INDEX IF NOT EXISTS idx_tn_status ON transfer_notes(status);
CREATE INDEX IF NOT EXISTS idx_tn_date ON transfer_notes(movement_date);

-- Line lifecycle:
--   sent_pcs      what the operator put on the note (deducted at source)
--   received_pcs  what the destination actually received (NULL until confirmed)
--   hold_pcs      still unresolved "in transit" (starts at sent_pcs)
--   returned_pcs  settled by coming back to the origin lot
--   damaged_pcs   settled by being written off as transit damage
-- A shortfall may be split across both outcomes, so settlements are quantities,
-- not a single label. hold_pcs reaches 0 → the note closes.
CREATE TABLE IF NOT EXISTS transfer_note_lines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id         INTEGER NOT NULL REFERENCES transfer_notes(id) ON DELETE CASCADE,
  inventory_id    INTEGER NOT NULL REFERENCES inventory(id),
  brand_id        INTEGER NOT NULL,          -- denormalised snapshot for the printable note
  container_id    INTEGER NOT NULL,
  count_code      TEXT NOT NULL,
  pack_type           TEXT NOT NULL,
  from_branch_id  INTEGER NOT NULL,
  from_storage_id INTEGER NOT NULL,
  sent_pcs        INTEGER NOT NULL,
  received_pcs    INTEGER,                    -- NULL until the destination confirms
  pack_qty        REAL,
  hold_pcs        INTEGER NOT NULL DEFAULT 0, -- unresolved "in transit" balance
  returned_pcs    INTEGER NOT NULL DEFAULT 0, -- settled back at the origin lot
  damaged_pcs     INTEGER NOT NULL DEFAULT 0, -- settled as transit damage
  settled_at      TEXT,
  settlement_notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_tnl_note ON transfer_note_lines(note_id);

CREATE TABLE IF NOT EXISTS transfer_note_photos (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id         INTEGER NOT NULL REFERENCES transfer_notes(id) ON DELETE CASCADE,
  filename        TEXT NOT NULL,             -- stored under <data>/uploads/transfer-notes/<note_id>/
  content_type    TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  uploaded_by     INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tnp_note ON transfer_note_photos(note_id);

-- ---------------------------------------------------------------------------
-- Seeds (INSERT OR IGNORE so re-running is harmless)
-- ---------------------------------------------------------------------------

INSERT OR IGNORE INTO count_sizes (code, is_mix, sort_order) VALUES
  ('10',0,10),('12',0,12),('14',0,14),('16',0,16),('18',0,18),
  ('20',0,20),('22',0,22),('24',0,24),('26',0,26),('28',0,28),
  ('30',0,30),('32',0,32),('34',0,34),('36',0,36),('38',0,38),
  ('MIX',1,999);

-- No brand / branch / storage-location seeds: these are real-world values and
-- must be entered by the operator in Masters. Count sizes are the only masters
-- seeded, since they are a fixed, known domain (10..38 + MIX).