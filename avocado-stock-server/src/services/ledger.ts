// ============================================================================
// Ledger engine — every stock mutation flows through here.
// Rules:
//   * inventory.qty_pcs never goes negative (CHECK + pre-validation).
//   * Every mutation writes a matching stock_movements row (append-only)
//     inside the SAME transaction, so ledger and balances always reconcile.
//   * MT returns re-enter stock under count_code='MIX' / pack_type='REPACK_MIX'
//     on the ORIGINAL container + branch + storage location.
//   * Multi-line sales/wastage grouped by txn_group for 3-day edit window.
//   * created_by_user_id for audit trail.
// ============================================================================

import { all, get, run, transact, mutate, bumpRowVersion, likeParam, getDb } from '../db/database.js'
import { createBackupSafe } from '../db/backup.js'
import type {
  AvailableContainer,
  BulkTransferInput,
  ImportInput,
  InventoryRow,
  MovementType,
  TransferHistoryRow,
  MtPurchaseOrder,
  PoLineRow,
  PackType,
  PoDispatchInput,
  PoReceivingInput,
  PoGrnInput,
  MixPackConversionInput,
  PoGrnDifference,
  GrnComponent,
  GrnResolution,
  SaleInput,
  SaleLegacyInput,
  StockFilters,
  StockMovement,
  TransferInput,
  WastageInput,
  WastageLegacyInput,
  User,
} from '../types/inventory.js'
import { isMix, roundPcs, toPieces, parseCount, MIX } from './conversions.js'
import type { TransferLineInput, PoDispatchLineInput, SaleLineInput, WastageLineInput } from '../types/inventory.js'

// LedgerError now lives in services/errors.ts so the HTTP layer can map it to
// 400/409/404 instead of a bare 500. Re-exported here because every service
// (transfer-notes.ts, routes/*) already imports it from this module.
import { LedgerError, ConflictError, NotFoundError, StaleEditError } from './errors.js'
export { LedgerError, ConflictError, NotFoundError, StaleEditError }

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

interface InventoryKey {
  brand_id: number
  container_id: number
  branch_id: number
  storage_location_id: number
  count_code: string
  pack_type: PackType
}

/** Whole packages physically held by a lot (MIX stock counted in boxes/crates). */
function roundPacks(packs: number): number {
  return Math.round(packs * 100) / 100
}

function findInventoryRow(key: InventoryKey): InventoryRow | undefined {
  return get<InventoryRow>(
    `SELECT * FROM inventory
      WHERE container_id = $container_id
        AND branch_id = $branch_id
        AND storage_location_id = $storage_location_id
        AND count_code = $count_code
        AND pack_type = $pack_type`,
    {
      container_id: key.container_id,
      branch_id: key.branch_id,
      storage_location_id: key.storage_location_id,
      count_code: key.count_code,
      pack_type: key.pack_type,
    },
  )
}

/**
 * Add a signed pcs delta to a lot. Packs are left untouched — flows that
 * physically move boxes/crates use applyPackBalance instead.
 */
function applyDelta(key: InventoryKey, delta: number): InventoryRow {
  const d = roundPcs(delta)
  const existing = findInventoryRow(key)
  if (existing) {
    const next = existing.qty_pcs + d
    if (next < 0) {
      throw new LedgerError(
        `Insufficient stock: ${existing.qty_pcs} pcs available, attempted to remove ${Math.abs(d)} pcs ` +
          `(container row #${existing.id}, count ${key.count_code}).`,
      )
    }
    run(
      `UPDATE inventory
          SET qty_pcs = $qty,
              status = CASE WHEN $qty = 0 THEN 'EXHAUSTED' ELSE 'ACTIVE' END,
              updated_at = datetime('now')
        WHERE id = $id`,
      { id: existing.id, qty: next },
    )
    return { ...existing, qty_pcs: next }
  }
  if (d < 0) {
    throw new LedgerError(`Cannot deduct ${Math.abs(d)} pcs from a non-existent stock row.`)
  }
  const brandId =
    key.brand_id ??
    (get<{ brand_id: number }>(`SELECT brand_id FROM containers WHERE id = $id`, {
      id: key.container_id,
    })?.brand_id as number)
  const res = run(
    `INSERT INTO inventory
       (brand_id, container_id, branch_id, storage_location_id, count_code, pack_type, qty_pcs, status)
     VALUES
       ($brand_id, $container_id, $branch_id, $storage_location_id, $count_code, $pack_type, $qty,
        CASE WHEN $qty = 0 THEN 'EXHAUSTED' ELSE 'ACTIVE' END)`,
    { ...key, brand_id: brandId, qty: d },
  )
  const row = get<InventoryRow>(`SELECT * FROM inventory WHERE id = $id`, {
    id: Number(res.lastInsertRowid),
  })
  if (!row) throw new LedgerError('Failed to create inventory row')
  return row
}

function insertMovement(m: {
  movement_type: MovementType
  brand_id: number
  container_id: number
  from_branch_id?: number | null
  from_storage_id?: number | null
  to_branch_id?: number | null
  to_storage_id?: number | null
  party_id?: number | null
  po_id?: number | null
  count_code: string
  pack_type: PackType
  pack_qty?: number | null
  loose_kg?: number | null
  delta_pcs: number
  reason?: string | null
  movement_date: string
  created_by_user_id?: number | null
  invoice_number?: string | null
  txn_group?: string | null
}): void {
  run(
    `INSERT INTO stock_movements
       (movement_type, brand_id, container_id, from_branch_id, from_storage_id,
        to_branch_id, to_storage_id, party_id, po_id, count_code, pack_type,
        pack_qty, loose_kg, delta_pcs, reason, movement_date,
        created_by_user_id, invoice_number, txn_group)
     VALUES
       ($movement_type, $brand_id, $container_id, $from_branch_id, $from_storage_id,
        $to_branch_id, $to_storage_id, $party_id, $po_id, $count_code, $pack_type,
        $pack_qty, $loose_kg, $delta_pcs, $reason, $movement_date,
        $created_by_user_id, $invoice_number, $txn_group)`,
    {
      from_branch_id: null,
      from_storage_id: null,
      to_branch_id: null,
      to_storage_id: null,
      party_id: null,
      po_id: null,
      pack_qty: null,
      loose_kg: null,
      reason: null,
      created_by_user_id: null,
      invoice_number: null,
      txn_group: null,
      ...m,
      delta_pcs: roundPcs(m.delta_pcs),
    },
  )
}

function getInventoryById(id: number): InventoryRow {
  const row = get<InventoryRow>(`SELECT * FROM inventory WHERE id = $id`, { id })
  if (!row) throw new LedgerError(`Inventory row #${id} not found`)
  return row
}

function getContainerBrand(containerId: number): number {
  const c = get<{ brand_id: number }>(`SELECT brand_id FROM containers WHERE id = $id`, {
    id: containerId,
  })
  if (!c) throw new LedgerError(`Container #${containerId} not found`)
  return c.brand_id
}

function generateCorrectionId(prefix: 'I'): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  return `${prefix}-${stamp}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`
}

function auditCorrection(
  entityType: 'IMPORT' | 'MT_PO' | 'MT_GRN',
  entityId: string | number,
  action: string,
  userId: number | undefined,
  before: unknown,
  after: unknown,
): void {
  run(
    `INSERT INTO inventory_correction_audit
       (entity_type, entity_id, action, actor_user_id, before_json, after_json)
     VALUES ($type, $id, $action, $user, $before, $after)`,
    {
      type: entityType,
      id: String(entityId),
      action,
      user: userId ?? null,
      before: before == null ? null : JSON.stringify(before),
      after: after == null ? null : JSON.stringify(after),
    },
  )
}

function assertCorrectionPermission(
  createdAt: string,
  createdByUserId: number | null,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
  action: 'edit' | 'void',
): void {
  if (userRole === 'ADMIN') return
  const createdAtMs = Date.parse(createdAt)
  const ageDays = (Date.now() - createdAtMs) / (1000 * 60 * 60 * 24)
  if (!Number.isFinite(createdAtMs) || userRole !== 'OPERATOR' || createdByUserId !== userId || ageDays > 3) {
    throw new LedgerError(
      `${action === 'edit' ? 'Edit' : 'Void'} window expired (3 days) or not the record owner. Only admin can ${action}.`,
    )
  }
}

// ---------------------------------------------------------------------------
// Mutation result type
// ---------------------------------------------------------------------------

export interface MutationResult {
  ok: boolean
  backup?: string
  error?: string
  moved_lines?: number
  txn_group?: string
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * IMPORT: create the container (code must be unique — caller pre-checks with
 * containerCodeStatus) and add pcs per line to the target branch/storage.
 */
export function recordImport(input: ImportInput, userId?: number): MutationResult {
  const backup = createBackupSafe('before-import')
  return mutate(userId, 'import', 'Import receipt booked', () => {
    const receiptId = generateCorrectionId('I')
    const existing = get<{ id: number; brand_id: number }>(
      `SELECT id, brand_id FROM containers WHERE container_code = $code COLLATE NOCASE`,
      { code: input.container_code.trim() },
    )
    let containerId: number
    if (existing) {
      if (existing.brand_id !== input.brand_id) {
        throw new LedgerError(
          `Container "${input.container_code}" already exists under a different brand. ` +
            `Use a distinct container ID per shipment.`,
        )
      }
      containerId = existing.id // same brand → additional receipt on same container
    } else {
      const res = run(
        `INSERT INTO containers (container_code, brand_id, arrival_date, notes)
         VALUES ($code, $brand_id, $arrival_date, $notes)`,
        {
          code: input.container_code.trim(),
          brand_id: input.brand_id,
          arrival_date: input.arrival_date,
          notes: input.notes,
        },
      )
      containerId = Number(res.lastInsertRowid)
    }

    run(
      `INSERT INTO import_receipts
         (id, container_id, branch_id, storage_location_id, movement_date, notes, created_by_user_id)
       VALUES ($id, $container, $branch, $storage, $date, $notes, $user)`,
      {
        id: receiptId,
        container: containerId,
        branch: input.branch_id,
        storage: input.storage_location_id,
        date: input.arrival_date,
        notes: input.notes ?? null,
        user: userId ?? null,
      },
    )

    for (const line of input.lines) {
      const pcs = roundPcs(line.pcs)
      if (pcs <= 0) continue
      const key: InventoryKey = {
        brand_id: input.brand_id,
        container_id: containerId,
        branch_id: input.branch_id,
        storage_location_id: input.storage_location_id,
        count_code: line.count_code,
        pack_type: line.pack_type,
      }
      applyDelta(key, pcs)
      insertMovement({
        movement_type: 'IMPORT',
        brand_id: input.brand_id,
        container_id: containerId,
        to_branch_id: input.branch_id,
        to_storage_id: input.storage_location_id,
        count_code: line.count_code,
        pack_type: line.pack_type,
        pack_qty: line.pack_qty,
        loose_kg: line.loose_kg,
        delta_pcs: pcs,
        movement_date: input.arrival_date,
        created_by_user_id: userId ?? null,
        txn_group: receiptId,
      })
    }
    return { ok: true, backup: backup.name, container_id: containerId, txn_group: receiptId }
  })
}

interface ImportReceiptRow {
  id: string
  container_id: number
  branch_id: number
  storage_location_id: number
  movement_date: string
  notes: string | null
  status: string
  created_at: string
  created_by_user_id: number | null
  brand_id: number
  container_code: string
  line_count?: number
  total_pcs?: number
  /** Whole 4kg boxes received on this receipt (BOX_4KG + MIX_BOX). */
  total_boxes?: number
  /** Whole 10kg crates received on this receipt (CRATE_10KG + MIX_CRATE). */
  total_crates?: number
  /** Loose / repacked pieces received (no pack unit). */
  total_loose_pcs?: number
  storage_name?: string
  branch_name?: string
}

export interface ImportReceiptDetail extends ImportReceiptRow {
  lines: StockMovement[]
}

/**
 * Recent import receipts — one row per receipt (import), with the receipt's
 * own pack totals so the history reads in boxes / crates instead of raw pcs.
 */
export function listImportReceipts(filters: { search?: string; limit?: number } = {}): ImportReceiptRow[] {
  const where: string[] = []
  const p: Record<string, unknown> = {}
  if (filters.search) {
    where.push(`(c.container_code LIKE $search ESCAPE '\\' OR IFNULL(b.name,'') LIKE $search ESCAPE '\\' OR IFNULL(r.notes,'') LIKE $search ESCAPE '\\' OR IFNULL(br.name,'') LIKE $search ESCAPE '\\' OR IFNULL(sl.name,'') LIKE $search ESCAPE '\\')`)
    p.search = likeParam(filters.search)
  }
  return all<ImportReceiptRow>(
    `SELECT r.*, c.brand_id, c.container_code, b.name AS brand_name,
            br.name AS branch_name, sl.name AS storage_name,
            (SELECT COUNT(*) FROM stock_movements m
              WHERE m.txn_group = r.id AND m.movement_type = 'IMPORT' AND m.voided_at IS NULL) AS line_count,
            (SELECT COALESCE(SUM(m.delta_pcs), 0) FROM stock_movements m
              WHERE m.txn_group = r.id AND m.movement_type = 'IMPORT' AND m.voided_at IS NULL) AS total_pcs,
            (SELECT COALESCE(SUM(COALESCE(m.pack_qty, 0)), 0) FROM stock_movements m
              WHERE m.txn_group = r.id AND m.movement_type = 'IMPORT' AND m.voided_at IS NULL
                AND m.pack_type IN ('BOX_4KG','MIX_BOX')) AS total_boxes,
            (SELECT COALESCE(SUM(COALESCE(m.pack_qty, 0)), 0) FROM stock_movements m
              WHERE m.txn_group = r.id AND m.movement_type = 'IMPORT' AND m.voided_at IS NULL
                AND m.pack_type IN ('CRATE_10KG','MIX_CRATE')) AS total_crates,
            (SELECT COALESCE(SUM(m.delta_pcs), 0) FROM stock_movements m
              WHERE m.txn_group = r.id AND m.movement_type = 'IMPORT' AND m.voided_at IS NULL
                AND m.pack_type IN ('LOOSE_KG','REPACK_MIX')) AS total_loose_pcs
       FROM import_receipts r
       JOIN containers c ON c.id = r.container_id
       LEFT JOIN brands b ON b.id = c.brand_id
       LEFT JOIN branches br ON br.id = r.branch_id
       LEFT JOIN storage_locations sl ON sl.id = r.storage_location_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY r.movement_date DESC, r.created_at DESC
      LIMIT $limit`,
    { ...p, limit: filters.limit ?? 500 },
  )
}

export function getImportReceiptDetail(receiptId: string): ImportReceiptDetail | null {
  const header = get<ImportReceiptRow>(
    `SELECT r.*, c.brand_id, c.container_code
       FROM import_receipts r
       JOIN containers c ON c.id = r.container_id
      WHERE r.id = $id`,
    { id: receiptId },
  )
  if (!header) return null
  const lines = all<StockMovement>(
    `SELECT * FROM stock_movements
      WHERE txn_group = $id AND movement_type = 'IMPORT'
      ORDER BY id`,
    { id: receiptId },
  )
  return { ...header, lines }
}

function assertImportLineReversible(movement: StockMovement, receiptId: string): void {
  const laterMovement = get<{ id: number; movement_type: string }>(
    `SELECT id, movement_type FROM stock_movements
      WHERE container_id = $container
        AND count_code = $count AND pack_type = $pack AND delta_pcs <> 0
        AND ((to_branch_id = $branch AND to_storage_id = $storage)
          OR (from_branch_id = $branch AND from_storage_id = $storage))
        AND (created_at > $created OR (created_at = $created AND id > $movement_id))
        AND txn_group IS NOT $receipt
        AND voided_at IS NULL
      ORDER BY id LIMIT 1`,
    {
      container: movement.container_id,
      count: movement.count_code,
      pack: movement.pack_type,
      branch: movement.to_branch_id,
      storage: movement.to_storage_id,
      created: movement.created_at,
      movement_id: movement.id,
      receipt: receiptId,
    },
  )
  if (laterMovement) {
    throw new LedgerError(
      `Cannot reverse import safely: later ${laterMovement.movement_type} movement #${laterMovement.id} ` +
        `affects this receipt's stock lot. Correct the later transactions first.`,
    )
  }
}

/** Correct one import receipt; the shared container identity is immutable. */
export function correctImportReceipt(
  receiptId: string,
  input: ImportInput,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
): MutationResult {
  const authorizedReceipt = get<ImportReceiptRow>(
    `SELECT r.*, c.brand_id, c.container_code
       FROM import_receipts r JOIN containers c ON c.id = r.container_id
      WHERE r.id = $id`,
    { id: receiptId },
  )
  if (!authorizedReceipt) throw new LedgerError(`Import receipt ${receiptId} not found.`)
  assertCorrectionPermission(
    authorizedReceipt.created_at,
    authorizedReceipt.created_by_user_id,
    userId,
    userRole,
    'edit',
  )
  const backup = createBackupSafe('before-import-correction')
  return mutate(userId, 'import', 'Import receipt corrected', () => {
    const receipt = get<ImportReceiptRow>(
      `SELECT r.*, c.brand_id, c.container_code
         FROM import_receipts r JOIN containers c ON c.id = r.container_id
        WHERE r.id = $id`,
      { id: receiptId },
    )
    if (!receipt) throw new LedgerError(`Import receipt ${receiptId} not found.`)
    assertCorrectionPermission(receipt.created_at, receipt.created_by_user_id, userId, userRole, 'edit')
    if (receipt.status === 'VOIDED') throw new LedgerError('Cannot edit a voided import receipt.')
    if (
      receipt.brand_id !== input.brand_id ||
      receipt.container_code.toLocaleLowerCase() !== input.container_code.trim().toLocaleLowerCase()
    ) {
      throw new LedgerError('Container identity cannot be changed in a receipt correction; create a separate import instead.')
    }

    const before = getImportReceiptDetail(receiptId)
    const oldMovements = all<StockMovement>(
      `SELECT * FROM stock_movements
        WHERE txn_group = $id AND movement_type = 'IMPORT' AND voided_at IS NULL`,
      { id: receiptId },
    )
    for (const movement of oldMovements) {
      assertImportLineReversible(movement, receiptId)
      applyDelta(
        {
          brand_id: movement.brand_id,
          container_id: movement.container_id,
          branch_id: movement.to_branch_id!,
          storage_location_id: movement.to_storage_id!,
          count_code: movement.count_code,
          pack_type: movement.pack_type,
        },
        -movement.delta_pcs,
      )
    }
    run(
      `UPDATE stock_movements SET voided_at = datetime('now')
        WHERE txn_group = $id AND movement_type = 'IMPORT' AND voided_at IS NULL`,
      { id: receiptId },
    )

    for (const line of input.lines) {
      const pcs = roundPcs(line.pcs)
      if (pcs <= 0) continue
      applyDelta(
        {
          brand_id: receipt.brand_id,
          container_id: receipt.container_id,
          branch_id: input.branch_id,
          storage_location_id: input.storage_location_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
        },
        pcs,
      )
      insertMovement({
        movement_type: 'IMPORT',
        brand_id: receipt.brand_id,
        container_id: receipt.container_id,
        to_branch_id: input.branch_id,
        to_storage_id: input.storage_location_id,
        count_code: line.count_code,
        pack_type: line.pack_type,
        pack_qty: line.pack_qty,
        loose_kg: line.loose_kg,
        delta_pcs: pcs,
        movement_date: input.arrival_date,
        created_by_user_id: userId,
        txn_group: receiptId,
      })
    }
    run(
      `UPDATE import_receipts
          SET branch_id = $branch, storage_location_id = $storage,
              movement_date = $date, notes = $notes, status = 'EDITED',
              last_modified_at = datetime('now'), last_modified_by = $user
        WHERE id = $id`,
      {
        id: receiptId,
        branch: input.branch_id,
        storage: input.storage_location_id,
        date: input.arrival_date,
        notes: input.notes ?? null,
        user: userId,
      },
    )
    const after = getImportReceiptDetail(receiptId)
    auditCorrection('IMPORT', receiptId, 'CORRECTED', userId, before, after)
    return { ok: true, backup: backup.name, txn_group: receiptId }
  })
}

export function voidImportReceipt(
  receiptId: string,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
): MutationResult {
  if (userRole !== 'ADMIN') throw new LedgerError('Only admins can void import receipts.')
  const backup = createBackupSafe('before-import-void')
  return mutate(userId, 'import', 'Import receipt voided', () => {
    const receipt = getImportReceiptDetail(receiptId)
    if (!receipt) throw new LedgerError(`Import receipt ${receiptId} not found.`)
    if (receipt.status === 'VOIDED') throw new LedgerError('Import receipt already voided.')
    const active = receipt.lines.filter((movement) => movement.voided_at == null)
    for (const movement of active) {
      assertImportLineReversible(movement, receiptId)
      applyDelta(
        {
          brand_id: movement.brand_id,
          container_id: movement.container_id,
          branch_id: movement.to_branch_id!,
          storage_location_id: movement.to_storage_id!,
          count_code: movement.count_code,
          pack_type: movement.pack_type,
        },
        -movement.delta_pcs,
      )
    }
    run(
      `UPDATE stock_movements SET voided_at = datetime('now')
        WHERE txn_group = $id AND movement_type = 'IMPORT' AND voided_at IS NULL`,
      { id: receiptId },
    )
    run(
      `UPDATE import_receipts
          SET status = 'VOIDED', last_modified_at = datetime('now'), last_modified_by = $user
        WHERE id = $id`,
      { id: receiptId, user: userId },
    )
    auditCorrection('IMPORT', receiptId, 'VOIDED', userId, receipt, null)
    return { ok: true, backup: backup.name }
  })
}

/**
 * Transfer history: every TRANSFER_OUT paired with its destination.
 */
export function transferHistory(limit = 300): TransferHistoryRow[] {
  return all<TransferHistoryRow>(
    `SELECT m.id, m.movement_date, b.name AS brand_name, c.container_code, m.count_code,
            m.pack_type, m.pack_qty AS qty_pcs,
            fb.name AS from_branch, fb.code AS from_code,
            tb.name AS to_branch, sl.name AS to_storage, m.reason AS notes
       FROM stock_movements m
       JOIN brands b ON b.id = m.brand_id
       JOIN containers c ON c.id = m.container_id
       LEFT JOIN branches fb ON fb.id = m.from_branch_id
       LEFT JOIN branches tb ON tb.id = m.to_branch_id
       LEFT JOIN storage_locations sl ON sl.id = m.to_storage_id
      WHERE m.movement_type = 'TRANSFER_OUT'
      ORDER BY m.movement_date DESC, m.id DESC
      LIMIT $limit`,
    { limit },
  )
}

/** TRANSFER: move pcs between locations, preserving brand/container/count. */
export function recordTransfer(input: TransferInput, userId?: number): MutationResult {
  return recordBulkTransfer(
    {
      lines: [{ inventory_id: input.inventory_id, qty_pcs: input.qty_pcs }],
      to_branch_id: input.to_branch_id,
      to_storage_location_id: input.to_storage_location_id,
      movement_date: input.movement_date,
      notes: input.notes,
    },
    userId,
  )
}

/**
 * Bulk transfer: move multiple lots (any brands/containers/counts) to a single
 * destination branch + storage location in ONE transaction.
 */
export function recordBulkTransfer(input: BulkTransferInput, userId?: number): MutationResult {
  const backup = createBackupSafe('before-transfer')
  const lines = input.lines
    .filter((l) => l.qty_pcs > 0)
    .map((l) => ({ ...l, qty_pcs: roundPcs(l.qty_pcs) }))
  if (lines.length === 0) throw new LedgerError('Add at least one transfer line with quantity.')

  return mutate(userId, 'transfer', 'Bulk transfer moved', () => {
    const destStorage = get<{ branch_id: number }>(
      `SELECT branch_id FROM storage_locations WHERE id = $id`,
      { id: input.to_storage_location_id },
    )
    if (!destStorage || destStorage.branch_id !== input.to_branch_id) {
      throw new LedgerError('Selected storage location does not belong to the destination branch.')
    }

    const srcs = lines.map((l) => {
      const src = getInventoryById(l.inventory_id)
      if (l.qty_pcs > src.qty_pcs) {
        throw new LedgerError(
          `Insufficient stock on lot #${src.id} (${src.count_code}): have ${src.qty_pcs}, want ${l.qty_pcs} pcs.`,
        )
      }
      if (src.branch_id === input.to_branch_id && src.storage_location_id === input.to_storage_location_id) {
        throw new LedgerError('One of the selected lots is already in the destination location.')
      }
      return src
    })

    srcs.forEach((src, i) => {
      const qty = lines[i].qty_pcs
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      )
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: input.to_branch_id,
          storage_location_id: input.to_storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        qty,
      )
      insertMovement({
        movement_type: 'TRANSFER_OUT',
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        to_branch_id: input.to_branch_id,
        to_storage_id: input.to_storage_location_id,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        reason: input.notes,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
      })
      insertMovement({
        movement_type: 'TRANSFER_IN',
        brand_id: src.brand_id,
        container_id: src.container_id,
        to_branch_id: input.to_branch_id,
        to_storage_id: input.to_storage_location_id,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: qty,
        reason: input.notes,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
      })
    })

    return { ok: true, backup: backup.name, moved_lines: lines.length }
  })
}

/**
 * MT DISPATCH: deduct pcs from one or many stock lots against a new PO.
 * qty is ALWAYS in pcs (no box conversion).
 */
export function dispatchAgainstPo(input: PoDispatchInput, userId?: number): MutationResult & { po_id?: number } {
  const backup = createBackupSafe('before-po-dispatch')
  return mutate(userId, 'po', 'PO dispatched', () => {
    const lines: Array<{ src: InventoryRow; qty: number }> = []
    if (input.lines && input.lines.length > 0) {
      for (const line of input.lines) {
        const src = getInventoryById(line.inventory_id)
        const qty = roundPcs(line.qty_pcs)
        if (qty <= 0) {
          throw new LedgerError(`Line ${src.container_code} · ${src.count_code}: quantity must be greater than zero.`)
        }
        if (qty > src.qty_pcs) {
          throw new LedgerError(
            `Insufficient stock for line ${src.container_code} · count ${src.count_code}: only ${src.qty_pcs} pcs available.`,
          )
        }
        lines.push({ src, qty })
      }
    } else {
      if (!input.inventory_id) throw new LedgerError('Dispatch needs at least one lot line.')
      const src = getInventoryById(input.inventory_id)
      const qty = roundPcs(input.qty_pcs ?? 0)
      if (qty <= 0) throw new LedgerError('Dispatch quantity must be greater than zero.')
      if (qty > src.qty_pcs) {
        throw new LedgerError(`Insufficient stock: only ${src.qty_pcs} pcs available for dispatch.`)
      }
      lines.push({ src, qty })
    }
    if (lines.length === 0) throw new LedgerError('Dispatch needs at least one lot line.')

    const dup = get<{ id: number }>(
      `SELECT id FROM mt_purchase_orders WHERE po_number = $po COLLATE NOCASE`,
      { po: input.po_number.trim() },
    )
    if (dup) throw new LedgerError(`PO number "${input.po_number}" already exists.`)

    const totalPcs = lines.reduce((s, l) => s + l.qty, 0)
    const head = lines[0].src // representative origin for the PO header

    for (const { src, qty } of lines) {
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      )
    }
    const res = run(
      `INSERT INTO mt_purchase_orders
          (po_number, invoice_number, party_id, container_id, brand_id, branch_id,
           storage_location_id, count_code, dispatched_pcs, status, created_by_user_id)
        VALUES
          ($po_number, $invoice_number, $party_id, $container_id, $brand_id,
           $branch_id, $storage_location_id, $count_code, $dispatched_pcs, 'DISPATCHED', $user)`,
      {
        po_number: input.po_number.trim(),
        invoice_number: (input.invoice_number ?? '').trim() || null,
        party_id: input.party_id,
        container_id: head.container_id,
        brand_id: head.brand_id,
        branch_id: head.branch_id,
        storage_location_id: head.storage_location_id,
        count_code: head.count_code,
        dispatched_pcs: totalPcs,
        user: userId ?? null,
      },
    )
    const poId = Number(res.lastInsertRowid)
    for (const { src, qty } of lines) {
      run(
        `INSERT INTO mt_po_lines
           (po_id, container_id, brand_id, branch_id, storage_location_id,
            count_code, pack_type, dispatched_pcs)
         VALUES
           ($po_id, $container_id, $brand_id, $branch_id, $storage_location_id,
            $count_code, $pack_type, $dispatched_pcs)`,
        {
          po_id: poId,
          container_id: src.container_id,
          brand_id: src.brand_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
          dispatched_pcs: qty,
        },
      )
      insertMovement({
        movement_type: 'MT_DISPATCH',
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        party_id: input.party_id,
        po_id: poId,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
      })
    }
    // Keep party.last_branch_id warm for auto-detection
    run(`UPDATE parties SET last_branch_id = $b WHERE id = $p`, { b: head.branch_id, p: input.party_id })
    return { ok: true, backup: backup.name, po_id: poId }
  })
}

/**
 * MT RECEIVING (step 2 of 3): the operator records what physically came back —
 * accepted + QC loss + returned must equal dispatched. Returns re-enter stock on
 * the SAME container/branch/storage under MIX + REPACK_MIX.
 * The PO then waits for the party's GRN (step 3).
 */
export function recordPoReceiving(input: PoReceivingInput, userId?: number): MutationResult {
  const backup = createBackupSafe('before-po-receiving')
  return mutate(userId, 'po', 'Receiving recorded', () => {
    const po = get<PurchaseOrderAuditRow>(
      `SELECT * FROM mt_purchase_orders WHERE id = $id`,
      { id: input.po_id },
    )
    if (!po) throw new LedgerError(`PO #${input.po_id} not found`)
    if (po.voided_at) throw new LedgerError(`PO "${po.po_number}" has been voided.`)
    if (po.status !== 'DISPATCHED') {
      throw new LedgerError(`PO "${po.po_number}" already has a Receiving record.`)
    }

    const received = roundPcs(input.received_pcs)
    const qc = roundPcs(input.qc_loss_pcs)
    const returned = roundPcs(input.returned_pcs)
    if ([received, qc, returned].some((n) => n < 0)) {
      throw new LedgerError('Receiving values cannot be negative.')
    }
    const total = received + qc + returned
    if (total !== po.dispatched_pcs) {
      throw new LedgerError(
        `Receiving must balance: accepted (${received}) + QC loss (${qc}) + returned (${returned}) ` +
          `= ${total}, but dispatched was ${po.dispatched_pcs} pcs.`,
      )
    }

    if (received > 0) {
      insertMovement({
        movement_type: 'MT_RECEIVED',
        brand_id: po.brand_id,
        container_id: po.container_id,
        party_id: po.party_id,
        po_id: po.id,
        count_code: po.count_code,
        pack_type: 'LOOSE_KG',
        pack_qty: received,
        delta_pcs: 0, // informational — stock already left at dispatch
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
        invoice_number: input.invoice_number ?? null,
      })
    }
    if (qc > 0) {
      insertMovement({
        movement_type: 'MT_QC_LOSS',
        brand_id: po.brand_id,
        container_id: po.container_id,
        party_id: po.party_id,
        po_id: po.id,
        count_code: po.count_code,
        pack_type: 'LOOSE_KG',
        pack_qty: qc,
        delta_pcs: 0, // already deducted at dispatch; booked as permanent loss
        reason: 'QC',
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
      })
    }
    if (returned > 0) {
      // Returned punnet stock loses count distinction → MIX bucket, same origin.
      applyDelta(
        {
          brand_id: po.brand_id,
          container_id: po.container_id,
          branch_id: po.branch_id,
          storage_location_id: po.storage_location_id,
          count_code: MIX,
          pack_type: 'REPACK_MIX',
        },
        returned,
      )
      insertMovement({
        movement_type: 'MT_RETURN_MIX',
        brand_id: po.brand_id,
        container_id: po.container_id,
        to_branch_id: po.branch_id,
        to_storage_id: po.storage_location_id,
        party_id: po.party_id,
        po_id: po.id,
        count_code: MIX,
        pack_type: 'REPACK_MIX',
        pack_qty: returned,
        delta_pcs: returned,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
      })
    }

    run(
      `UPDATE mt_purchase_orders
          SET received_pcs = $r, qc_loss_pcs = $q, returned_pcs = $ret,
              invoice_number = COALESCE($inv, invoice_number),
              status = 'RECEIVED', received_at = datetime('now'),
              received_by_user_id = $user
        WHERE id = $id`,
      { id: po.id, r: received, q: qc, ret: returned, inv: (input.invoice_number ?? '').trim() || null, user: userId ?? null },
    )
    return { ok: true, backup: backup.name }
  })
}

/**
 * MT GRN (step 3 of 3): the party raises its own GRN against our dispatch. We
 * verify it against our Receiving record. Any component that disagrees becomes a
 * pending difference the operator must accept or write off as wastage.
 */
export function recordPoGrn(input: PoGrnInput, userId?: number): MutationResult & { pending_differences?: number } {
  const backup = createBackupSafe('before-po-grn')
  return mutate(userId, 'po', 'GRN recorded', () => {
    const po = get<PurchaseOrderAuditRow>(
      `SELECT * FROM mt_purchase_orders WHERE id = $id`,
      { id: input.po_id },
    )
    if (!po) throw new LedgerError(`PO #${input.po_id} not found`)
    if (po.voided_at) throw new LedgerError(`PO "${po.po_number}" has been voided.`)
    if (po.status !== 'RECEIVED' && po.status !== 'GRN_PENDING') {
      throw new LedgerError(`PO "${po.po_number}" still needs its Receiving record before a GRN.`)
    }
    if (po.status === 'GRN_PENDING') {
      throw new LedgerError(
        `PO "${po.po_number}" already has a GRN with unresolved differences. Resolve them first.`,
      )
    }

    const grnNumber = (input.grn_number ?? '').trim() || null
    const received = roundPcs(input.received_pcs)
    const qc = roundPcs(input.qc_loss_pcs)
    const returned = roundPcs(input.returned_pcs)
    if ([received, qc, returned].some((n) => n < 0)) {
      throw new LedgerError('GRN values cannot be negative.')
    }

    const components: Array<{ component: GrnComponent; receiving: number; grn: number }> = [
      { component: 'ACCEPTED', receiving: po.received_pcs, grn: received },
      { component: 'QC', receiving: po.qc_loss_pcs, grn: qc },
      { component: 'RETURNED', receiving: po.returned_pcs, grn: returned },
    ]
    const diffs = components.filter((c) => c.grn !== c.receiving)

    run(
      `UPDATE mt_purchase_orders
          SET grn_number = $number, grn_received_pcs = $r, grn_qc_loss_pcs = $q,
              grn_returned_pcs = $ret, grn_date = $date,
              grn_recorded_at = datetime('now'), grn_recorded_by = $user,
              status = $status
        WHERE id = $id`,
      {
        id: po.id, number: grnNumber, r: received, q: qc, ret: returned,
        date: input.movement_date, user: userId ?? null,
        status: diffs.length ? 'GRN_PENDING' : 'RECONCILED',
      },
    )
    if (diffs.length) {
      for (const d of diffs) {
        run(
          `INSERT INTO mt_po_grn_differences
             (po_id, component, receiving_pcs, grn_pcs, difference_pcs)
           VALUES ($po, $component, $receiving, $grn, $diff)
           ON CONFLICT (po_id, component) DO UPDATE SET
             receiving_pcs = excluded.receiving_pcs,
             grn_pcs = excluded.grn_pcs,
             difference_pcs = excluded.difference_pcs,
             resolution = NULL, resolved_at = NULL, resolved_by = NULL`,
          {
            po: po.id, component: d.component, receiving: d.receiving, grn: d.grn,
            diff: d.grn - d.receiving,
          },
        )
      }
    }
    auditCorrection('MT_GRN', po.id, 'RECORDED', userId, po, getPurchaseOrderSnapshot(po.id))
    return { ok: true, backup: backup.name, pending_differences: diffs.length }
  })
}

/**
 * Resolve one pending GRN-vs-Receiving difference.
 *   ACCEPTED — the party's figure becomes the book of record; a RETURNED
 *              variance adjusts the MIX return stock to match it.
 *   WASTAGE  — the party's figure stands and the gap is written off as wastage;
 *              the saved Receiving record is never rewritten.
 */
export function resolvePoGrnDifference(
  poId: number,
  component: GrnComponent,
  resolution: GrnResolution,
  movementDate: string,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
): MutationResult {
  if (userRole === 'VIEWER') throw new LedgerError('Viewers cannot resolve GRN differences.')
  const backup = createBackupSafe('before-grn-difference')
  return mutate(userId, 'po', 'GRN difference resolved', () => {
    const po = get<PurchaseOrderAuditRow>(
      `SELECT * FROM mt_purchase_orders WHERE id = $id`,
      { id: poId },
    )
    if (!po) throw new LedgerError(`PO #${poId} not found`)
    if (po.voided_at) throw new LedgerError('Cannot resolve a difference on a voided purchase order.')
    if (po.status !== 'GRN_PENDING') throw new LedgerError('This PO has no pending GRN difference.')

    const diff = get<{ po_id: number; component: GrnComponent; receiving_pcs: number; grn_pcs: number; difference_pcs: number; resolution: string | null }>(
      `SELECT * FROM mt_po_grn_differences WHERE po_id = $po AND component = $component`,
      { po: poId, component },
    )
    if (!diff) throw new LedgerError(`No pending ${component} difference on PO "${po.po_number}".`)
    if (diff.resolution) throw new LedgerError(`The ${component} difference is already resolved.`)

    const gap = Math.abs(diff.difference_pcs)
    const key: InventoryKey = {
      brand_id: po.brand_id,
      container_id: po.container_id,
      branch_id: po.branch_id,
      storage_location_id: po.storage_location_id,
      count_code: MIX,
      pack_type: 'REPACK_MIX',
    }

    if (component === 'RETURNED' && resolution === 'ACCEPTED') {
      // Make our books match the party's GRN: add or remove the returned MIX pcs.
      if (diff.difference_pcs !== 0) {
        applyDelta(key, diff.difference_pcs)
        insertMovement({
          movement_type: 'MT_RETURN_MIX',
          brand_id: po.brand_id,
          container_id: po.container_id,
          to_branch_id: po.branch_id,
          to_storage_id: po.storage_location_id,
          party_id: po.party_id,
          po_id: poId,
          count_code: MIX,
          pack_type: 'REPACK_MIX',
          pack_qty: Math.abs(diff.difference_pcs),
          delta_pcs: diff.difference_pcs,
          reason: `GRN ${po.grn_number ?? po.po_number} accepted — returned MIX adjusted by ${diff.difference_pcs} pcs`,
          movement_date: movementDate,
          created_by_user_id: userId,
        })
      }
    } else if (gap > 0) {
      // WASTAGE: the excess we hold (if any) is written off; a shortfall we never
      // received is booked as a loss without inventing stock.
      const held = get<{ qty_pcs: number }>(
        `SELECT qty_pcs FROM inventory
          WHERE container_id = $c AND branch_id = $b AND storage_location_id = $s
            AND count_code = $count AND pack_type = $pack`,
        { c: key.container_id, b: key.branch_id, s: key.storage_location_id, count: key.count_code, pack: key.pack_type },
      )
      const removable = component === 'RETURNED' ? Math.min(gap, held?.qty_pcs ?? 0) : 0
      if (removable > 0) applyDelta(key, -removable)
      insertMovement({
        movement_type: 'WASTAGE',
        brand_id: po.brand_id,
        container_id: po.container_id,
        from_branch_id: removable > 0 ? po.branch_id : null,
        from_storage_id: removable > 0 ? po.storage_location_id : null,
        party_id: po.party_id,
        po_id: poId,
        count_code: po.count_code,
        pack_type: 'LOOSE_KG',
        pack_qty: gap,
        delta_pcs: -removable,
        reason: `GRN difference (${component}) written off — PO ${po.po_number}`,
        movement_date: movementDate,
        created_by_user_id: userId,
      })
    }

    run(
      `UPDATE mt_po_grn_differences
          SET resolution = $resolution, resolved_at = datetime('now'), resolved_by = $user
        WHERE po_id = $po AND component = $component`,
      { resolution, user: userId, po: poId, component },
    )

    const remaining = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM mt_po_grn_differences
        WHERE po_id = $po AND resolution IS NULL`,
      { po: poId },
    )
    if (!remaining?.n) {
      run(
        `UPDATE mt_purchase_orders SET status = 'RECONCILED', grn_reconciled_at = datetime('now'),
                grn_reconciled_by = $user WHERE id = $po`,
        { user: userId, po: poId },
      )
    }
    auditCorrection('MT_GRN', poId, `DIFFERENCE_${resolution}`, userId, diff, getPurchaseOrderSnapshot(poId))
    return { ok: true, backup: backup.name }
  })
}

/** Correct a Receiving record (owner within 3 days, admin anytime). */
export function editPoReceiving(
  poId: number,
  input: Omit<PoReceivingInput, 'po_id'>,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
  expectedRev?: number | null,
): MutationResult {
  const currentPo = get<PurchaseOrderAuditRow>(`SELECT * FROM mt_purchase_orders WHERE id = $id`, { id: poId })
  if (!currentPo) throw new LedgerError(`PO #${poId} not found`)
  if (currentPo.voided_at) throw new LedgerError('Cannot edit a Receiving on a voided purchase order.')
  if (currentPo.status !== 'RECEIVED') {
    throw new LedgerError('Only a Receiving that has no GRN yet can be corrected.')
  }
  assertCorrectionPermission(
    currentPo.received_at ?? currentPo.created_at,
    currentPo.received_by_user_id ?? currentPo.created_by_user_id,
    userId,
    userRole,
    'edit',
  )
  const backup = createBackupSafe('before-receiving-correction')
  return mutate(userId, 'po', 'Receiving corrected', () => {
    const po = get<PurchaseOrderAuditRow>(`SELECT * FROM mt_purchase_orders WHERE id = $id`, { id: poId })
    if (!po) throw new LedgerError(`PO #${poId} not found`)
    bumpRowVersion('mt_purchase_orders', poId, expectedRev, `PO "${po.po_number}"`)
    const before = getPurchaseOrderSnapshot(poId)
    const received = roundPcs(input.received_pcs)
    const qc = roundPcs(input.qc_loss_pcs)
    const returned = roundPcs(input.returned_pcs)
    if ([received, qc, returned].some((n) => n < 0)) throw new LedgerError('Receiving values cannot be negative.')
    if (received + qc + returned !== po.dispatched_pcs) {
      throw new LedgerError(
        `Receiving must balance: accepted (${received}) + QC loss (${qc}) + returned (${returned}) ` +
          `must equal dispatched (${po.dispatched_pcs}) pcs.`,
      )
    }

    reversePoReceipt(poId, userId)
    if (received > 0) {
      insertMovement({
        movement_type: 'MT_RECEIVED',
        brand_id: po.brand_id,
        container_id: po.container_id,
        party_id: po.party_id,
        po_id: po.id,
        count_code: po.count_code,
        pack_type: 'LOOSE_KG',
        pack_qty: received,
        delta_pcs: 0,
        movement_date: input.movement_date,
        created_by_user_id: userId,
        invoice_number: input.invoice_number ?? null,
      })
    }
    if (qc > 0) {
      insertMovement({
        movement_type: 'MT_QC_LOSS',
        brand_id: po.brand_id,
        container_id: po.container_id,
        party_id: po.party_id,
        po_id: po.id,
        count_code: po.count_code,
        pack_type: 'LOOSE_KG',
        pack_qty: qc,
        delta_pcs: 0,
        reason: 'QC',
        movement_date: input.movement_date,
        created_by_user_id: userId,
      })
    }
    if (returned > 0) {
      applyDelta(
        {
          brand_id: po.brand_id,
          container_id: po.container_id,
          branch_id: po.branch_id,
          storage_location_id: po.storage_location_id,
          count_code: MIX,
          pack_type: 'REPACK_MIX',
        },
        returned,
      )
      insertMovement({
        movement_type: 'MT_RETURN_MIX',
        brand_id: po.brand_id,
        container_id: po.container_id,
        to_branch_id: po.branch_id,
        to_storage_id: po.storage_location_id,
        party_id: po.party_id,
        po_id: po.id,
        count_code: MIX,
        pack_type: 'REPACK_MIX',
        pack_qty: returned,
        delta_pcs: returned,
        movement_date: input.movement_date,
        created_by_user_id: userId,
      })
    }
    const invoice = input.invoice_number === undefined
      ? po.invoice_number
      : ((input.invoice_number ?? '').trim() || null)
    run(
      `UPDATE mt_purchase_orders
          SET received_pcs = $received, qc_loss_pcs = $qc, returned_pcs = $returned,
              invoice_number = $invoice, status = 'RECEIVED', received_at = $received_at,
              received_by_user_id = $received_by, received_modified_at = datetime('now'),
              received_modified_by = $user
        WHERE id = $id`,
      {
        id: poId, received, qc, returned, invoice, user: userId,
        received_at: po.received_at, received_by: po.received_by_user_id,
      },
    )
    auditCorrection('MT_GRN', poId, 'CORRECTED', userId, before, getPurchaseOrderSnapshot(poId))
    return { ok: true, backup: backup.name }
  })
}

/** Delete a Receiving record (admin only) — the PO goes back to awaiting Receiving. */
export function deletePoReceiving(
  poId: number,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
): MutationResult {
  if (userRole !== 'ADMIN') throw new LedgerError('Only admins can delete a Receiving record.')
  const backup = createBackupSafe('before-receiving-void')
  return mutate(userId, 'po', 'Receiving deleted', () => {
    const po = get<PurchaseOrderAuditRow>(`SELECT * FROM mt_purchase_orders WHERE id = $id`, { id: poId })
    if (!po) throw new LedgerError(`PO #${poId} not found`)
    if (po.voided_at) throw new LedgerError('Cannot delete a Receiving on a voided purchase order.')
    if (po.status !== 'RECEIVED' || !po.received_at) throw new LedgerError('This PO has no Receiving record to delete.')
    assertCorrectionPermission(po.received_at, po.received_by_user_id, userId, userRole, 'void')
    const before = getPurchaseOrderSnapshot(poId)
    reversePoReceipt(poId, userId)
    auditCorrection('MT_GRN', poId, 'VOIDED', userId, before, getPurchaseOrderSnapshot(poId))
    return { ok: true, backup: backup.name }
  })
}

/**
 * MIX PACK CONVERSION: move MIX stock between loose pcs and physical
 * boxes / crates. Unknown-count packs are tracked in whole packages
 * (qty_packs) with pcs_per_pack recorded so the operator never has to guess a
 * count; converting back to pcs uses that same physical figure.
 */
export function convertMixPackStock(
  input: MixPackConversionInput,
  userId?: number,
): MutationResult & { converted_pcs?: number; converted_packs?: number } {
  const backup = createBackupSafe('before-mix-pack-conversion')
  return mutate(userId, 'stock', 'MIX stock packed/unpacked', () => {
    const src = getInventoryById(input.inventory_id)
    if (!isMix(src.count_code)) {
      throw new LedgerError('Only MIX stock can be converted between pcs and boxes/crates.')
    }

    const date = input.movement_date
    const notes = (input.notes ?? '').trim() || null

    if (input.direction === 'TO_PACKS') {
      const packs = roundPacks(input.packs ?? 0)
      const perPack = Math.round(Number(input.pcs_per_pack) || 0)
      if (packs <= 0) throw new LedgerError('Enter how many boxes or crates to pack.')
      if (perPack <= 0) {
        throw new LedgerError(
          'Enter the physical pieces inside one box/crate — MIX stock has no fixed count.',
        )
      }
      const targetPack = input.pack_type === 'MIX_CRATE' ? 'MIX_CRATE' : 'MIX_BOX'
      const pcs = roundPcs(packs * perPack)
      if (pcs > src.qty_pcs) {
        throw new LedgerError(
          `Only ${src.qty_pcs} MIX pcs available — ${packs} packs × ${perPack} pcs needs ${pcs} pcs.`,
        )
      }

      applyDelta(
        {
          brand_id: src.brand_id, container_id: src.container_id, branch_id: src.branch_id,
          storage_location_id: src.storage_location_id, count_code: MIX, pack_type: src.pack_type,
        },
        -pcs,
      )
      const target = applyDelta(
        {
          brand_id: src.brand_id, container_id: src.container_id, branch_id: src.branch_id,
          storage_location_id: src.storage_location_id, count_code: MIX, pack_type: targetPack,
        },
        pcs,
      )
      run(
        `UPDATE inventory
            SET qty_packs = qty_packs + $packs, pcs_per_pack = $per, updated_at = datetime('now')
          WHERE id = $id`,
        { packs, per: perPack, id: target.id },
      )
      insertMovement({
        movement_type: 'ADJUSTMENT',
        brand_id: src.brand_id, container_id: src.container_id,
        from_branch_id: src.branch_id, from_storage_id: src.storage_location_id,
        to_branch_id: src.branch_id, to_storage_id: src.storage_location_id,
        count_code: MIX, pack_type: targetPack,
        pack_qty: packs, delta_pcs: 0,
        reason: `MIX packed into ${packs} ${targetPack === 'MIX_CRATE' ? 'crates' : 'boxes'} @ ${perPack} pcs/pack${notes ? ` — ${notes}` : ''}`,
        movement_date: date,
        created_by_user_id: userId ?? null,
      })
      return { ok: true, backup: backup.name, converted_pcs: pcs, converted_packs: packs }
    }

    // TO_PCS — unpack physical boxes/crates back into loose MIX pcs.
    if (src.pack_type !== 'MIX_BOX' && src.pack_type !== 'MIX_CRATE') {
      throw new LedgerError('Select a MIX lot that is currently held in boxes or crates.')
    }
    const packs = roundPacks(input.packs ?? 0)
    if (packs <= 0) throw new LedgerError('Enter how many boxes or crates to unpack.')
    if (packs > (src.qty_packs ?? 0)) {
      throw new LedgerError(`Only ${src.qty_packs} ${src.pack_type === 'MIX_CRATE' ? 'crates' : 'boxes'} available on this lot.`)
    }
    const perPack = Math.round(Number(input.pcs_per_pack) || src.pcs_per_pack || 0)
    if (perPack <= 0) {
      throw new LedgerError(
        'Enter the physical pieces inside one box/crate before unpacking MIX stock.',
      )
    }
    const pcs = roundPcs(packs * perPack)
    const packUnits = roundPacks(packs)
    const pcsOut = Math.min(pcs, src.qty_pcs)

    run(
      `UPDATE inventory
          SET qty_packs = qty_packs - $packs,
              qty_pcs = qty_pcs - $pcs,
              status = CASE WHEN (qty_packs - $packs) <= 0 AND (qty_pcs - $pcs) <= 0
                            THEN 'EXHAUSTED' ELSE status END,
              updated_at = datetime('now')
        WHERE id = $id`,
      { packs: packUnits, pcs: pcsOut, id: src.id },
    )
    const target = applyDelta(
      {
        brand_id: src.brand_id, container_id: src.container_id, branch_id: src.branch_id,
        storage_location_id: src.storage_location_id, count_code: MIX, pack_type: 'REPACK_MIX',
      },
      pcsOut,
    )
    insertMovement({
      movement_type: 'ADJUSTMENT',
      brand_id: src.brand_id, container_id: src.container_id,
      from_branch_id: src.branch_id, from_storage_id: src.storage_location_id,
      to_branch_id: src.branch_id, to_storage_id: src.storage_location_id,
      count_code: MIX, pack_type: 'REPACK_MIX',
      pack_qty: packUnits, delta_pcs: pcsOut,
      reason: `MIX unpacked from ${packUnits} ${src.pack_type === 'MIX_CRATE' ? 'crates' : 'boxes'} @ ${perPack} pcs/pack${notes ? ` — ${notes}` : ''}`,
      movement_date: date,
      created_by_user_id: userId ?? null,
    })
    void target
    return { ok: true, backup: backup.name, converted_pcs: pcsOut, converted_packs: packUnits }
  })
}

/** Derive the sale movement type from the party channel. */
function saleTypeForChannel(channel: string): MovementType {
  if (channel === 'MT') return 'SALE_MT'
  if (channel === 'TWO_NO') return 'SALE_TWO_NO'
  return 'SALE_GT'
}

/** Generate a transaction group ID for multi-line sales/wastage. */
function generateTxnGroup(prefix: 'S' | 'W'): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  // Use a random suffix to avoid collisions in same second
  const suffix = Math.random().toString(36).substring(2, 6).toUpperCase()
  return `${prefix}-${stamp}-${suffix}`
}

/**
 * SALE (multi-line): deduct pcs from stock rows; type follows party channel.
 * Creates a sale_records header + stock_movements rows with shared txn_group.
 */
export function recordSale(input: SaleInput, userId?: number): MutationResult {
  const backup = createBackupSafe('before-sale')
  return mutate(userId, 'sale', 'Sale booked', () => {
    if (!input.lines || input.lines.length === 0) {
      throw new LedgerError('Sale must have at least one line.')
    }

    const party = get<{ channel: string; name: string }>(
      `SELECT channel, name FROM parties WHERE id = $id`,
      { id: input.party_id },
    )
    if (!party) throw new LedgerError('Party not found')

    const movementType = saleTypeForChannel(party.channel)
    const txnGroup = generateTxnGroup('S')

    let totalPcs = 0
    for (const line of input.lines) {
      const src = getInventoryById(line.inventory_id)
      const qty = roundPcs(line.qty_pcs)
      if (qty <= 0) throw new LedgerError('Sale quantity must be greater than zero.')
      if (qty > src.qty_pcs) {
        throw new LedgerError(`Insufficient stock: only ${src.qty_pcs} pcs available to sell.`)
      }
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      )
      insertMovement({
        movement_type: movementType,
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        party_id: input.party_id,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        reason: input.notes,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
        invoice_number: input.invoice_number ?? null,
        txn_group: txnGroup,
      })
      totalPcs += qty
    }
    run(`UPDATE parties SET last_branch_id = $b WHERE id = $p`, { b: input.lines[0] ? getInventoryById(input.lines[0].inventory_id).branch_id : 0, p: input.party_id })

    // Create sale header record
    run(
      `INSERT INTO sale_records (id, party_id, movement_date, invoice_number, notes, total_pcs, created_by_user_id)
       VALUES ($id, $party_id, $movement_date, $invoice_number, $notes, $total_pcs, $created_by_user_id)`,
      {
        id: txnGroup,
        party_id: input.party_id,
        movement_date: input.movement_date,
        invoice_number: input.invoice_number ?? null,
        notes: input.notes ?? null,
        total_pcs: totalPcs,
        created_by_user_id: userId ?? null,
      },
    )

    return { ok: true, backup: backup.name, txn_group: txnGroup }
  })
}

/**
 * Legacy single-line sale (for backward compat during transition).
 */
export function recordSaleLegacy(input: SaleLegacyInput, userId?: number): MutationResult {
  return recordSale(
    {
      lines: [{ inventory_id: input.inventory_id, qty_pcs: input.qty_pcs }],
      party_id: input.party_id,
      movement_date: input.movement_date,
      invoice_number: null,
      notes: input.notes,
    },
    userId,
  )
}

/**
 * WASTAGE (multi-line): permanent write-off with a reason.
 * Creates a wastage_records header + stock_movements rows with shared txn_group.
 */
export function recordWastage(input: WastageInput, userId?: number): MutationResult {
  const backup = createBackupSafe('before-wastage')
  return mutate(userId, 'wastage', 'Wastage written off', () => {
    if (!input.lines || input.lines.length === 0) {
      throw new LedgerError('Wastage must have at least one line.')
    }

    const txnGroup = generateTxnGroup('W')

    let totalPcs = 0
    for (const line of input.lines) {
      const src = getInventoryById(line.inventory_id)
      const qty = roundPcs(line.qty_pcs)
      if (qty <= 0) throw new LedgerError('Wastage quantity must be greater than zero.')
      if (qty > src.qty_pcs) {
        throw new LedgerError(`Insufficient stock: only ${src.qty_pcs} pcs available to write off.`)
      }
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      )
      insertMovement({
        movement_type: 'WASTAGE',
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        reason: input.reason,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
        invoice_number: input.invoice_number ?? null,
        txn_group: txnGroup,
      })
      totalPcs += qty
    }

    // Create wastage header record
    run(
      `INSERT INTO wastage_records (id, movement_date, reason, invoice_number, notes, total_pcs, created_by_user_id)
       VALUES ($id, $movement_date, $reason, $invoice_number, $notes, $total_pcs, $created_by_user_id)`,
      {
        id: txnGroup,
        movement_date: input.movement_date,
        reason: input.reason,
        invoice_number: input.invoice_number ?? null,
        notes: input.notes ?? null,
        total_pcs: totalPcs,
        created_by_user_id: userId ?? null,
      },
    )

    return { ok: true, backup: backup.name, txn_group: txnGroup }
  })
}

/**
 * Legacy single-line wastage (for backward compat during transition).
 */
export function recordWastageLegacy(input: WastageLegacyInput, userId?: number): MutationResult {
  return recordWastage(
    {
      lines: [{ inventory_id: input.inventory_id, qty_pcs: input.qty_pcs }],
      reason: input.reason,
      movement_date: input.movement_date,
      invoice_number: null,
      notes: input.notes,
    },
    userId,
  )
}

/** Check if a sale/wastage record is within the 3-day edit window. */
function isWithinEditWindow(createdAt: string): boolean {
  const created = new Date(createdAt)
  const now = new Date()
  const diffDays = (now.getTime() - created.getTime()) / (1000 * 60 * 60 * 24)
  return diffDays <= 3
}

/**
 * Edit a sale: void old movements, create new ones with same txn_group (mark EDITED).
 * Only allowed if: requester is admin OR (owner && within 3 days).
 */
export function editSale(
  txnGroup: string,
  newLines: SaleLineInput[],
  newPartyId: number | undefined,
  movementDate: string,
  invoiceNumber: string | null,
  notes: string | null,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
  expectedRev?: number | null,
): MutationResult {
  const backup = createBackupSafe('before-sale-edit')
  return mutate(userId, 'sale', 'Sale edited', () => {
    const record = get<{
      id: string
      party_id: number
      created_at: string
      created_by_user_id: number | null
      status: string
    }>(
      `SELECT * FROM sale_records WHERE id = $id`,
      { id: txnGroup },
    )
    if (!record) throw new LedgerError(`Sale record ${txnGroup} not found`)
    if (record.status === 'VOIDED') throw new LedgerError('Cannot edit a voided sale.')
    // Fails with 409 if another operator saved this sale after we loaded it.
    bumpRowVersion('sale_records', txnGroup, expectedRev, `sale ${txnGroup}`)
    const partyId = newPartyId ?? record.party_id
    const party = get<{ channel: string }>(`SELECT channel FROM parties WHERE id = $id`, { id: partyId })
    if (!party || party.channel === 'MT') {
      throw new LedgerError('Select a valid General Trade or 2 No. Market party for this sale.')
    }

    const isOwner = record.created_by_user_id === userId
    const withinWindow = isWithinEditWindow(record.created_at)
    if (userRole !== 'ADMIN' && (!isOwner || !withinWindow)) {
      throw new LedgerError('Edit window expired (3 days) or not the record owner. Only admin can modify.')
    }

    // Restore only the currently active version; older edits remain voided for audit.
    const oldMovements = all<StockMovement>(
      `SELECT * FROM stock_movements WHERE txn_group = $tg AND voided_at IS NULL
        AND movement_type IN ('SALE_GT','SALE_MT','SALE_TWO_NO')`,
      { tg: txnGroup },
    )
    run(`UPDATE stock_movements SET voided_at = datetime('now') WHERE txn_group = $tg AND voided_at IS NULL`, { tg: txnGroup })

    // Restore stock from the just-voided movements.
    for (const m of oldMovements) {
      applyDelta(
        {
          brand_id: m.brand_id,
          container_id: m.container_id,
          branch_id: m.from_branch_id!,
          storage_location_id: m.from_storage_id!,
          count_code: m.count_code,
          pack_type: m.pack_type,
        },
        -m.delta_pcs, // delta_pcs is negative for sales, so -(-x) = +x restores
      )
    }

    // Apply new lines
    let totalPcs = 0
    for (const line of newLines) {
      const src = getInventoryById(line.inventory_id)
      const qty = roundPcs(line.qty_pcs)
      if (qty <= 0) throw new LedgerError('Sale quantity must be greater than zero.')
      if (qty > src.qty_pcs) {
        throw new LedgerError(`Insufficient stock: only ${src.qty_pcs} pcs available to sell.`)
      }
      // Need party to determine movement type
      const movementType = saleTypeForChannel(party?.channel ?? 'GT')
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      )
      insertMovement({
        movement_type: movementType,
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        party_id: partyId,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        reason: notes,
        movement_date: movementDate,
        created_by_user_id: userId,
        invoice_number: invoiceNumber,
        txn_group: txnGroup,
      })
      totalPcs += qty
    }

    // Update header
    run(
      `UPDATE sale_records SET status = 'EDITED', last_modified_at = datetime('now'), last_modified_by = $uid,
          party_id = $party,
          movement_date = $md, invoice_number = $inv, notes = $notes, total_pcs = $total
       WHERE id = $id`,
      { id: txnGroup, party: partyId, md: movementDate, inv: invoiceNumber, notes, total: totalPcs, uid: userId },
    )

    return { ok: true, backup: backup.name, txn_group: txnGroup }
  })
}

/**
 * Edit a wastage: void old movements, create new ones with same txn_group.
 * Only allowed if: requester is admin OR (owner && within 3 days).
 */
export function editWastage(
  txnGroup: string,
  newLines: WastageLineInput[],
  movementDate: string,
  reason: string,
  invoiceNumber: string | null,
  notes: string | null,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
  expectedRev?: number | null,
): MutationResult {
  const backup = createBackupSafe('before-wastage-edit')
  return mutate(userId, 'wastage', 'Wastage edited', () => {
    const record = get<{ id: string; created_at: string; created_by_user_id: number | null; status: string }>(
      `SELECT * FROM wastage_records WHERE id = $id`,
      { id: txnGroup },
    )
    if (!record) throw new LedgerError(`Wastage record ${txnGroup} not found`)
    if (record.status === 'VOIDED') throw new LedgerError('Cannot edit a voided wastage.')
    bumpRowVersion('wastage_records', txnGroup, expectedRev, `wastage ${txnGroup}`)

    const isOwner = record.created_by_user_id === userId
    const withinWindow = isWithinEditWindow(record.created_at)
    if (userRole !== 'ADMIN' && (!isOwner || !withinWindow)) {
      throw new LedgerError('Edit window expired (3 days) or not the record owner. Only admin can modify.')
    }

    // Restore only the currently active version; older edits remain voided for audit.
    const oldMovements = all<StockMovement>(
      `SELECT * FROM stock_movements WHERE txn_group = $tg AND voided_at IS NULL
        AND movement_type = 'WASTAGE'`,
      { tg: txnGroup },
    )
    run(`UPDATE stock_movements SET voided_at = datetime('now') WHERE txn_group = $tg AND voided_at IS NULL`, { tg: txnGroup })

    // Restore stock.
    for (const m of oldMovements) {
      applyDelta(
        {
          brand_id: m.brand_id,
          container_id: m.container_id,
          branch_id: m.from_branch_id!,
          storage_location_id: m.from_storage_id!,
          count_code: m.count_code,
          pack_type: m.pack_type,
        },
        -m.delta_pcs,
      )
    }

    // Apply new lines
    let totalPcs = 0
    for (const line of newLines) {
      const src = getInventoryById(line.inventory_id)
      const qty = roundPcs(line.qty_pcs)
      if (qty <= 0) throw new LedgerError('Wastage quantity must be greater than zero.')
      if (qty > src.qty_pcs) {
        throw new LedgerError(`Insufficient stock: only ${src.qty_pcs} pcs available to write off.`)
      }
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      )
      insertMovement({
        movement_type: 'WASTAGE',
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        reason,
        movement_date: movementDate,
        created_by_user_id: userId,
        invoice_number: invoiceNumber,
        txn_group: txnGroup,
      })
      totalPcs += qty
    }

    // Update header
    run(
      `UPDATE wastage_records SET status = 'EDITED', last_modified_at = datetime('now'), last_modified_by = $uid,
          movement_date = $md, reason = $reason, invoice_number = $inv, notes = $notes, total_pcs = $total
       WHERE id = $id`,
      { id: txnGroup, md: movementDate, reason, inv: invoiceNumber, notes, total: totalPcs, uid: userId },
    )

    return { ok: true, backup: backup.name, txn_group: txnGroup }
  })
}

/**
 * Void a sale: void movements + restore stock, mark header VOIDED.
 * Only allowed if: admin OR (owner && within 3 days).
 */
export function voidSale(
  txnGroup: string,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
  expectedRev?: number | null,
): MutationResult {
  const backup = createBackupSafe('before-sale-void')
  return mutate(userId, 'sale', 'Sale voided', () => {
    const record = get<{ id: string; created_at: string; created_by_user_id: number | null; status: string }>(
      `SELECT * FROM sale_records WHERE id = $id`,
      { id: txnGroup },
    )
    if (!record) throw new LedgerError(`Sale record ${txnGroup} not found`)
    if (record.status === 'VOIDED') throw new LedgerError('Sale already voided.')
    bumpRowVersion('sale_records', txnGroup, expectedRev, `sale ${txnGroup}`)

    const isOwner = record.created_by_user_id === userId
    const withinWindow = isWithinEditWindow(record.created_at)
    if (userRole !== 'ADMIN' && (!isOwner || !withinWindow)) {
      throw new LedgerError('Void window expired (3 days) or not the record owner. Only admin can void.')
    }

    const oldMovements = all<StockMovement>(
      `SELECT * FROM stock_movements WHERE txn_group = $tg AND voided_at IS NULL
        AND movement_type IN ('SALE_GT','SALE_MT','SALE_TWO_NO')`,
      { tg: txnGroup },
    )
    run(`UPDATE stock_movements SET voided_at = datetime('now') WHERE txn_group = $tg AND voided_at IS NULL`, { tg: txnGroup })

    for (const m of oldMovements) {
      applyDelta(
        {
          brand_id: m.brand_id,
          container_id: m.container_id,
          branch_id: m.from_branch_id!,
          storage_location_id: m.from_storage_id!,
          count_code: m.count_code,
          pack_type: m.pack_type,
        },
        -m.delta_pcs,
      )
    }

    run(`UPDATE sale_records SET status = 'VOIDED', last_modified_at = datetime('now'), last_modified_by = $uid WHERE id = $id`, { id: txnGroup, uid: userId })
    return { ok: true, backup: backup.name }
  })
}

/**
 * Void a wastage: void movements + restore stock, mark header VOIDED.
 */
export function voidWastage(
  txnGroup: string,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
  expectedRev?: number | null,
): MutationResult {
  const backup = createBackupSafe('before-wastage-void')
  return mutate(userId, 'wastage', 'Wastage voided', () => {
    const record = get<{ id: string; created_at: string; created_by_user_id: number | null; status: string }>(
      `SELECT * FROM wastage_records WHERE id = $id`,
      { id: txnGroup },
    )
    if (!record) throw new LedgerError(`Wastage record ${txnGroup} not found`)
    if (record.status === 'VOIDED') throw new LedgerError('Wastage already voided.')
    bumpRowVersion('wastage_records', txnGroup, expectedRev, `wastage ${txnGroup}`)

    const isOwner = record.created_by_user_id === userId
    const withinWindow = isWithinEditWindow(record.created_at)
    if (userRole !== 'ADMIN' && (!isOwner || !withinWindow)) {
      throw new LedgerError('Void window expired (3 days) or not the record owner. Only admin can void.')
    }

    const oldMovements = all<StockMovement>(
      `SELECT * FROM stock_movements WHERE txn_group = $tg AND voided_at IS NULL
        AND movement_type = 'WASTAGE'`,
      { tg: txnGroup },
    )
    run(`UPDATE stock_movements SET voided_at = datetime('now') WHERE txn_group = $tg AND voided_at IS NULL`, { tg: txnGroup })

    for (const m of oldMovements) {
      applyDelta(
        {
          brand_id: m.brand_id,
          container_id: m.container_id,
          branch_id: m.from_branch_id!,
          storage_location_id: m.from_storage_id!,
          count_code: m.count_code,
          pack_type: m.pack_type,
        },
        -m.delta_pcs,
      )
    }

    run(`UPDATE wastage_records SET status = 'VOIDED', last_modified_at = datetime('now'), last_modified_by = $uid WHERE id = $id`, { id: txnGroup, uid: userId })
    return { ok: true, backup: backup.name }
  })
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const INV_SELECT = `
  SELECT i.*, b.name AS brand_name, c.container_code,
         br.name AS branch_name, br.code AS branch_code, sl.name AS storage_name
    FROM inventory i
    JOIN brands b ON b.id = i.brand_id
    JOIN containers c ON c.id = i.container_id
    JOIN branches br ON br.id = i.branch_id
    JOIN storage_locations sl ON sl.id = i.storage_location_id`

/** True when a lot physically holds boxes/crates whose piece count is unknown. */
export function isPackLot(row: { pack_type: string; qty_packs: number }): boolean {
  return (row.pack_type === 'MIX_BOX' || row.pack_type === 'MIX_CRATE') && row.qty_packs > 0
}

export function listInventory(filters: StockFilters = {}): InventoryRow[] {
  const where: string[] = []
  const p: Record<string, unknown> = {}
  if (filters.brand_id) { where.push('i.brand_id = $brand_id'); p.brand_id = filters.brand_id }
  if (filters.container_id) { where.push('i.container_id = $container_id'); p.container_id = filters.container_id }
  if (filters.branch_id) { where.push('i.branch_id = $branch_id'); p.branch_id = filters.branch_id }
  if (filters.storage_location_id) { where.push('i.storage_location_id = $storage_location_id'); p.storage_location_id = filters.storage_location_id }
  if (filters.count_code) { where.push('i.count_code = $count_code'); p.count_code = filters.count_code }
  if (!filters.include_zero) where.push('(i.qty_pcs > 0 OR i.qty_packs > 0)')
  if (filters.search) {
    where.push(`(c.container_code LIKE $search ESCAPE '\\' OR b.name LIKE $search ESCAPE '\\')`)
    p.search = likeParam(filters.search)
  }
  const sql = `${INV_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY br.code, sl.name, (i.count_code = 'MIX'), i.count_code, c.container_code
               LIMIT ${filters.limit ?? 5000}`
  return all<InventoryRow>(sql, p)
}

/** Containers with available stock in a branch (+ optional storage). */
export function availableContainers(branchId: number, storageId: number | null): AvailableContainer[] {
  const rows = all<{
    container_id: number
    container_code: string
    brand_name: string
    count_code: string
    pcs: number
  }>(
    `SELECT i.container_id, c.container_code, b.name AS brand_name, i.count_code,
            SUM(i.qty_pcs) AS pcs
       FROM (SELECT container_id, count_code, qty_pcs FROM inventory
              WHERE branch_id = $branch
                AND ($storage IS NULL OR storage_location_id = $storage)
                AND qty_pcs > 0) i
       JOIN containers c ON c.id = i.container_id
       JOIN brands b ON b.id = c.brand_id
      GROUP BY i.container_id, i.count_code
      ORDER BY c.container_code`,
    { branch: branchId, storage: storageId },
  )
  const byContainer = new Map<number, AvailableContainer>()
  for (const r of rows) {
    let entry = byContainer.get(r.container_id)
    if (!entry) {
      entry = { container_id: r.container_id, container_code: r.container_code, brand_name: r.brand_name, available_pcs: 0, counts: '' }
      byContainer.set(r.container_id, entry)
    }
    entry.available_pcs += r.pcs
    entry.counts += `${entry.counts ? ' | ' : ''}${r.count_code}×${r.pcs.toLocaleString('en-IN')}`
  }
  return [...byContainer.values()]
}

/** Stock rows for a container in a branch/storage — sale picking. */
export function containerStockLines(
  containerId: number,
  branchId: number,
  storageId: number | null,
): InventoryRow[] {
  return all<InventoryRow>(
    `${INV_SELECT}
      WHERE i.container_id = $c AND i.branch_id = $b
        AND ($s IS NULL OR i.storage_location_id = $s)
        AND i.qty_pcs > 0
      ORDER BY (i.count_code = 'MIX'), i.count_code, sl.name`,
    { c: containerId, b: branchId, s: storageId },
  )
}

const MOV_SELECT = `
  SELECT m.*, b.name AS brand_name, c.container_code, p.name AS party_name,
         fb.name AS from_branch_name, tb.name AS to_branch_name,
         fs.name AS from_storage_name, ts.name AS to_storage_name,
         po.po_number, u.username AS created_by_username
    FROM stock_movements m
    JOIN brands b ON b.id = m.brand_id
    JOIN containers c ON c.id = m.container_id
    LEFT JOIN parties p ON p.id = m.party_id
    LEFT JOIN branches fb ON fb.id = m.from_branch_id
    LEFT JOIN branches tb ON tb.id = m.to_branch_id
    LEFT JOIN storage_locations fs ON fs.id = m.from_storage_id
    LEFT JOIN storage_locations ts ON ts.id = m.to_storage_id
    LEFT JOIN mt_purchase_orders po ON po.id = m.po_id
    LEFT JOIN users u ON u.id = m.created_by_user_id`

export function listMovements(filters: StockFilters = {}, limit = 1000): StockMovement[] {
  const where: string[] = []
  const p: Record<string, unknown> = { limit }
  if (filters.brand_id) { where.push('m.brand_id = $brand_id'); p.brand_id = filters.brand_id }
  if (filters.container_id) { where.push('m.container_id = $container_id'); p.container_id = filters.container_id }
  if (filters.party_id) { where.push('m.party_id = $party_id'); p.party_id = filters.party_id }
  if (filters.branch_id) { where.push('(m.from_branch_id = $branch_id OR m.to_branch_id = $branch_id)'); p.branch_id = filters.branch_id }
  if (filters.storage_location_id) { where.push('(m.from_storage_id = $st OR m.to_storage_id = $st)'); p.st = filters.storage_location_id }
  if (filters.count_code) { where.push('m.count_code = $count_code'); p.count_code = filters.count_code }
  if (filters.movement_type) { where.push('m.movement_type = $mtype'); p.mtype = filters.movement_type }
  if (filters.channel) {
    if (filters.channel === 'MT') where.push(`(m.movement_type IN ('SALE_MT','MT_DISPATCH','MT_RECEIVED','MT_QC_LOSS','MT_RETURN_MIX') OR (m.party_id IN (SELECT id FROM parties WHERE channel='MT')))`)
    else if (filters.channel === 'GT') where.push(`(m.movement_type = 'SALE_GT' OR (m.party_id IN (SELECT id FROM parties WHERE channel='GT')))`)
    else where.push(`(m.movement_type = 'SALE_TWO_NO' OR (m.party_id IN (SELECT id FROM parties WHERE channel='TWO_NO')))`)
  }
  if (filters.date_from) { where.push('m.movement_date >= $date_from'); p.date_from = filters.date_from }
  if (filters.date_to) { where.push('m.movement_date <= $date_to'); p.date_to = filters.date_to }
  if (filters.search) {
    where.push(`(c.container_code LIKE $search ESCAPE '\\' OR b.name LIKE $search ESCAPE '\\' OR IFNULL(p.name,'') LIKE $search ESCAPE '\\')`)
    p.search = likeParam(filters.search)
  }
  return all<StockMovement>(
    `${MOV_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY m.movement_date DESC, m.id DESC
     LIMIT $limit`,
    p,
  )
}

// ---------------------------------------------------------------------------
// Dashboard aggregates
// ---------------------------------------------------------------------------

export interface DashboardData {
  totals: {
    stock_pcs: number
    in_stock_locations: number
    total_received_pcs: number
    total_sold_pcs: number
    total_wastage_pcs: number
    total_qc_loss_pcs: number
    open_pos: number
    mix_stock_pcs: number
    /** Total 4kg boxes on hand (BOX_4KG + MIX_BOX), counted in boxes. */
    total_boxes: number
    /** Total 10kg crates on hand (CRATE_10KG + MIX_CRATE), counted in crates. */
    total_crates: number
  }
  by_branch: Array<{ branch: string; stock_pcs: number }>
  by_brand: Array<{
    brand: string
    containers: number
    received_pcs: number
    sold_pcs: number
    wasted_pcs: number
    stock_pcs: number
  }>
  by_count: Array<{ count_code: string; stock_pcs: number }>
  recent: StockMovement[]
}

export function dashboard(filters: StockFilters = {}): DashboardData {
  const fp: Record<string, unknown> = {}
  const fjoin: string[] = []
  if (filters.brand_id) { fjoin.push('AND c.brand_id = $brand_id'); fp.brand_id = filters.brand_id }
  if (filters.container_id) { fjoin.push('AND i.container_id = $container_id'); fp.container_id = filters.container_id }
  if (filters.branch_id) { fjoin.push('AND i.branch_id = $branch_id'); fp.branch_id = filters.branch_id }
  if (filters.storage_location_id) { fjoin.push('AND i.storage_location_id = $storage_location_id'); fp.storage_location_id = filters.storage_location_id }
  if (filters.count_code) { fjoin.push('AND i.count_code = $count_code'); fp.count_code = filters.count_code }
  if (filters.search) { fjoin.push(`AND (c.container_code LIKE $search ESCAPE '\\' OR b.name LIKE $search ESCAPE '\\')`); fp.search = likeParam(filters.search) }

  const totals =
    get<DashboardData['totals']>(
      `SELECT
         (SELECT IFNULL(SUM(qty_pcs),0) FROM inventory i
            JOIN containers c ON c.id = i.container_id
            JOIN brands b ON b.id = i.brand_id
           WHERE 1=1 ${fjoin.join(' ')}) AS stock_pcs,
         (SELECT COUNT(DISTINCT branch_id || '-' || storage_location_id) FROM inventory WHERE qty_pcs > 0) AS in_stock_locations,
         (SELECT IFNULL(SUM(delta_pcs),0) FROM stock_movements WHERE movement_type='IMPORT') AS total_received_pcs,
         (SELECT IFNULL(-SUM(delta_pcs),0) FROM stock_movements WHERE movement_type IN ('SALE_GT','SALE_MT','SALE_TWO_NO') AND voided_at IS NULL) AS total_sold_pcs,
         (SELECT IFNULL(-SUM(delta_pcs),0) FROM stock_movements WHERE movement_type='WASTAGE' AND voided_at IS NULL) AS total_wastage_pcs,
         (SELECT IFNULL(SUM(pack_qty),0) FROM stock_movements WHERE movement_type='MT_QC_LOSS') AS total_qc_loss_pcs,
         (SELECT COUNT(*) FROM mt_purchase_orders WHERE status='DISPATCHED') AS open_pos,
         (SELECT IFNULL(SUM(qty_pcs),0) FROM inventory WHERE count_code='MIX') AS mix_stock_pcs,
         (SELECT IFNULL(SUM(qty_packs),0) FROM inventory WHERE pack_type IN ('BOX_4KG','MIX_BOX')) AS total_boxes,
         (SELECT IFNULL(SUM(qty_packs),0) FROM inventory WHERE pack_type IN ('CRATE_10KG','MIX_CRATE')) AS total_crates`,
      fp,
    ) ?? {
      stock_pcs: 0, in_stock_locations: 0, total_received_pcs: 0, total_sold_pcs: 0,
      total_wastage_pcs: 0, total_qc_loss_pcs: 0, open_pos: 0, mix_stock_pcs: 0,
      total_boxes: 0, total_crates: 0,
    }

  const by_branch = all<DashboardData['by_branch'][number]>(
    `SELECT br.name || ' (' || br.code || ')' AS branch,
            SUM(i.qty_pcs) AS stock_pcs
       FROM inventory i
       JOIN branches br ON br.id = i.branch_id
       JOIN containers c ON c.id = i.container_id
       JOIN brands b ON b.id = i.brand_id
      WHERE i.qty_pcs > 0 ${fjoin.join(' ')}
      GROUP BY br.id ORDER BY stock_pcs DESC`,
    fp,
  )

  const by_brand = all<DashboardData['by_brand'][number]>(
    `SELECT b.name AS brand,
            COUNT(DISTINCT c.id) AS containers,
            IFNULL((SELECT SUM(m.pack_qty) FROM stock_movements m
                     WHERE m.movement_type='IMPORT' AND m.brand_id=b.id), 0) AS received_pcs,
            IFNULL((SELECT -SUM(m.delta_pcs) FROM stock_movements m
                     WHERE m.movement_type IN ('SALE_GT','SALE_MT','SALE_TWO_NO') AND m.brand_id=b.id AND m.voided_at IS NULL), 0) AS sold_pcs,
            IFNULL((SELECT -SUM(m.delta_pcs) FROM stock_movements m
                     WHERE m.movement_type IN ('WASTAGE','MT_QC_LOSS') AND m.brand_id=b.id AND m.voided_at IS NULL), 0) AS wasted_pcs,
            IFNULL((SELECT SUM(i.qty_pcs) FROM inventory i WHERE i.brand_id=b.id), 0) AS stock_pcs
       FROM brands b
       LEFT JOIN containers c ON c.brand_id = b.id
      GROUP BY b.id ORDER BY stock_pcs DESC, b.name`,
  )

  const by_count = all<DashboardData['by_count'][number]>(
    `SELECT i.count_code, SUM(i.qty_pcs) AS stock_pcs
       FROM inventory i
       JOIN containers c ON c.id = i.container_id
       JOIN brands b ON b.id = i.brand_id
      WHERE i.qty_pcs > 0 ${fjoin.join(' ')}
      GROUP BY i.count_code
      ORDER BY (i.count_code='MIX'), CAST(i.count_code AS INTEGER)`,
    fp,
  )

  const recent = listMovements({ ...filters, date_from: null, date_to: null }, 15)
  return { totals, by_branch, by_brand, by_count, recent }
}

// ---------------------------------------------------------------------------
// PO queries
// ---------------------------------------------------------------------------

interface PurchaseOrderAuditRow extends MtPurchaseOrder {
  received_at: string | null
  created_by_user_id: number | null
  last_modified_at: string | null
  last_modified_by: number | null
  received_by_user_id: number | null
  received_modified_at: string | null
  received_modified_by: number | null
  voided_at: string | null
}

function getPurchaseOrderSnapshot(poId: number): unknown {
  const po = get<PurchaseOrderAuditRow>(`SELECT * FROM mt_purchase_orders WHERE id = $id`, { id: poId })
  if (!po) return null
  return {
    po,
    lines: all(`SELECT * FROM mt_po_lines WHERE po_id = $id ORDER BY id`, { id: poId }),
    movements: all(
      `SELECT * FROM stock_movements WHERE po_id = $id ORDER BY id`,
      { id: poId },
    ),
  }
}

/**
 * Returned MIX is the only GRN entry that changes stock. It can be reversed
 * only while that exact lot has not been touched by later ledger movements.
 */
function reversePoReceipt(poId: number, userId?: number): void {
  const returnMovements = all<StockMovement>(
    `SELECT * FROM stock_movements
      WHERE po_id = $id AND movement_type = 'MT_RETURN_MIX' AND voided_at IS NULL`,
    { id: poId },
  )
  for (const movement of returnMovements) {
    const laterMovement = get<{ id: number; movement_type: string }>(
      `SELECT id, movement_type FROM stock_movements
        WHERE container_id = $container
          AND count_code = $count
          AND pack_type = $pack
          AND delta_pcs <> 0
          AND ((to_branch_id = $branch AND to_storage_id = $storage)
            OR (from_branch_id = $branch AND from_storage_id = $storage))
          AND (created_at > $created OR (created_at = $created AND id > $movement_id))
          AND po_id IS NOT $po
          AND voided_at IS NULL
        ORDER BY id LIMIT 1`,
      {
        container: movement.container_id,
        branch: movement.to_branch_id,
        storage: movement.to_storage_id,
        count: movement.count_code,
        pack: movement.pack_type,
        created: movement.created_at,
        movement_id: movement.id,
        po: poId,
      },
    )
    if (laterMovement) {
      throw new LedgerError(
        `Cannot reverse GRN safely: returned stock was affected by later ${laterMovement.movement_type} movement #${laterMovement.id}.`,
      )
    }
    const stock = get<{ qty_pcs: number }>(
      `SELECT qty_pcs FROM inventory
        WHERE container_id = $container AND branch_id = $branch
          AND storage_location_id = $storage AND count_code = $count AND pack_type = $pack`,
      {
        container: movement.container_id,
        branch: movement.to_branch_id,
        storage: movement.to_storage_id,
        count: movement.count_code,
        pack: movement.pack_type,
      },
    )
    if (!stock || stock.qty_pcs < movement.delta_pcs) {
      throw new LedgerError(
        `Cannot reverse GRN safely: ${movement.delta_pcs} returned MIX pcs are not available in the original location.`,
      )
    }
    applyDelta(
      {
        brand_id: movement.brand_id,
        container_id: movement.container_id,
        branch_id: movement.to_branch_id!,
        storage_location_id: movement.to_storage_id!,
        count_code: movement.count_code,
        pack_type: movement.pack_type,
      },
      -movement.delta_pcs,
    )
  }
  run(
    `UPDATE stock_movements SET voided_at = datetime('now')
      WHERE po_id = $id
        AND movement_type IN ('MT_RECEIVED','MT_QC_LOSS','MT_RETURN_MIX')
        AND voided_at IS NULL`,
    { id: poId },
  )
  run(`DELETE FROM mt_po_grn_differences WHERE po_id = $id`, { id: poId })
  run(
    `UPDATE mt_purchase_orders
        SET received_pcs = 0, qc_loss_pcs = 0, returned_pcs = 0,
            grn_number = NULL, grn_received_pcs = NULL, grn_qc_loss_pcs = NULL,
            grn_returned_pcs = NULL, grn_date = NULL, grn_recorded_at = NULL,
            grn_recorded_by = NULL, grn_reconciled_at = NULL, grn_reconciled_by = NULL,
            status = 'DISPATCHED', received_at = NULL, received_by_user_id = NULL,
            received_modified_at = datetime('now'), received_modified_by = $user
      WHERE id = $id`,
    { id: poId, user: userId ?? null },
  )
}

export function listPurchaseOrders(filters: StockFilters = {}): MtPurchaseOrder[] {
  const where: string[] = []
  const p: Record<string, unknown> = {}
  if (filters.brand_id) { where.push('po.brand_id = $brand_id'); p.brand_id = filters.brand_id }
  if (filters.container_id) { where.push('po.container_id = $container_id'); p.container_id = filters.container_id }
  if (filters.party_id) { where.push('po.party_id = $party_id'); p.party_id = filters.party_id }
  if (filters.branch_id) { where.push('po.branch_id = $branch_id'); p.branch_id = filters.branch_id }
  if (filters.status) { where.push('po.status = $status'); p.status = filters.status }
  if (filters.search) {
    where.push(`(po.po_number LIKE $search ESCAPE '\\' OR IFNULL(pt.name,'') LIKE $search ESCAPE '\\' OR IFNULL(po.invoice_number,'') LIKE $search ESCAPE '\\' OR IFNULL(po.grn_number,'') LIKE $search ESCAPE '\\')`)
    p.search = likeParam(filters.search)
  }
  const pos = all<MtPurchaseOrder>(
    `SELECT po.*, po.row_version AS rev, b.name AS brand_name, c.container_code, pt.name AS party_name,
            (SELECT MAX(m.movement_date) FROM stock_movements m
              WHERE m.po_id = po.id AND m.movement_type IN ('MT_RECEIVED','MT_QC_LOSS','MT_RETURN_MIX')
                AND m.voided_at IS NULL) AS grn_date,
            IFNULL((SELECT SUM(ABS(d.difference_pcs)) FROM mt_po_grn_differences d
                     WHERE d.po_id = po.id AND d.resolution IS NULL), 0) AS pending_difference_pcs,
            br.name AS branch_name, sl.name AS storage_name
       FROM mt_purchase_orders po
       JOIN brands b ON b.id = po.brand_id
       JOIN containers c ON c.id = po.container_id
       JOIN parties pt ON pt.id = po.party_id
       JOIN branches br ON br.id = po.branch_id
       JOIN storage_locations sl ON sl.id = po.storage_location_id
       WHERE po.voided_at IS NULL ${where.length ? 'AND ' + where.join(' AND ') : ''}
      ORDER BY (po.status = 'DISPATCHED') DESC, (po.status = 'RECEIVED') DESC,
               (po.status = 'GRN_PENDING') DESC, po.created_at DESC
      LIMIT 500`,
    p,
  )
  if (pos.length) {
    // ids come from our own query, so inlining them is safe and keeps this a
    // single round-trip (all() only accepts named params).
    const ids = pos.map((po) => Number(po.id)).join(',')
    const diffs = all<PoGrnDifference>(
      `SELECT po_id, component, receiving_pcs, grn_pcs, difference_pcs,
              resolution, resolved_at, resolved_by
         FROM mt_po_grn_differences
        WHERE po_id IN (${ids})
        ORDER BY po_id, component`,
    )
    const byPo = new Map<number, PoGrnDifference[]>()
    for (const d of diffs) {
      const list = byPo.get(d.po_id) ?? []
      list.push(d)
      byPo.set(d.po_id, list)
    }
    for (const po of pos) po.differences = byPo.get(po.id) ?? []
  }
  return pos
}

export function listPoLines(poId: number): PoLineRow[] {
  return all<PoLineRow>(
    `SELECT l.id, l.po_id, c.container_code, b.name AS brand_name,
            l.count_code, l.pack_type, br.code AS branch_code, sl.name AS storage_name,
            l.container_id, l.brand_id, l.branch_id, l.storage_location_id,
            l.dispatched_pcs, l.received_pcs, l.qc_loss_pcs, l.returned_pcs,
            i.id AS inventory_id, COALESCE(i.qty_pcs, 0) AS available_pcs,
            (SELECT MIN(m.movement_date) FROM stock_movements m
              WHERE m.po_id = l.po_id AND m.movement_type = 'MT_DISPATCH'
                AND m.voided_at IS NULL) AS movement_date
       FROM mt_po_lines l
       JOIN containers c ON c.id = l.container_id
       JOIN brands b ON b.id = l.brand_id
       JOIN branches br ON br.id = l.branch_id
       JOIN storage_locations sl ON sl.id = l.storage_location_id
       LEFT JOIN inventory i ON i.container_id = l.container_id
        AND i.branch_id = l.branch_id
        AND i.storage_location_id = l.storage_location_id
        AND i.count_code = l.count_code
        AND i.pack_type = l.pack_type
      WHERE l.po_id = $po_id AND l.superseded_at IS NULL
      ORDER BY (l.count_code = 'MIX'), l.count_code, c.container_code`,
    { po_id: poId },
  )
}

export function editDispatchedPo(
  poId: number,
  input: PoDispatchInput,
  userId: number,
  userRole: 'ADMIN' | 'OPERATOR' | 'VIEWER',
  expectedRev?: number | null,
): MutationResult {
  const currentPo = get<PurchaseOrderAuditRow>(`SELECT * FROM mt_purchase_orders WHERE id = $id`, { id: poId })
  if (!currentPo) throw new LedgerError(`PO #${poId} not found`)
  if (currentPo.voided_at) throw new LedgerError('Cannot edit a voided purchase order.')
  assertCorrectionPermission(currentPo.created_at, currentPo.created_by_user_id, userId, userRole, 'edit')
  if (currentPo.status === 'RECEIVED' && userRole !== 'ADMIN') {
    throw new LedgerError('Only admins can edit a PO after its GRN has been reconciled.')
  }
  const backup = createBackupSafe('before-po-edit')
  return mutate(userId, 'po', 'PO edited', () => {
    const po = get<PurchaseOrderAuditRow>(`SELECT * FROM mt_purchase_orders WHERE id = $id`, { id: poId })
    if (!po) throw new LedgerError(`PO #${poId} not found`)
    if (po.voided_at) throw new LedgerError('Cannot edit a voided purchase order.')
    bumpRowVersion('mt_purchase_orders', poId, expectedRev, `PO "${po.po_number}"`)
    assertCorrectionPermission(po.created_at, po.created_by_user_id, userId, userRole, 'edit')
    if (po.status === 'RECEIVED' && userRole !== 'ADMIN') {
      throw new LedgerError('Only admins can edit a PO after its GRN has been reconciled.')
    }
    const before = getPurchaseOrderSnapshot(poId)
    if (po.status === 'RECEIVED') reversePoReceipt(poId, userId)
    const party = get<{ channel: string }>(`SELECT channel FROM parties WHERE id = $id`, { id: input.party_id })
    if (!party || party.channel !== 'MT') throw new LedgerError('Select a valid Modern Trade party.')
    const poNumber = input.po_number.trim()
    if (!poNumber) throw new LedgerError('PO number is required.')
    const duplicate = get<{ id: number }>(
      `SELECT id FROM mt_purchase_orders WHERE po_number = $number COLLATE NOCASE AND id <> $id`,
      { number: poNumber, id: poId },
    )
    if (duplicate) throw new LedgerError(`PO number "${poNumber}" already exists.`)
    const lines = input.lines ?? []
    if (!lines.length) throw new LedgerError('PO must have at least one stock lot.')

    const oldDispatch = all<StockMovement>(
      `SELECT * FROM stock_movements
        WHERE po_id = $id AND movement_type = 'MT_DISPATCH' AND voided_at IS NULL`,
      { id: poId },
    )
    const oldDate = oldDispatch[0]?.movement_date ?? input.movement_date

    for (const movement of oldDispatch) {
      applyDelta(
        {
          brand_id: movement.brand_id,
          container_id: movement.container_id,
          branch_id: movement.from_branch_id!,
          storage_location_id: movement.from_storage_id!,
          count_code: movement.count_code,
          pack_type: movement.pack_type,
        },
        -movement.delta_pcs,
      )
    }
    run(
      `UPDATE stock_movements SET voided_at = datetime('now')
        WHERE po_id = $id AND movement_type = 'MT_DISPATCH' AND voided_at IS NULL`,
      { id: poId },
    )

    const dispatchLines: Array<{ src: InventoryRow; qty: number }> = []
    for (const line of lines) {
      const src = getInventoryById(line.inventory_id)
      const qty = roundPcs(line.qty_pcs)
      if (qty <= 0) throw new LedgerError('PO quantities must be greater than zero.')
      if (qty > src.qty_pcs) {
        throw new LedgerError(
          `Insufficient stock for ${src.container_code} · ${src.count_code}: only ${src.qty_pcs} pcs available.`,
        )
      }
      dispatchLines.push({ src, qty })
    }

    run(
      `UPDATE mt_po_lines SET superseded_at = datetime('now')
        WHERE po_id = $id AND superseded_at IS NULL`,
      { id: poId },
    )
    const totalPcs = dispatchLines.reduce((total, line) => total + line.qty, 0)
    const head = dispatchLines[0].src
    for (const { src, qty } of dispatchLines) {
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      )
      run(
        `INSERT INTO mt_po_lines
           (po_id, container_id, brand_id, branch_id, storage_location_id,
            count_code, pack_type, dispatched_pcs)
         VALUES
           ($po_id, $container_id, $brand_id, $branch_id, $storage_location_id,
            $count_code, $pack_type, $dispatched_pcs)`,
        {
          po_id: poId,
          container_id: src.container_id,
          brand_id: src.brand_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
          dispatched_pcs: qty,
        },
      )
      insertMovement({
        movement_type: 'MT_DISPATCH',
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        party_id: input.party_id,
        po_id: poId,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        movement_date: input.movement_date || oldDate,
        created_by_user_id: userId,
      })
    }
    run(
      `UPDATE mt_purchase_orders
          SET po_number = $number, invoice_number = $invoice, party_id = $party,
              container_id = $container, brand_id = $brand, branch_id = $branch,
              storage_location_id = $storage, count_code = $count, dispatched_pcs = $total,
              last_modified_at = datetime('now'), last_modified_by = $user
        WHERE id = $id`,
      {
        id: poId,
        number: poNumber,
        invoice: (input.invoice_number ?? '').trim() || null,
        party: input.party_id,
        container: head.container_id,
        brand: head.brand_id,
        branch: head.branch_id,
        storage: head.storage_location_id,
        count: head.count_code,
        total: totalPcs,
        user: userId,
      },
    )
    run(`UPDATE parties SET last_branch_id = $branch WHERE id = $party`, {
      branch: head.branch_id,
      party: input.party_id,
    })
    auditCorrection('MT_PO', poId, 'CORRECTED', userId, before, getPurchaseOrderSnapshot(poId))
    return { ok: true, backup: backup.name, moved_lines: dispatchLines.length }
  })
}



export function deleteDispatchedPo(poId: number, userId?: number): MutationResult & { restoredLines: PoLineRow[] } {
  const backup = createBackupSafe('before-po-delete')
  return mutate(userId, 'po', 'PO deleted', () => {
    const po = get<PurchaseOrderAuditRow>(`SELECT * FROM mt_purchase_orders WHERE id = $id`, { id: poId })
    if (!po) throw new LedgerError(`PO #${poId} not found`)
    if (po.voided_at) throw new LedgerError('Purchase order already voided.')
    const before = getPurchaseOrderSnapshot(poId)
    if (po.status === 'RECEIVED') reversePoReceipt(poId, userId)

    const lines = listPoLines(poId)
    for (const line of lines) {
      applyDelta(
        {
          brand_id: line.brand_id,
          container_id: line.container_id,
          branch_id: line.branch_id,
          storage_location_id: line.storage_location_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
        },
        line.dispatched_pcs,
      )
      insertMovement({
        movement_type: 'ADJUSTMENT',
        brand_id: line.brand_id,
        container_id: line.container_id,
        from_branch_id: line.branch_id,
        from_storage_id: line.storage_location_id,
        count_code: line.count_code,
        pack_type: line.pack_type,
        pack_qty: line.dispatched_pcs,
        delta_pcs: line.dispatched_pcs,
        reason: `PO ${po.po_number} deleted — dispatch reversed and stock restored`,
        movement_date: new Date().toISOString().slice(0, 10),
        created_by_user_id: userId ?? null,
        po_id: po.id,
      })
    }
    run(
      `UPDATE mt_purchase_orders
          SET voided_at = datetime('now'), last_modified_at = datetime('now'), last_modified_by = $user
        WHERE id = $id`,
      { id: poId, user: userId ?? null },
    )
    auditCorrection('MT_PO', poId, 'VOIDED', userId, before, getPurchaseOrderSnapshot(poId))
    return { ok: true, backup: backup.name, restoredLines: lines }
  })
}

export function runReconcile(): { ok: boolean; mismatches: Array<{ container_code: string; count_code: string; movement_sum: number; inventory_pcs: number }> } {
  const mismatches = all<{ container_code: string; count_code: string; movement_sum: number; inventory_pcs: number }>(
    `WITH mov AS (
        SELECT container_id, count_code, SUM(delta_pcs) AS movement_sum
          FROM stock_movements
        WHERE voided_at IS NULL
         GROUP BY container_id, count_code),
     inv AS (
        SELECT container_id, count_code, SUM(qty_pcs) AS inventory_pcs
          FROM inventory
         GROUP BY container_id, count_code)
    SELECT c.container_code, m.count_code, m.movement_sum, IFNULL(i.inventory_pcs, 0) AS inventory_pcs
      FROM mov m
      JOIN containers c ON c.id = m.container_id
      LEFT JOIN inv i ON i.container_id = m.container_id AND i.count_code = m.count_code
     WHERE m.movement_sum <> IFNULL(i.inventory_pcs, 0)
     LIMIT 50`,
  )
  return { ok: mismatches.length === 0, mismatches }
}

// ---------------------------------------------------------------------------
// Sale / Wastage history queries (grouped by txn_group)
// ---------------------------------------------------------------------------

export interface SaleSummaryRow {
  id: string
  movement_date: string
  invoice_number: string | null
  notes: string | null
  status: string
  party_id: number
  party_name: string | null
  party_channel: string | null
  total_pcs: number
  line_count: number
  created_at: string
  created_by_user_id: number | null
  created_by_username: string | null
  editable: boolean
  within_edit_window: boolean
  /** Optimistic-concurrency token: echo this back as `rev` when editing. */
  rev: number
}

export interface TransactionEditLine extends InventoryRow {
  transaction_qty_pcs: number
}

export interface SaleEditDetail {
  id: string
  party_id: number
  movement_date: string
  invoice_number: string | null
  notes: string | null
  status: string
  rev: number
  lines: TransactionEditLine[]
}

export interface WastageEditDetail {
  id: string
  movement_date: string
  reason: string
  invoice_number: string | null
  notes: string | null
  status: string
  rev: number
  lines: TransactionEditLine[]
}

function transactionEditLines(txnGroup: string, movementTypeSql: string): TransactionEditLine[] {
  return all<TransactionEditLine>(
    `SELECT i.*, b.name AS brand_name, c.container_code,
            br.name AS branch_name, br.code AS branch_code, sl.name AS storage_name,
            -SUM(m.delta_pcs) AS transaction_qty_pcs
       FROM stock_movements m
       JOIN inventory i ON i.container_id = m.container_id
        AND i.branch_id = m.from_branch_id
        AND i.storage_location_id = m.from_storage_id
        AND i.count_code = m.count_code
        AND i.pack_type = m.pack_type
       JOIN brands b ON b.id = i.brand_id
       JOIN containers c ON c.id = i.container_id
       JOIN branches br ON br.id = i.branch_id
       JOIN storage_locations sl ON sl.id = i.storage_location_id
      WHERE m.txn_group = $id AND m.voided_at IS NULL
        AND m.movement_type IN (${movementTypeSql})
      GROUP BY i.id
      ORDER BY br.code, sl.name, c.container_code, i.count_code`,
    { id: txnGroup },
  )
}

export function getSaleEditDetail(txnGroup: string): SaleEditDetail | null {
  const header = get<Omit<SaleEditDetail, 'lines'>>(
    `SELECT id, party_id, movement_date, invoice_number, notes, status, row_version AS rev
       FROM sale_records WHERE id = $id`,
    { id: txnGroup },
  )
  if (!header) return null
  return { ...header, lines: transactionEditLines(txnGroup, "'SALE_GT','SALE_MT','SALE_TWO_NO'") }
}

export function getWastageEditDetail(txnGroup: string): WastageEditDetail | null {
  const header = get<Omit<WastageEditDetail, 'lines'>>(
    `SELECT id, movement_date, reason, invoice_number, notes, status, row_version AS rev
       FROM wastage_records WHERE id = $id`,
    { id: txnGroup },
  )
  if (!header) return null
  return { ...header, lines: transactionEditLines(txnGroup, "'WASTAGE'") }
}

export function listSales(filters: StockFilters & { uid?: number } = {}): SaleSummaryRow[] {
  const where: string[] = []
  const p: Record<string, unknown> = {}
  if (filters.party_id) { where.push('sr.party_id = $party_id'); p.party_id = filters.party_id }
  if (filters.date_from) { where.push('sr.movement_date >= $date_from'); p.date_from = filters.date_from }
  if (filters.date_to) { where.push('sr.movement_date <= $date_to'); p.date_to = filters.date_to }
  if (filters.search) { where.push(`(sr.invoice_number LIKE $search OR IFNULL(sr.notes,'') LIKE $search OR pt.name LIKE $search)`); p.search = likeParam(filters.search) }
  if (filters.branch_id) {
    // Filter sales by branch via movements
    where.push(`sr.id IN (SELECT DISTINCT txn_group FROM stock_movements WHERE from_branch_id = $branch_id AND txn_group IS NOT NULL)`)
    p.branch_id = filters.branch_id
  }

  const rows = all<SaleSummaryRow>(
    `SELECT sr.id, sr.movement_date, sr.invoice_number, sr.notes, sr.status,
            sr.party_id, pt.name AS party_name, pt.channel AS party_channel,
            sr.total_pcs,
            (SELECT COUNT(*) FROM stock_movements sm WHERE sm.txn_group = sr.id AND sm.movement_type IN ('SALE_GT','SALE_MT','SALE_TWO_NO') AND sm.voided_at IS NULL) AS line_count,
            sr.created_at, sr.created_by_user_id, u.username AS created_by_username,
            CASE
              WHEN sr.status = 'VOIDED' THEN 0
              WHEN sr.created_by_user_id = $uid AND (julianday(datetime('now')) - julianday(sr.created_at)) <= 3 THEN 1
              WHEN (SELECT role FROM users WHERE id = $uid) = 'ADMIN' THEN 1
              ELSE 0
            END AS editable,
            CASE
              WHEN (julianday(datetime('now')) - julianday(sr.created_at)) <= 3 THEN 1
              ELSE 0
            END AS within_edit_window,
            sr.row_version AS rev
       FROM sale_records sr
       LEFT JOIN parties pt ON pt.id = sr.party_id
       LEFT JOIN users u ON u.id = sr.created_by_user_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY sr.movement_date DESC, sr.created_at DESC
       LIMIT 500`,
    { ...p, uid: filters.uid ?? 0 },
  )
  return rows
}

export interface WastageSummaryRow {
  id: string
  movement_date: string
  reason: string
  invoice_number: string | null
  notes: string | null
  status: string
  total_pcs: number
  line_count: number
  created_at: string
  created_by_user_id: number | null
  created_by_username: string | null
  editable: boolean
  within_edit_window: boolean
  /** Optimistic-concurrency token: echo this back as `rev` when editing. */
  rev: number
}

export function listWastage(filters: StockFilters & { uid?: number } = {}): WastageSummaryRow[] {
  const where: string[] = []
  const p: Record<string, unknown> = {}
  if (filters.date_from) { where.push('wr.movement_date >= $date_from'); p.date_from = filters.date_from }
  if (filters.date_to) { where.push('wr.movement_date <= $date_to'); p.date_to = filters.date_to }
  if (filters.search) { where.push(`(wr.invoice_number LIKE $search OR IFNULL(wr.notes,'') LIKE $search)`); p.search = likeParam(filters.search) }
  if (filters.branch_id) {
    where.push(`wr.id IN (SELECT DISTINCT txn_group FROM stock_movements WHERE from_branch_id = $branch_id AND txn_group IS NOT NULL)`)
    p.branch_id = filters.branch_id
  }
  if (filters.reason) { where.push('wr.reason = $reason'); p.reason = filters.reason }

  const rows = all<WastageSummaryRow>(
    `SELECT wr.id, wr.movement_date, wr.reason, wr.invoice_number, wr.notes, wr.status,
            wr.total_pcs,
            (SELECT COUNT(*) FROM stock_movements sm WHERE sm.txn_group = wr.id AND sm.movement_type = 'WASTAGE' AND sm.voided_at IS NULL) AS line_count,
            wr.created_at, wr.created_by_user_id, u.username AS created_by_username,
            CASE
              WHEN wr.status = 'VOIDED' THEN 0
              WHEN wr.created_by_user_id = $uid AND (julianday(datetime('now')) - julianday(wr.created_at)) <= 3 THEN 1
              WHEN (SELECT role FROM users WHERE id = $uid) = 'ADMIN' THEN 1
              ELSE 0
            END AS editable,
            CASE
              WHEN (julianday(datetime('now')) - julianday(wr.created_at)) <= 3 THEN 1
              ELSE 0
            END AS within_edit_window,
            wr.row_version AS rev
       FROM wastage_records wr
       LEFT JOIN users u ON u.id = wr.created_by_user_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY wr.movement_date DESC, wr.created_at DESC
       LIMIT 500`,
    { ...p, uid: filters.uid ?? 0 },
  )
  return rows
}

export { isMix, roundPcs, parseCount, toPieces, MIX, applyDelta, getInventoryById, insertMovement }

