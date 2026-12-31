// ============================================================================
// Avocado Stock Manager — shared domain types (Server version)
// Extends the client types with: users/roles, multi-line sales & wastage,
// invoice_number on sales/wastage, and created_by audit fields.
// ============================================================================

/** Special count code for unlabelled / mixed Modern Trade returns. */
export const MIX = 'MIX'

export type PackType =
  | 'BOX_4KG'
  | 'CRATE_10KG'
  | 'LOOSE_KG'
  | 'REPACK_MIX'
  /** MIX stock physically held in boxes — counted in boxes, pcs only when known. */
  | 'MIX_BOX'
  /** MIX stock physically held in crates — counted in crates, pcs only when known. */
  | 'MIX_CRATE'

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
/**
 * Modern Trade lifecycle:
 *   DISPATCHED   — goods left us, awaiting our Receiving entry
 *   RECEIVED     — Receiving recorded, awaiting the party's GRN
 *   GRN_PENDING  — GRN recorded, differences vs Receiving still unresolved
 *   RECONCILED   — GRN accepted and every difference resolved — closed
 */
export type PoStatus = 'DISPATCHED' | 'RECEIVED' | 'GRN_PENDING' | 'RECONCILED'
export type GrnComponent = 'ACCEPTED' | 'QC' | 'RETURNED'
export type GrnResolution = 'ACCEPTED' | 'WASTAGE'
export type Channel = 'MT' | 'GT' | 'TWO_NO'
export type StorageType = 'COLD_STORAGE' | 'WAREHOUSE'
export type WastageReason = 'RIPENING' | 'DAMAGED' | 'TRANSIT' | 'QC' | 'OTHER'

// ---------------------------------------------------------------------------
// Users & Roles
// ---------------------------------------------------------------------------

export type UserRole = 'ADMIN' | 'OPERATOR' | 'VIEWER'

export interface User {
  id: number
  username: string
  role: UserRole
  full_name: string | null
  is_active: number
  created_at: string
  last_login: string | null
}

export interface SafeUser extends Omit<User, 'password_hash'> {}

export interface UserCreateInput {
  username: string
  password: string
  role: UserRole
  full_name?: string | null
}

export interface UserUpdateInput {
  role?: UserRole
  full_name?: string | null
  is_active?: 0 | 1
  password?: string
}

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
  branch_name?: string
}

export interface CountSize {
  code: string
  is_mix: number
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
  delta_pcs: number
  reason: string | null
  movement_date: string
  created_at: string
  created_by_user_id: number | null
  invoice_number: string | null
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
  /** Receiving step — what our operator physically recorded. */
  received_pcs: number
  qc_loss_pcs: number
  returned_pcs: number
  /** GRN step — what the Modern Trade party raised against this PO. */
  grn_number: string | null
  grn_received_pcs: number | null
  grn_qc_loss_pcs: number | null
  grn_returned_pcs: number | null
  grn_date: string | null
  grn_recorded_at: string | null
  grn_reconciled_at: string | null
  status: PoStatus
  created_at: string
  received_at?: string | null
  created_by_user_id?: number | null
  received_by_user_id?: number | null
  received_modified_at?: string | null
  received_modified_by?: number | null
  /** Unresolved GRN-vs-Receiving variance still awaiting accept / wastage. */
  pending_difference_pcs?: number
  differences?: PoGrnDifference[]
  /**
   * Optimistic-concurrency token. Every edit sends this back as `rev`; if the
   * row changed underneath us the server answers 409 instead of overwriting.
   */
  rev?: number
  // Joined display fields
  brand_name?: string
  container_code?: string
  party_name?: string
  branch_name?: string
  storage_name?: string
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

// ---------------------------------------------------------------------------
// IPC/REST payloads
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

// ---------------------------------------------------------------------------
// Transfer Notes
// ---------------------------------------------------------------------------

/**
 * Transfer note lifecycle:
 *   IN_TRANSIT — created; stock left the source and is awaiting the signed copy
 *   ON_HOLD    — received short; the difference is still in transit and must be resolved
 *   COMPLETED  — everything sent arrived and was posted at the destination
 *   CLOSED     — received and the difference fully resolved (returned or damaged)
 *   CANCELLED  — admin voided the note; the stock went back to the source lot
 */
export type TransferNoteStatus =
  | 'IN_TRANSIT'
  | 'ON_HOLD'
  | 'COMPLETED'
  | 'CLOSED'
  | 'CANCELLED'

/** How the difference left on a note was settled (a shortfall may be split across both). */
export interface TransferSettlement {
  returned_pcs: number
  damaged_pcs: number
}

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
  /** Tick meaning "everything arrived exactly as on the transfer note". */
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
  /** Per-line settlement. Lines left at 0 stay on hold. */
  lines: Array<{
    line_id: number
    returned_pcs?: number
    damaged_pcs?: number
    notes?: string | null
  }>
  movement_date: string
}

/** Admin edit of a note header (vehicle, driver, date, remarks) before it is closed. */
export interface UpdateTransferNoteInput {
  movement_date?: string
  notes?: string | null
  vehicle_no?: string | null
  driver_name?: string | null
}

export interface TransferNote {
  id: number
  /** Optimistic-concurrency token; send it back as `rev` when editing a note. */
  rev?: number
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

/** One lot line in a multi-lot MT PO dispatch. qty is ALWAYS in pcs. */
export interface PoDispatchLineInput {
  inventory_id: number
  qty_pcs: number
}

export interface PoDispatchInput {
  po_number: string
  /** Optional Tally invoice number for easy reconciliation. */
  invoice_number?: string | null
  party_id: number
  /** Multi-lot dispatch: one row per stock lot, all in pcs. */
  lines?: PoDispatchLineInput[]
  inventory_id?: number
  qty_pcs?: number
  movement_date: string
}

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

export interface PoReceiptInput {
  po_id: number
  received_pcs: number
  qc_loss_pcs: number
  returned_pcs: number
  movement_date: string
  /** Optional Tally invoice number to record at GRN time. */
  invoice_number?: string | null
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

// ---------------------------------------------------------------------------
// Sales (multi-line, GT / TWO_NO parties; qty entered in pcs per line)
// ---------------------------------------------------------------------------

export interface SaleLineInput {
  inventory_id: number
  qty_pcs: number
}

export interface SaleInput {
  /** Multi-line: one row per stock lot. */
  lines: SaleLineInput[]
  party_id: number
  movement_date: string
  /** Invoice number (Tally / party invoice reference). */
  invoice_number: string | null
  notes: string | null
}

export interface SaleRow {
  id: number
  movement_date: string
  invoice_number: string | null
  notes: string | null
  party_id: number
  party_name: string | null
  party_channel: Channel | null
  total_pcs: number
  line_count: number
  created_at: string
  created_by_user_id: number | null
  created_by_username: string | null
  /** true when within the 3-day edit window OR requester is admin */
  editable: boolean
  within_edit_window: boolean
}

// ---------------------------------------------------------------------------
// Wastage (multi-line; optional invoice number; reason required)
// ---------------------------------------------------------------------------

export interface WastageLineInput {
  inventory_id: number
  qty_pcs: number
}

export interface WastageInput {
  /** Multi-line: one row per stock lot. */
  lines: WastageLineInput[]
  reason: WastageReason
  movement_date: string
  /** Optional invoice / credit-note reference. */
  invoice_number?: string | null
  notes: string | null
}

export interface WastageRow {
  id: number
  movement_date: string
  reason: WastageReason | string
  invoice_number: string | null
  notes: string | null
  total_pcs: number
  line_count: number
  created_at: string
  created_by_user_id: number | null
  created_by_username: string | null
  editable: boolean
  within_edit_window: boolean
}

/** Legacy single-line input kept for backward compatibility. */
export interface SaleLegacyInput {
  inventory_id: number
  qty_pcs: number
  party_id: number
  movement_date: string
  notes: string | null
}

export interface WastageLegacyInput {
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
  counts: string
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
  status?: PoStatus | ''
  movement_type?: MovementType | ''
  date_from?: string | null
  date_to?: string | null
  search?: string | null
  include_zero?: boolean
  limit?: number
  reason?: WastageReason | null
}

// ---------------------------------------------------------------------------
// API response envelopes
// ---------------------------------------------------------------------------

export interface ApiResponse<T = unknown> {
  ok: boolean
  data?: T
  error?: string
  meta?: Record<string, unknown>
}

export interface MutationResult {
  ok: boolean
  backup?: string
  error?: string
  moved_lines?: number
}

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

export interface BackupInfo {
  file: string
  name: string
  size_bytes: number
  created_at: string
}

export interface ReconcileResult {
  ok: boolean
  mismatches: Array<{
    container_code: string
    count_code: string
    movement_sum: number
    inventory_pcs: number
  }>
}