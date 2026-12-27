// ============================================================================
// Excel export via SheetJS (xlsx). Builds one workbook with multiple sheets
// from whatever filtered data the current view holds.
// ============================================================================

import * as XLSX from 'xlsx'
import type { InventoryRow, MtPurchaseOrder, StockMovement } from '../types/inventory'
import { baseUnitLabel, parseCount, piecesTo4kgBoxes, piecesTo10kgCrates, piecesToBaseUnit } from './conversions'
import type { BranchStockGroup } from './branchStock'
import { MOVEMENT_LABELS } from './ledgerService'
import type { Brand, Party } from '../types/inventory'

export interface ExportPayload {
  title: string
  inventory?: InventoryRow[]
  movements?: StockMovement[]
  pos?: MtPurchaseOrder[]
  containerReport?: {
    containerCode: string
    brandName: string
    arrivalDate: string
    notes: string | null
    inventory: InventoryRow[]
    movements: StockMovement[]
  }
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

  if (payload.containerReport) {
    const report = payload.containerReport
    const movements = [...report.movements].sort((a, b) =>
      a.movement_date.localeCompare(b.movement_date) || a.id - b.id,
    )
    let runningPcs = 0
    const ledgerRows = movements.map((m) => {
      const voided = Boolean(m.voided_at)
      if (!voided) runningPcs += m.delta_pcs
      return {
        Date: m.movement_date,
        Movement: MOVEMENT_LABELS[m.movement_type] ?? m.movement_type,
        'Container ID': report.containerCode,
        Brand: m.brand_name ?? report.brandName,
        Count: m.count_code,
        'Pack Type': m.pack_type,
        'From Branch': m.from_branch_name ?? '',
        'From Storage': m.from_storage_name ?? '',
        'To Branch': m.to_branch_name ?? '',
        'To Storage': m.to_storage_name ?? '',
        Party: m.party_name ?? '',
        'PO Number': m.po_number ?? '',
        Invoice: m.invoice_number ?? '',
        'Transaction Reference': m.txn_group ?? '',
        'Recorded At': m.created_at ?? '',
        'Pack Qty': m.pack_qty ?? '',
        'Loose kg': m.loose_kg ?? '',
        'In (pcs)': !voided && m.delta_pcs > 0 ? m.delta_pcs : '',
        'Out (pcs)': !voided && m.delta_pcs < 0 ? Math.abs(m.delta_pcs) : '',
        'Net Change (pcs)': voided ? 0 : m.delta_pcs,
        'Running Balance (pcs)': runningPcs,
        Reason: m.reason ?? '',
        'Recorded By': m.created_by_username ?? '',
        Status: voided ? `Voided (${m.voided_at})` : 'Active',
      }
    })
    const summaryRows = [{
      'Container ID': report.containerCode,
      Brand: report.brandName,
      'Arrival Date': report.arrivalDate,
      Notes: report.notes ?? '',
      'Movement Records': movements.length,
      'Current Stock (pcs)': report.inventory.reduce((sum, row) => sum + row.qty_pcs, 0),
    }]
    const stockRows = report.inventory.map((r) => ({
      Count: r.count_code,
      'Pack Type': r.pack_type,
      'Base Unit': baseUnitLabel(r.pack_type),
      'Base Unit Balance': Math.round(piecesToBaseUnit(r.qty_pcs, r.count_code, r.pack_type) * 10) / 10,
      Branch: r.branch_name ?? '',
      'Storage Location': r.storage_name ?? '',
      'Balance (pcs)': r.qty_pcs,
      Status: r.status,
      'Updated At': r.updated_at ?? '',
    }))
    const summarySheet = XLSX.utils.json_to_sheet(summaryRows)
    summarySheet['!cols'] = autoWidth(summaryRows)
    XLSX.utils.book_append_sheet(wb, summarySheet, 'Container Summary')
    const ledgerSheet = XLSX.utils.json_to_sheet(ledgerRows)
    ledgerSheet['!cols'] = autoWidth(ledgerRows)
    XLSX.utils.book_append_sheet(wb, ledgerSheet, 'Movement Ledger')
    const stockSheet = XLSX.utils.json_to_sheet(stockRows)
    stockSheet['!cols'] = autoWidth(stockRows)
    XLSX.utils.book_append_sheet(wb, stockSheet, 'Current Stock')
  }

  if (payload.inventory?.length) {
    const rows = payload.inventory.map((r) => ({
      Brand: r.brand_name,
      'Container ID': r.container_code,
      Branch: r.branch_name,
      'Storage Location': r.storage_name,
      Count: r.count_code,
      'Pack Type': r.pack_type,
      'Pieces (pcs)': r.qty_pcs,
      '4kg Boxes (equiv)': r.pack_type === 'BOX_4KG'
        ? Math.round(piecesTo4kgBoxes(r.qty_pcs, r.count_code) * 10) / 10
        : null,
      '10kg Crates (equiv)': r.pack_type === 'CRATE_10KG'
        ? Math.round(piecesTo10kgCrates(r.qty_pcs, r.count_code) * 10) / 10
        : null,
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

export function exportBranchStockWorkbook(title: string, branches: BranchStockGroup[]): void {
  const wb = XLSX.utils.book_new()
  const summaryRows = branches.flatMap((group) => [
    {
      Branch: `${group.branch.name} (${group.branch.code})`,
      Brand: 'ALL BRANDS',
      Containers: group.containerCount,
      '4kg Boxes (base)': Math.round(group.brands.reduce((sum, brand) => sum + brand.boxBaseQty, 0) * 10) / 10,
      '10kg Crates (base)': Math.round(group.brands.reduce((sum, brand) => sum + brand.crateBaseQty, 0) * 10) / 10,
      'Stock (pcs)': group.stockPcs,
    },
    ...group.brands.map((brand) => ({
      Branch: `${group.branch.name} (${group.branch.code})`,
      Brand: brand.brandName,
      Containers: brand.containerCount,
      '4kg Boxes (base)': Math.round(brand.boxBaseQty * 10) / 10,
      '10kg Crates (base)': Math.round(brand.crateBaseQty * 10) / 10,
      'Stock (pcs)': brand.stockPcs,
    })),
  ])
  const detailRows = branches.flatMap((group) => group.rows.map((row) => {
    const convertiblePack = row.pack_type === 'BOX_4KG' || row.pack_type === 'CRATE_10KG'
    const baseQty = convertiblePack && !parseCount(row.count_code)
      ? null
      : piecesToBaseUnit(row.qty_pcs, row.count_code, row.pack_type)
    return {
      Branch: `${group.branch.name} (${group.branch.code})`,
      Brand: row.brand_name,
      'Container ID': row.container_code,
      Count: row.count_code,
      'Storage Location': row.storage_name,
      'Pack Type': row.pack_type,
      'Base Unit': baseQty === null ? '—' : baseUnitLabel(row.pack_type),
      'Base Unit Balance': baseQty === null ? '' : Math.round(baseQty * 10) / 10,
      'Balance (pcs)': row.qty_pcs,
      Status: row.status,
      'Updated At': row.updated_at ?? '',
    }
  }))
  const summaryHeaders = ['Branch', 'Brand', 'Containers', '4kg Boxes (base)', '10kg Crates (base)', 'Stock (pcs)']
  const detailHeaders = [
    'Branch', 'Brand', 'Container ID', 'Count', 'Storage Location', 'Pack Type',
    'Base Unit', 'Base Unit Balance', 'Balance (pcs)', 'Status', 'Updated At',
  ]
  const summarySheet = XLSX.utils.json_to_sheet(summaryRows, { header: summaryHeaders })
  summarySheet['!cols'] = autoWidth(summaryRows)
  XLSX.utils.book_append_sheet(wb, summarySheet, 'Branch & Brand Summary')
  const detailSheet = XLSX.utils.json_to_sheet(detailRows, { header: detailHeaders })
  detailSheet['!cols'] = autoWidth(detailRows)
  XLSX.utils.book_append_sheet(wb, detailSheet, 'Stock Detail')

  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
  XLSX.writeFile(wb, `${title.replace(/[^a-z0-9]+/gi, '-')}-${stamp}.xlsx`)
}

export function exportBrandCountWorkbook(
  title: string,
  brand: Brand,
  movements: StockMovement[],
  inventory: InventoryRow[],
): void {
  const activeMovements = movements.filter((movement) => !movement.voided_at)
  const counts = [...new Set([
    ...activeMovements.map((movement) => movement.count_code),
    ...inventory.map((row) => row.count_code),
  ])].sort((a, b) => {
    const aNumber = Number(a)
    const bNumber = Number(b)
    return Number.isFinite(aNumber) && Number.isFinite(bNumber)
      ? aNumber - bNumber
      : a.localeCompare(b)
  })
  if (!counts.length) throw new Error(`No stock or movements found for brand "${brand.name}".`)

  const summaries = new Map(counts.map((count) => [count, {
    Count: count,
    'Imported (pcs)': 0,
    'Transfer In (pcs)': 0,
    'Transfer Out (pcs)': 0,
    'MT Dispatched (pcs)': 0,
    'MT Received (pcs)': 0,
    'MT QC Loss (pcs)': 0,
    'MT Returned (pcs)': 0,
    'GT Sales (pcs)': 0,
    '2 No Sales (pcs)': 0,
    'Wastage (pcs)': 0,
    'Current Stock (pcs)': 0,
  }]))

  for (const movement of activeMovements) {
    const summary = summaries.get(movement.count_code)
    if (!summary) continue
    const pcs = Math.abs(movement.delta_pcs)
    switch (movement.movement_type) {
      case 'IMPORT':
        summary['Imported (pcs)'] += movement.delta_pcs
        break
      case 'TRANSFER_IN':
        summary['Transfer In (pcs)'] += pcs
        break
      case 'TRANSFER_OUT':
        summary['Transfer Out (pcs)'] += pcs
        break
      case 'MT_DISPATCH':
        summary['MT Dispatched (pcs)'] += pcs
        break
      case 'MT_RECEIVED':
        summary['MT Received (pcs)'] += movement.pack_qty ?? pcs
        break
      case 'MT_QC_LOSS':
        summary['MT QC Loss (pcs)'] += movement.pack_qty ?? pcs
        break
      case 'MT_RETURN_MIX':
        summary['MT Returned (pcs)'] += pcs
        break
      case 'SALE_GT':
        summary['GT Sales (pcs)'] += pcs
        break
      case 'SALE_TWO_NO':
        summary['2 No Sales (pcs)'] += pcs
        break
      case 'SALE_MT':
        summary['MT Dispatched (pcs)'] += pcs
        break
      case 'WASTAGE':
        summary['Wastage (pcs)'] += pcs
        break
    }
  }
  for (const row of inventory) {
    const summary = summaries.get(row.count_code)
    if (summary) summary['Current Stock (pcs)'] += row.qty_pcs
  }

  const detailRows = [...movements]
    .sort((a, b) => a.movement_date.localeCompare(b.movement_date) || a.id - b.id)
    .map((movement) => {
      const voided = Boolean(movement.voided_at)
      const quantityPcs = movement.delta_pcs || movement.pack_qty || 0
      const baseQuantity = piecesToBaseUnit(quantityPcs, movement.count_code, movement.pack_type)
      return {
        Date: movement.movement_date,
        Movement: MOVEMENT_LABELS[movement.movement_type] ?? movement.movement_type,
        Count: movement.count_code,
        'Pack Type': movement.pack_type,
        'Base Unit': baseUnitLabel(movement.pack_type),
        'Base Unit Qty': Math.round(baseQuantity * 100) / 100,
        'Quantity (pcs)': movement.delta_pcs,
        Container: movement.container_code ?? '',
        Party: movement.party_name ?? '',
        Invoice: movement.invoice_number ?? '',
        'PO Number': movement.po_number ?? '',
        Reference: movement.txn_group ?? '',
        Branch: movement.from_branch_name ?? movement.to_branch_name ?? '',
        Reason: movement.reason ?? '',
        Status: voided ? `Voided (${movement.voided_at})` : 'Active',
      }
    })

  const matrixRows = movements.map((movement) => {
    const voided = Boolean(movement.voided_at)
    return {
      Date: movement.movement_date,
      Movement: MOVEMENT_LABELS[movement.movement_type] ?? movement.movement_type,
      Container: movement.container_code ?? '',
      Party: movement.party_name ?? '',
      Reference: movement.txn_group ?? movement.po_number ?? '',
      ...Object.fromEntries(counts.map((count) => [
        `Count ${count} (pcs)`,
        !voided && movement.count_code === count ? movement.delta_pcs : '',
      ])),
      Status: voided ? 'Voided' : 'Active',
    }
  })

  const wb = XLSX.utils.book_new()
  const summaryRows = [...summaries.values()]
  const summarySheet = XLSX.utils.json_to_sheet(summaryRows)
  summarySheet['!cols'] = autoWidth(summaryRows)
  XLSX.utils.book_append_sheet(wb, summarySheet, 'Count Summary')
  const detailSheet = XLSX.utils.json_to_sheet(detailRows)
  detailSheet['!cols'] = autoWidth(detailRows)
  XLSX.utils.book_append_sheet(wb, detailSheet, 'Movement Details')
  const matrixSheet = XLSX.utils.json_to_sheet(matrixRows)
  matrixSheet['!cols'] = autoWidth(matrixRows)
  XLSX.utils.book_append_sheet(wb, matrixSheet, 'Count-wise Movements')
  writeWorkbook(wb, title)
}

export function exportPartyDateWorkbook(
  title: string,
  party: Party,
  movements: StockMovement[],
): void {
  const outbound = movements.filter((movement) => !movement.voided_at && movement.delta_pcs < 0)
  if (!outbound.length) throw new Error(`No outbound movements found for party "${party.name}" in this date range.`)

  const summary = new Map<string, {
    Date: string
    Party: string
    Movement: string
    '4kg Boxes': number
    '10kg Crates': number
    Pcs: number
  }>()
  for (const movement of outbound) {
    const label = MOVEMENT_LABELS[movement.movement_type] ?? movement.movement_type
    const key = [movement.movement_date, label].join('|')
    const row = summary.get(key) ?? {
      Date: movement.movement_date,
      Party: party.name,
      Movement: label,
      '4kg Boxes': 0,
      '10kg Crates': 0,
      Pcs: 0,
    }
    const pcs = Math.abs(movement.delta_pcs)
    const baseQty = piecesToBaseUnit(pcs, movement.count_code, movement.pack_type)
    if (movement.pack_type === 'BOX_4KG') row['4kg Boxes'] += baseQty
    else if (movement.pack_type === 'CRATE_10KG') row['10kg Crates'] += baseQty
    row.Pcs += pcs
    summary.set(key, row)
  }

  const detailRows = outbound
    .sort((a, b) => a.movement_date.localeCompare(b.movement_date) || a.id - b.id)
    .map((movement) => ({
      Date: movement.movement_date,
      Movement: MOVEMENT_LABELS[movement.movement_type] ?? movement.movement_type,
      Brand: movement.brand_name ?? '',
      Container: movement.container_code ?? '',
      Count: movement.count_code,
      'Pack Type': movement.pack_type,
      'Base Unit': baseUnitLabel(movement.pack_type),
      'Base Unit Qty': Math.round(piecesToBaseUnit(Math.abs(movement.delta_pcs), movement.count_code, movement.pack_type) * 100) / 100,
      'Quantity (pcs)': Math.abs(movement.delta_pcs),
      Invoice: movement.invoice_number ?? '',
      'PO Number': movement.po_number ?? '',
      Reference: movement.txn_group ?? '',
      From: movement.from_branch_name ?? '',
      'Recorded At': movement.created_at ?? '',
    }))

  const summaryRows = [...summary.values()].sort((a, b) =>
    a.Date.localeCompare(b.Date) || a.Movement.localeCompare(b.Movement),
  ).map((row) => ({
    ...row,
    '4kg Boxes': Math.round(row['4kg Boxes'] * 100) / 100,
    '10kg Crates': Math.round(row['10kg Crates'] * 100) / 100,
  }))

  const wb = XLSX.utils.book_new()
  const summarySheet = XLSX.utils.json_to_sheet(summaryRows)
  summarySheet['!cols'] = autoWidth(summaryRows)
  XLSX.utils.book_append_sheet(wb, summarySheet, 'Party Date Summary')
  const detailSheet = XLSX.utils.json_to_sheet(detailRows)
  detailSheet['!cols'] = autoWidth(detailRows)
  XLSX.utils.book_append_sheet(wb, detailSheet, 'Outbound Details')
  writeWorkbook(wb, title)
}

function writeWorkbook(wb: XLSX.WorkBook, title: string): void {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
  XLSX.writeFile(wb, `${title.replace(/[^a-z0-9]+/gi, '-')}-${stamp}.xlsx`)
}
