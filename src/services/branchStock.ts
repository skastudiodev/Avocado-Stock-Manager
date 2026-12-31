import { parseCount, piecesTo4kgBoxes, piecesTo10kgCrates } from './conversions'
import type { Branch, InventoryRow } from '../types/inventory'

export interface BranchBrandStock {
  brandId: number
  brandName: string
  rows: InventoryRow[]
  stockPcs: number
  containerCount: number
  boxBaseQty: number
  crateBaseQty: number
}

export interface BranchStockGroup {
  branch: Branch
  rows: InventoryRow[]
  brands: BranchBrandStock[]
  stockPcs: number
  containerCount: number
  boxBaseQty: number
  crateBaseQty: number
}

function summarizeRows(rows: InventoryRow[]) {
  return {
    stockPcs: rows.reduce((sum, row) => sum + row.qty_pcs, 0),
    containerCount: new Set(rows.map((row) => row.container_id)).size,
    boxBaseQty: rows.reduce(
      (sum, row) => sum + (
        row.pack_type === 'BOX_4KG' && parseCount(row.count_code)
          ? piecesTo4kgBoxes(row.qty_pcs, row.count_code)
          : row.pack_type === 'MIX_BOX'
            ? row.qty_packs
            : 0
      ),
      0,
    ),
    crateBaseQty: rows.reduce(
      (sum, row) => sum + (
        row.pack_type === 'CRATE_10KG' && parseCount(row.count_code)
          ? piecesTo10kgCrates(row.qty_pcs, row.count_code)
          : row.pack_type === 'MIX_CRATE'
            ? row.qty_packs
            : 0
      ),
      0,
    ),
  }
}

export function buildBranchStockReport(
  inventory: InventoryRow[],
  branches: Branch[],
): BranchStockGroup[] {
  return branches.map((branch) => {
    const rows = inventory.filter((row) => row.branch_id === branch.id)
    const brandRows = new Map<number, InventoryRow[]>()
    for (const row of rows) {
      const grouped = brandRows.get(row.brand_id) ?? []
      grouped.push(row)
      brandRows.set(row.brand_id, grouped)
    }

    const brands = [...brandRows.entries()]
      .map(([brandId, brandInventory]) => ({
        brandId,
        brandName: brandInventory[0].brand_name ?? String(brandId),
        rows: brandInventory.sort((a, b) =>
          (a.container_code ?? '').localeCompare(b.container_code ?? '') ||
          a.count_code.localeCompare(b.count_code) ||
          (a.storage_name ?? '').localeCompare(b.storage_name ?? ''),
        ),
        ...summarizeRows(brandInventory),
      }))
      .sort((a, b) => a.brandName.localeCompare(b.brandName))

    return {
      branch,
      rows,
      brands,
      ...summarizeRows(rows),
    }
  })
}
