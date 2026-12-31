// ============================================================================
// Avocado Stock Manager — shared domain types
// Used by BOTH the renderer (React) and the Electron main process (SQLite).
// Keep this file dependency-free (types only) so it compiles in both worlds.
// ============================================================================

/** Every IPC handler resolves to this envelope. */
export type IpcResult<T = unknown> = { ok: true; data: T } | { ok: false; error: string }

/** Special count code for unlabelled / mixed Modern Trade returns. */
export const MIX = 'MIX'

export type PackType =
  | 'BOX_4KG' // 4 kg box: pcs = boxes * count
  | 'CRATE_10KG' // 10 kg crate: pcs = crates * count * 2.5
  | 'LOOSE_KG' // loose / repacked: pcs entered directly (kg optional)
  | 'REPACK_MIX' // MIX returns from MT Receiving: pcs entered directly
  | 'MIX_BOX' // MIX stock physically held in boxes (count unknown)
  | 'MIX_CRATE' // MIX stock physically held in crates (count unknown)

export type MovementType =
  | 'IMPORT'
  | 'TRANSFER_OUT'
  | 'TRANSFER_IN'
  | 'MT_DISPATCH'
  | 'MT_RECEIVED'
  | 'MT_QC_LOSS'
  | 'MT_RETURN_MIX'
  | 'SALE_GT'
  | 'SALE_MT'
  | 'SALE_TWO_NO'
  | 'WASTAGE'
  | 'OPENING'
  | 'ADJUSTMENT'

export type StockStatus = 'ACTIVE' | 'EXHAUSTED'
export type PoStatus = 'DISPATCHED' | 'RECEIVED' | 'GRN_PENDING' | 'RECONCILED'
export type GrnComponent = 'ACCEPTED' | 'QC' | 'RETURNED'
export type GrnResolution = 'ACCEPTED' | 'WASTAGE'
export type Channel = 'MT' | 'GT' | 'TWO_NO'
export type StorageType = 'COLD_STORAGE' | 'WAREHOUSE'
export type WastageReason = 'RIPENING' | 'DAMAGED' | 'TRANSIT' | 'QC' | 'OTHER'

// ---------------------------------------------------------------------------
// Masters
// ---------------------------------------------------------------------------

export interface Brand {
  id: number
  name: string
  created_at: string
  container_count?: number
}

export interface Branch {
  id: number
  name: string
  code: string
}

export interface StorageLocation {
  id: number
  branch_id: number
  name: string
  type: StorageType
}

export interface CountSize {
  code: string // '10'..'38' or 'MIX'
  is_mix: number // 1 | 0
  sort_order: number
}

export interface Party {
  id: number
  name: string
  channel: Channel
  default_branch_id: number | null
  last_branch_id: number | null
  default_branch_name?: string
  last_branch_name?: string
  /** Legacy branch-specific party may be linked under a shared MT party. */
  parent_party_id?: number | null
  parent_party_name?: string | null
  /** Branches explicitly linked to this party (Modern Trade multi-branch). */
  branch_ids?: number[]
}

export interface Container {
  id: number
  container_code: string
  brand_id: number
  arrival_date: string
  notes: string | null
  brand_name?: string
  stock_pcs?: number
}

// ---------------------------------------------------------------------------
// Inventory & ledger
// ---------------------------------------------------------------------------

/** A row of the materialized `inventory` table (pcs balance per key). */
export interface InventoryRow {
  id: number
  brand_id: number
  updated_at?: string
  container_id: number
  branch_id: number
  storage_location_id: number
  count_code: string
  pack_type: PackType
  qty_pcs: number
  /** Whole packages held by this lot (MIX stock counted in boxes/crates). */
  qty_packs: number
  /** Physical pieces per package when known (null = count unknown, packs only). */
  pcs_per_pack: number | null
  status: StockStatus
  brand_name?: string
  container_code?: string
  branch_name?: string
  branch_code?: string
  storage_name?: string
}

/** A row of `stock_movements` (append-only ledger). */
export interface StockMovement {
  id: number
  movement_type: MovementType
  brand_id: number
  container_id: number
  from_branch_id: number | null
  from_storage_id: number | null
  to_branch_id: number | null
  to_storage_id: number | null
  party_id: number | null
  po_id: number | null
  count_code: string
  pack_type: PackType
  pack_qty: number | null
  loose_kg: number | null
  delta_pcs: number // signed: +receipts/transfers-in, -deductions
  reason: string | null
  movement_date: string
  created_at: string
  // Joined display fields
  brand_name?: string
  container_code?: string
  party_name?: string
  from_branch_name?: string
  to_branch_name?: string
  from_storage_name?: string
  to_storage_name?: string
  po_number?: string
  created_by_username?: string
  invoice_number?: string | null
  txn_group?: string | null
  voided_at?: string | null
}

// ---------------------------------------------------------------------------
// Modern Trade PO / GRN
// ---------------------------------------------------------------------------

export interface MtPurchaseOrder {
  id: number
  po_number: string
  invoice_number: string | null
  party_id: number
  container_id: number
  brand_id: number
  branch_id: number
  storage_location_id: number
  count_code: string
  dispatched_pcs: number
  received_pcs: number
  qc_loss_pcs: number
  returned_pcs: number
  /** GRN step — what the Modern Trade party raised against this PO. */
  grn_number: string | null
  grn_received_pcs: number | null
  grn_qc_loss_pcs: number | null
  grn_returned_pcs: number | null
  grn_recorded_at: string | null
  grn_reconciled_at: string | null
  status: PoStatus
  created_at: string
  created_by_user_id?: number | null
  received_at?: string | null
  received_by_user_id?: number | null
  received_modified_at?: string | null
  received_modified_by?: number | null
  grn_date?: string | null
  /** Unresolved GRN-vs-Receiving variance still awaiting accept / wastage. */
  pending_difference_pcs?: number
  differences?: PoGrnDifference[]
  // Joined display fields
  brand_name?: string
  container_code?: string
  party_name?: string
  branch_name?: string
  storage_name?: string
}

// ---------------------------------------------------------------------------
// IPC payloads (renderer -> main)
// ---------------------------------------------------------------------------

export interface ImportInput {
  brand_id: number
  container_code: string
  arrival_date: string
  notes: string | null
  branch_id: number
  storage_location_id: number
  lines: Array<{
    count_code: string
    pack_type: PackType
    pack_qty: number | null
    loose_kg: number | null
    pcs: number
  }>
}

export interface TransferInput {
  inventory_id: number
  qty_pcs: number
  to_branch_id: number
  to_storage_location_id: number
  movement_date: string
  notes: string | null
}

/** One lot line in a bulk transfer (multiple brands/containers/counts). */
export interface TransferLineInput {
  inventory_id: number
  qty_pcs: number
}

export interface BulkTransferInput {
  lines: TransferLineInput[]
  to_branch_id: number
  to_storage_location_id: number
  movement_date: string
  notes: string | null
}

/** A row of the transfer history (TRANSFER_OUT + its paired TRANSFER_IN). */
export interface TransferHistoryRow {
  id: number
  movement_date: string
  brand_name: string
  container_code: string
  count_code: string
  pack_type: PackType
  qty_pcs: number
  from_branch: string
  from_code: string
  to_branch: string | null
  to_storage: string | null
  notes: string | null
}

/** One lot line in a multi-lot MT PO dispatch. */
export interface PoDispatchLineInput {
  inventory_id: number
  qty_pcs: number
}

export interface PoDispatchInput {
  po_number: string
  /** Optional Tally invoice number for easy reconciliation. */
  invoice_number?: string | null
  party_id: number
  /**
   * Multi-lot dispatch: one row per stock lot (any brand/container/count),
   * all booked into a single PO. When omitted, the legacy single-lot
   * `inventory_id` + `qty_pcs` pair is used.
   */
  lines?: PoDispatchLineInput[]
  inventory_id?: number
  qty_pcs?: number
  movement_date: string
}

/** A row of mt_po_lines joined with display names. */
export interface PoLineRow {
  id: number
  po_id: number
  container_id: number
  brand_id: number
  branch_id: number
  storage_location_id: number
  container_code: string
  brand_name: string
  count_code: string
  pack_type: PackType
  branch_code: string
  storage_name: string
  dispatched_pcs: number
  received_pcs: number
  qc_loss_pcs: number
  returned_pcs: number
  inventory_id?: number | null
  available_pcs?: number
  movement_date?: string | null
}

/** Step 2 — our Receiving record against a dispatched PO. */
export interface PoReceivingInput {
  po_id: number
  received_pcs: number
  qc_loss_pcs: number
  returned_pcs: number
  movement_date: string
  invoice_number?: string | null
}

/** Step 3 — the party's GRN, verified against our Receiving record. */
export interface PoGrnInput {
  po_id: number
  /** The GRN number the Modern Trade party raised against this PO. */
  grn_number?: string | null
  received_pcs: number
  qc_loss_pcs: number
  returned_pcs: number
  movement_date: string
}

/** One GRN-vs-Receiving variance line (unresolved until accepted or wasted). */
export interface PoGrnDifference {
  po_id: number
  component: GrnComponent
  receiving_pcs: number
  grn_pcs: number
  difference_pcs: number
  resolution: GrnResolution | null
  resolved_at: string | null
  resolved_by: number | null
}

/** Convert MIX stock between pcs and physical boxes / crates. */
export interface MixPackConversionInput {
  inventory_id: number
  /** pcs → packs, or packs → pcs. */
  direction: 'TO_PACKS' | 'TO_PCS'
  /** Physical pieces inside one box/crate (required when packs hold unknown pcs). */
  pcs_per_pack?: number | null
  /** Packs to convert (direction = TO_PACKS). */
  packs?: number | null
  /** Pieces to convert (direction = TO_PCS). */
  pcs?: number | null
  /** Target pack type when converting pcs into packs. */
  pack_type?: 'MIX_BOX' | 'MIX_CRATE'
  movement_date: string
  notes?: string | null
}

/** One line in a multi-line sale. */
export interface SaleLineInput {
  inventory_id: number
  qty_pcs: number
}

/** Multi-line sale input (for new API). */
export interface SaleInputMulti {
  lines: SaleLineInput[]
  party_id: number
  movement_date: string
  invoice_number: string | null
  notes: string | null
}

/** Legacy single-line sale input (for backward compat). */
export interface SaleInput {
  inventory_id: number
  qty_pcs: number
  party_id: number
  movement_date: string
  notes: string | null
}

/** One line in a multi-line wastage. */
export interface WastageLineInput {
  inventory_id: number
  qty_pcs: number
}

/** Multi-line wastage input (for new API). */
export interface WastageInputMulti {
  lines: WastageLineInput[]
  reason: WastageReason
  movement_date: string
  invoice_number?: string | null
  notes: string | null
}

/** Legacy single-line wastage input (for backward compat). */
export interface WastageInput {
  inventory_id: number
  qty_pcs: number
  reason: WastageReason
  movement_date: string
  notes: string | null
}

export interface MasterInput {
  id?: number
  name?: string
  code?: string
  type?: StorageType
  channel?: Channel
  default_branch_id?: number | null
  count_code?: string
}

/** Container with available stock, for filtered dropdowns. */
export interface AvailableContainer {
  container_id: number
  container_code: string
  brand_name: string
  available_pcs: number
  counts: string // e.g. "20×1,200 | 24×800 | MIX×120"
}

/** Generic filter used by dashboard / movements queries. */
export interface StockFilters {
  brand_id?: number | null
  container_id?: number | null
  party_id?: number | null
  branch_id?: number | null
  storage_location_id?: number | null
  count_code?: string | null
  channel?: Channel | null
  movement_type?: MovementType | ''
  date_from?: string | null // 'YYYY-MM-DD' inclusive
  date_to?: string | null // 'YYYY-MM-DD' inclusive
  search?: string | null
  include_zero?: boolean
}

// ---------------------------------------------------------------------------
// Transfer Note types (client-side mirror of server types)
// ---------------------------------------------------------------------------

/**
 * Transfer note lifecycle:
 *   IN_TRANSIT — created; stock left the source and awaits the signed copy
 *   ON_HOLD    — received short; the difference is still in transit
 *   COMPLETED  — everything sent arrived and was posted at the destination
 *   CLOSED     — received and the difference fully resolved (returned or damaged)
 *   CANCELLED  — voided; the stock went back to the source lot
 */
export type TransferNoteStatus =
  | 'IN_TRANSIT'
  | 'ON_HOLD'
  | 'COMPLETED'
  | 'CLOSED'
  | 'CANCELLED'

/** How a shortfall left on a note was settled. */
export type TransferHoldDisposition = 'RETURNED_TO_ORIGIN' | 'DAMAGE_IN_TRANSIT'

export interface TransferNoteLineInput {
  inventory_id: number
  qty_pcs: number
}

export interface CreateTransferNoteInput {
  lines: TransferNoteLineInput[]
  from_branch_id: number
  from_storage_location_id: number
  to_branch_id: number
  to_storage_location_id: number
  movement_date: string
  notes?: string | null
  vehicle_no?: string | null
  driver_name?: string | null
}

export interface ConfirmTransferNoteInput {
  received_by_name: string
  movement_date: string
  /** Tick meaning "everything arrived exactly as written on the transfer note". */
  all_ok?: boolean
  /** Receiver's remarks written on the signed copy. */
  received_notes?: string | null
  lines: Array<{
    inventory_id: number
    received_pcs: number
  }>
}

/** Resolve the difference left on a note: back to origin, or written off as transit damage. */
export interface ResolveTransferHoldInput {
  lines: Array<{
    line_id: number
    returned_pcs?: number
    damaged_pcs?: number
    notes?: string | null
  }>
  movement_date: string
}

/** Edit a note header (date, remarks, vehicle, driver) before it is closed. */
export interface UpdateTransferNoteInput {
  movement_date?: string
  notes?: string | null
  vehicle_no?: string | null
  driver_name?: string | null
}

/** In-transit / on-hold totals for the transfers screen. */
export interface TransferHoldSummary {
  in_transit_notes: number
  on_hold_notes: number
  in_transit_pcs: number
  on_hold_pcs: number
}

export interface TransferNote {
  id: number
  note_no: string
  from_branch_id: number
  from_storage_id: number
  to_branch_id: number
  to_storage_id: number
  movement_date: string
  notes: string | null
  vehicle_no?: string | null
  driver_name?: string | null
  receiver_name?: string | null
  status: TransferNoteStatus
  created_at: string
  created_by_user_id: number | null
  completed_at: string | null
  completed_by_user_id: number | null
  received_by_name: string | null
  received_at: string | null
  received_movement_date?: string | null
  received_notes: string | null
  all_ok: number
  hold_pcs: number
  resolved_at: string | null
  resolved_by_user_id: number | null
  cancel_reason: string | null
  voided_at: string | null
  created_by_username?: string | null
  resolved_by_username?: string | null
  from_branch_name?: string
  from_storage_name?: string
  to_branch_name?: string
  to_storage_name?: string
}

export interface TransferNoteLine {
  id: number
  note_id: number
  inventory_id: number
  brand_id: number
  container_id: number
  count_code: string
  pack_type: PackType
  from_branch_id: number
  from_storage_id: number
  sent_pcs: number
  received_pcs: number | null
  pack_qty: number | null
  hold_pcs: number
  returned_pcs: number
  damaged_pcs: number
  settled_at: string | null
  settlement_notes: string | null
  brand_name?: string
  container_code?: string
}

export interface TransferNotePhoto {
  id: number
  note_id: number
  filename: string
  content_type: string
  size_bytes: number
  uploaded_by: number | null
  created_at: string
}
