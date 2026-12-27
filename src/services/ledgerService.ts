// ============================================================================
// Renderer ledger helpers: compose conversion math for forms, label movement
// types, and orchestrate master-data refreshes shared by every screen.
// Uses HTTP API client (server mode) instead of IPC.
// ============================================================================

import { toPieces, fmtPcs, fmtDec, piecesTo4kgBoxes, piecesTo10kgCrates } from './conversions'
import { httpClient } from './httpClient'
import type {
  Brand, Branch, Channel, CountSize, MovementType, PackType, Party, StorageLocation,
} from '../types/inventory'

export interface MasterData {
  brands: Brand[]
  branches: Branch[]
  storageLocations: StorageLocation[]
  parties: Party[]
  counts: CountSize[]
}

export async function loadMasters(): Promise<MasterData> {
  const [brandsRes, branchesRes, storageRes, partiesRes, countsRes] = await Promise.all([
    httpClient.brands.list(),
    httpClient.branches.list(),
    httpClient.storage.list(null),
    httpClient.parties.list(),
    httpClient.counts.list(),
  ])
  return {
    brands: brandsRes.data,
    branches: branchesRes.data,
    storageLocations: storageRes.data,
    parties: partiesRes.data,
    counts: countsRes.data,
  }
}

export function storageForBranch(masters: MasterData, branchId: number | null): StorageLocation[] {
  if (!branchId) return masters.storageLocations
  return masters.storageLocations.filter((s) => s.branch_id === branchId)
}

export function branchName(masters: MasterData, branchId: number | null | undefined): string {
  const b = masters.branches.find((x) => x.id === branchId)
  return b ? `${b.name} (${b.code})` : '—'
}

export const MOVEMENT_LABELS: Record<MovementType, string> = {
  IMPORT: 'Import receipt',
  TRANSFER_OUT: 'Transfer out',
  TRANSFER_IN: 'Transfer in',
  MT_DISPATCH: 'MT dispatch',
  MT_RECEIVED: 'MT received',
  MT_QC_LOSS: 'MT QC loss',
  MT_RETURN_MIX: 'MT return → MIX',
  SALE_GT: 'Sale — General Trade',
  SALE_MT: 'Sale — Modern Trade',
  SALE_TWO_NO: 'Sale — 2 No. market',
  WASTAGE: 'Wastage write-off',
  OPENING: 'Opening stock',
  ADJUSTMENT: 'Adjustment',
}

export const CHANNEL_LABELS: Record<Channel, string> = {
  MT: 'Modern Trade',
  GT: 'General Trade',
  TWO_NO: '2 No. Market',
}

export const WASTAGE_REASONS = ['RIPENING', 'DAMAGED', 'TRANSIT', 'QC', 'OTHER'] as const

/**
 * Compute pcs for one import line, rounding to whole pieces.
 * Used live in the import form so totals always match the ledger math.
 */
export function linePieces(packType: PackType, packQty: number, countCode: string): number {
  return Math.round(toPieces(packType, packQty, countCode))
}

/** Compact balance summary using the imported pack type as the base unit. */
export function balanceSummary(pcs: number, countCode: string, packType?: PackType): string {
  if (packType === 'BOX_4KG') {
    return `${fmtPcs(pcs)} pcs · ${fmtDec(piecesTo4kgBoxes(pcs, countCode))} bx`
  }
  if (packType === 'CRATE_10KG') {
    return `${fmtPcs(pcs)} pcs · ${fmtDec(piecesTo10kgCrates(pcs, countCode))} cr`
  }
  return fmtPcs(pcs) + ' pcs'
}
