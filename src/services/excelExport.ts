// ============================================================================
// Excel export via SheetJS (xlsx). Builds one workbook with multiple sheets
// from whatever filtered data the current view holds.
// ============================================================================

import * as XLSX from 'xlsx'
import type { InventoryRow, MtPurchaseOrder, StockMovement } from '../types/inventory'
import { piecesTo4kgBoxes, piecesTo10kgCrates } from './conversions'
import { MOVEMENT_LABELS } from './ledgerService'

export interface ExportPayload {
  title: string
  inventory?: InventoryRow[]
  movements?: StockMovement[]
  pos?: MtPurchaseOrder[]
}

function autoWidth(rows: Record<string, unknown>[]): XLSX.ColInfo[] {
  if (!rows.length) return []
  const keys = Object.keys(rows[0])
  return keys.map((k) => {
    const w = Math.max(
      k.length + 2,
      ...rows.slice(0, 500).map((r) => String(r[k] ?? '').length + 2),
    )
    return { wch: Math.min(w, 42) }
  })
}

export function exportWorkbook(payload: ExportPayload): void {
  const wb = XLSX.utils.book_new()

  if (payload.inventory?.length) {
    const rows = payload.inventory.map((r) => ({
      Brand: r.brand_name,
      'Container ID': r.container_code,
      Branch: r.branch_name,
      'Storage Location': r.storage_name,
      Count: r.count_code,
      'Pack Type': r.pack_type,
      'Pieces (pcs)': r.qty_pcs,
      '4kg Boxes (equiv)': Math.round(piecesTo4kgBoxes(r.qty_pcs, r.count_code) * 10) / 10,
      '10kg Crates (equiv)': Math.round(piecesTo10kgCrates(r.qty_pcs, r.count_code) * 10) / 10,
      Status: r.status,
      'Updated At': r.updated_at,
    }))
    const ws = XLSX.utils.json_to_sheet(rows)
    ws['!cols'] = autoWidth(rows)
    XLSX.utils.book_append_sheet(wb, ws, 'Stock Summary')
  }

  if (payload.movements?.length) {
    const rows = payload.movements.map((m) => ({
      Date: m.movement_date,
      Type: MOVEMENT_LABELS[m.movement_type] ?? m.movement_type,
      Brand: m.brand_name,
      'Container ID': m.container_code,
      Party: m.party_name ?? '',
      From: m.from_branch_name ?? '',
      To: m.to_branch_name ?? '',
      Count: m.count_code,
      'Pack Qty': m.pack_qty ?? '',
      'Delta pcs': m.delta_pcs,
      Reason: m.reason ?? '',
    }))
    const ws = XLSX.utils.json_to_sheet(rows)
    ws['!cols'] = autoWidth(rows)
    XLSX.utils.book_append_sheet(wb, ws, 'Movements')
  }

  if (payload.pos?.length) {
    const rows = payload.pos.map((po) => ({
      'PO Number': po.po_number,
      Party: po.party_name,
      Brand: po.brand_name,
      'Container ID': po.container_code,
      Branch: po.branch_name,
      'Storage Location': po.storage_name,
      Count: po.count_code,
      Dispatched: po.dispatched_pcs,
      Received: po.received_pcs,
      'QC Loss': po.qc_loss_pcs,
      Returned: po.returned_pcs,
      Status: po.status,
      Created: po.created_at,
    }))
    const ws = XLSX.utils.json_to_sheet(rows)
    ws['!cols'] = autoWidth(rows)
    XLSX.utils.book_append_sheet(wb, ws, 'MT POs')
  }

  if (!wb.SheetNames.length) throw new Error('Nothing to export — no rows match the current filters.')

  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
  XLSX.writeFile(wb, `${payload.title.replace(/[^a-z0-9]+/gi, '-')}-${stamp}.xlsx`)
}
