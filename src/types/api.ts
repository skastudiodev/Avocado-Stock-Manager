 // Typed shape of the preload bridge exposed as window.api, plus renderer-side
// mirrors of main-process return types (kept structural to avoid importing
// electron-bound modules into the renderer graph).
import type {
  AvailableContainer, Brand, Branch, BulkTransferInput, Container, CountSize,
  ImportInput, InventoryRow, IpcResult, MasterInput, MtPurchaseOrder, Party, Channel,
  PoDispatchInput, PoLineRow, SaleInput, StockFilters, StockMovement,
  GrnComponent, GrnResolution,
  StorageLocation,
  TransferHistoryRow, TransferInput, WastageInput,
  TransferNote, TransferNoteLine, TransferNotePhoto, TransferNoteStatus,
  TransferHoldSummary,
  CreateTransferNoteInput, ConfirmTransferNoteInput,
  ResolveTransferHoldInput, UpdateTransferNoteInput,
} from './inventory'

export interface PartyBranchHint {
  branch_id: number | null
  storage_location_id: number | null
  source: 'default' | 'recent' | null
}

export interface PartyImportRow {
  row_number: number
  name: string
  channel: Channel
  branch_code: string
}

export interface PartyImportResult {
  imported: number
  skipped_duplicates: number
  duplicate_names: string[]
}

export interface MutationAck {
  ok: boolean
  backup?: string
  container_id?: number
  po_id?: number
}

export interface BackupInfo {
  file: string
  name: string
  size_bytes: number
  created_at: string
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

export interface ContainerCodeStatus {
  exists: boolean
  same_brand?: boolean
  brand_name?: string
  arrival_date?: string
  stock_pcs?: number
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

export interface StockApi {
  brands: {
    list(): Promise<IpcResult<Brand[]>>
    upsert(input: MasterInput): Promise<IpcResult<Brand>>
    remove(id: number): Promise<IpcResult<undefined>>
  }
  branches: {
    list(): Promise<IpcResult<Branch[]>>
    upsert(input: MasterInput): Promise<IpcResult<Branch>>
    remove(id: number): Promise<IpcResult<undefined>>
  }
  storage: {
    list(branchId: number | null): Promise<IpcResult<StorageLocation[]>>
    upsert(input: MasterInput & { branch_id: number }): Promise<IpcResult<StorageLocation>>
    remove(id: number): Promise<IpcResult<undefined>>
  }
  parties: {
    list(): Promise<IpcResult<Party[]>>
    upsert(input: MasterInput & { default_branch_id?: number | null; branch_ids?: number[] }): Promise<IpcResult<Party>>
    import(parties: PartyImportRow[]): Promise<IpcResult<PartyImportResult>>
    remove(id: number): Promise<IpcResult<undefined>>
    branchHint(partyId: number): Promise<IpcResult<PartyBranchHint>>
    /** Branch ids where this party operates (default + last + movement history). */
    branches(partyId: number): Promise<IpcResult<number[]>>
  }
  counts: {
    list(): Promise<IpcResult<CountSize[]>>
    add(code: string): Promise<IpcResult<CountSize>>
    remove(code: string): Promise<IpcResult<undefined>>
  }
  containers: {
    list(): Promise<IpcResult<Container[]>>
    codeStatus(code: string): Promise<IpcResult<ContainerCodeStatus>>
  }
  stock: {
    import(input: ImportInput): Promise<IpcResult<MutationAck>>
    transfer(input: TransferInput): Promise<IpcResult<MutationAck>>
    bulkTransfer(input: BulkTransferInput): Promise<IpcResult<MutationAck>>
    transferHistory(): Promise<IpcResult<TransferHistoryRow[]>>
    /** Create a transfer note (stock leaves the source and goes in transit). */
    createTransferNote(input: CreateTransferNoteInput): Promise<IpcResult<{ ok: true; note_id: number; note_no: string }>>
    /** Destination confirms: all_ok tick, or the quantity that actually arrived. */
    confirmTransferNote(input: ConfirmTransferNoteInput & { note_id: number }): Promise<IpcResult<MutationAck & { status?: TransferNoteStatus; received_pcs?: number; hold_pcs?: number }>>
    /** "Received correctly" tick — posts TRANSFER_IN for everything dispatched. */
    completeTransferNote(note_id: number, received_by_name?: string | null): Promise<IpcResult<MutationAck & { status?: TransferNoteStatus; hold_pcs?: number }>>
    /** Settle the difference left on a note: returned to origin or damaged in transit. */
    resolveTransferHold(note_id: number, input: ResolveTransferHoldInput): Promise<IpcResult<MutationAck & { status?: TransferNoteStatus; hold_pcs?: number; returned_pcs?: number; damaged_pcs?: number }>>
    /** Edit a note header (owner within 3 days, admin anytime). */
    updateTransferNote(note_id: number, input: UpdateTransferNoteInput): Promise<IpcResult<MutationAck>>
    /** Void a note and put the stock back on the source lots. */
    cancelTransferNote(note_id: number, reason?: string | null): Promise<IpcResult<MutationAck & { restored_pcs?: number }>>
    /** List transfer notes with optional filters. */
    listTransferNotes(filters?: {
      status?: TransferNoteStatus | null
      branch_id?: number | null
      direction?: 'from' | 'to' | null
      open_only?: boolean
      limit?: number
    }): Promise<IpcResult<Array<TransferNote & { lines: TransferNoteLine[]; photos: TransferNotePhoto[] }>>>
    /** In-transit / on-hold totals. */
    transferHoldSummary(): Promise<IpcResult<TransferHoldSummary>>
    /** Get a single transfer note with lines and photos. */
    getTransferNote(note_id: number): Promise<IpcResult<TransferNote & { lines: TransferNoteLine[]; photos: TransferNotePhoto[] }>>
    /** Upload the photo/scan of the signed transfer copy. */
    uploadTransferNotePhoto(params: {
      note_id: number
      filename: string
      content_type: string
      size_bytes: number
      base64: string
    }): Promise<IpcResult<{ ok: true; filename: string; size_bytes: number }>>
    /** Remove an attached photo (admin or the uploader). */
    deleteTransferNotePhoto(photo_id: number): Promise<IpcResult<undefined>>
    /** Full URL to fetch a stored transfer-note photo. */
    getPhoto(note_id: number, filename: string): Promise<string>
    sale(input: {
      inventory_id: number
      qty_pcs: number
      party_id: number
      movement_date: string
      notes: string | null
    }): Promise<IpcResult<MutationAck>>
    wastage(input: WastageInput): Promise<IpcResult<MutationAck>>
    inventory(filters: StockFilters): Promise<IpcResult<InventoryRow[]>>
    availableContainers(
      branchId: number,
      storageId: number | null,
    ): Promise<IpcResult<AvailableContainer[]>>
    containerLines(
      containerId: number,
      branchId: number,
      storageId: number | null,
    ): Promise<IpcResult<InventoryRow[]>>
  }
  po: {
    dispatch(input: PoDispatchInput): Promise<IpcResult<MutationAck>>
    receipt(input: {
      po_id: number
      received_pcs: number
      qc_loss_pcs: number
      returned_pcs: number
      movement_date: string
      invoice_number?: string | null
    }): Promise<IpcResult<MutationAck>>
    /** Step 2 — record our Receiving against a dispatched PO. */
    receiving(input: {
      po_id: number
      received_pcs: number
      qc_loss_pcs: number
      returned_pcs: number
      movement_date: string
      invoice_number?: string | null
    }): Promise<IpcResult<MutationAck>>
    /** Step 3 — record the party's GRN, verified against our Receiving. */
    grn(input: {
      po_id: number
      grn_number?: string | null
      received_pcs: number
      qc_loss_pcs: number
      returned_pcs: number
      movement_date: string
    }): Promise<IpcResult<MutationAck & { pending_differences?: number }>>
    /** Resolve one pending GRN-vs-Receiving difference as Accepted or Wastage. */
    resolveGrnDifference(poId: number, input: {
      component: GrnComponent
      resolution: GrnResolution
      movement_date: string
    }): Promise<IpcResult<MutationAck>>
    list(filters: StockFilters): Promise<IpcResult<MtPurchaseOrder[]>>
    lines(poId: number): Promise<IpcResult<PoLineRow[]>>
    update(poId: number, input: PoDispatchInput): Promise<IpcResult<MutationAck>>
    updateReceiving(poId: number, input: {
      received_pcs: number
      qc_loss_pcs: number
      returned_pcs: number
      movement_date: string
      invoice_number?: string | null
    }): Promise<IpcResult<MutationAck>>
    deleteReceiving(poId: number): Promise<IpcResult<MutationAck>>
    /** Delete a DISPATCHED PO (not yet GRN'd) and restore its stock. */
    delete(poId: number): Promise<IpcResult<MutationAck & { restoredLines: PoLineRow[] }>>
  }
  movements: {
    list(filters: StockFilters): Promise<IpcResult<StockMovement[]>>
  }
  dashboard: {
    get(filters: StockFilters): Promise<IpcResult<DashboardData>>
  }
  backups: {
    create(tag: string): Promise<IpcResult<string>>
    list(): Promise<IpcResult<BackupInfo[]>>
  }
  app: {
    info(): Promise<IpcResult<{ db_path: string }>>
  }
  reconcile: {
    run(): Promise<IpcResult<ReconcileResult>>
  }
}

// Re-export common data types the UI works with.
export type {
  InventoryRow, StockMovement, MtPurchaseOrder, PoLineRow, AvailableContainer,
  Brand, Branch, Party, Container, CountSize, StorageLocation,
  TransferInput, BulkTransferInput, TransferLineInput, TransferHistoryRow,
  TransferNote, TransferNoteLine, TransferNotePhoto, TransferNoteStatus,
  TransferHoldSummary,
  CreateTransferNoteInput, ConfirmTransferNoteInput,
  ResolveTransferHoldInput, UpdateTransferNoteInput,
  PoDispatchLineInput,
  SaleInput, WastageInput, ImportInput, MasterInput,
  StockFilters, Channel, MovementType, PackType, WastageReason,
} from './inventory'
