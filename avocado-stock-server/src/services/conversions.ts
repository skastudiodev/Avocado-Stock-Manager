// ============================================================================
// Piece-conversion engine — the single source of truth for all unit math.
// (Copied verbatim from the client; dependency-free pure TS.)
//
// Base accounting unit is ALWAYS pieces (pcs):
//   - 4 kg Box   (BOX_4KG)   : pcs = boxes * C
//   - 10 kg Crate(CRATE_10KG): pcs = crates * C * 2.5
//   - Loose / Mix(LOOSE_KG / REPACK_MIX): pcs entered directly (kg optional)
// ============================================================================

import { MIX } from '../types/inventory.js'
import type { PackType } from '../types/inventory.js'

/** Re-export so consumers can import MIX via the conversions module. */
export { MIX }

/**
 * Assumed pieces-per-4kg-box when converting MIX / unknown-count stock to
 * alternate unit readouts. 17 is a mid-range commercial avocado count.
 */
export const DEFAULT_APPROX_COUNT = 17

/** A 10 kg crate is assumed to hold 2.5x the pieces of a 4 kg box. */
export const CRATE_RATIO = 2.5

/** Parse a count code ('20', 'MIX', 20) into a numeric count or null for MIX. */
export function parseCount(code: string | number | null | undefined): number | null {
  if (code === null || code === undefined) return null
  const n = typeof code === 'number' ? code : parseInt(String(code).trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * Convert a pack quantity of the given type/count into pieces.
 * For LOOSE_KG / REPACK_MIX the pcs value IS the input (kg is metadata only).
 */
export function toPieces(
  packType: PackType,
  packQty: number,
  count: string | number | null | undefined,
): number {
  switch (packType) {
    case 'BOX_4KG': {
      const c = parseCount(count) ?? DEFAULT_APPROX_COUNT
      return packQty * c
    }
    case 'CRATE_10KG': {
      const c = parseCount(count) ?? DEFAULT_APPROX_COUNT
      return packQty * c * CRATE_RATIO
    }
    case 'LOOSE_KG':
    case 'REPACK_MIX':
      return packQty
    case 'MIX_BOX':
    case 'MIX_CRATE':
      // MIX packs have no fixed count — the operator supplies the physical
      // pcs-per-pack, so this generic conversion must never be used.
      throw new Error('MIX box/crate stock must be converted with an explicit pcs-per-pack value.')
  }
}

/** Convert pieces back into 4 kg boxes for display (fractional possible). */
export function piecesTo4kgBoxes(
  pcs: number,
  count: string | number | null | undefined,
): number {
  const c = parseCount(count) ?? DEFAULT_APPROX_COUNT
  return c > 0 ? pcs / c : 0
}

/** Convert pieces back into 10 kg crates for display (fractional possible). */
export function piecesTo10kgCrates(
  pcs: number,
  count: string | number | null | undefined,
): number {
  const c = parseCount(count) ?? DEFAULT_APPROX_COUNT
  return c > 0 ? pcs / (c * CRATE_RATIO) : 0
}

/** Return the quantity in the unit that was used when this stock was imported. */
export function piecesToBaseUnit(
  pcs: number,
  count: string | number | null | undefined,
  packType: PackType,
): number {
  if (packType === 'BOX_4KG') return piecesTo4kgBoxes(pcs, count)
  if (packType === 'CRATE_10KG') return piecesTo10kgCrates(pcs, count)
  return pcs
}

/** Label the base unit for an imported stock lot. Loose/MIX stock remains in pcs. */
export function baseUnitLabel(packType: PackType): string {
  if (packType === 'BOX_4KG' || packType === 'MIX_BOX') return '4kg boxes'
  if (packType === 'CRATE_10KG' || packType === 'MIX_CRATE') return '10kg crates'
  return 'pcs'
}

/**
 * Given pieces + count, find an exact box/crate breakdown when one exists
 * (greedy: crates first, then boxes). Returns null if no exact combination.
 */
export function exactPackBreakdown(
  pcs: number,
  count: string | number | null | undefined,
): { crates: number; boxes: number } | null {
  const c = parseCount(count)
  if (!c) return null
  const cratePcs = c * CRATE_RATIO // 2.5 * C — use half-integer math to stay exact
  const target = pcs * 2
  const crateUnits = c * 5
  const boxUnits = c * 2
  if (!Number.isInteger(target)) return null
  const crates = Math.floor(target / crateUnits)
  const remAfterCrates = target - crates * crateUnits
  if (remAfterCrates % boxUnits !== 0) return null
  return { crates, boxes: remAfterCrates / boxUnits }
}

/** True when the count code represents the unlabelled MIX bucket. */
export function isMix(count: string | number | null | undefined): boolean {
  return String(count ?? '').trim().toUpperCase() === MIX
}

/** Round pcs to integer (ledger stores integers only). */
export function roundPcs(pcs: number): number {
  return Math.round(pcs)
}

/** Format pcs with thousands separators for display. */
export function fmtPcs(pcs: number): string {
  return Math.round(pcs).toLocaleString('en-IN')
}

/** Format a decimal (boxes/crates/kg) to at most 1 decimal place. */
export function fmtDec(n: number, digits = 1): string {
  return n.toLocaleString('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  })
}

/**
 * Human summary of an amount in alternate units, e.g.
 *   "1,200 pcs ≈ 60 boxes · 24 crates"
 */
export function altUnitsSummary(
  pcs: number,
  count: string | number | null | undefined,
  packType?: PackType,
): string {
  if (packType) {
    const suffix = isMix(count) ? ' (est.)' : ''
    if (packType === 'BOX_4KG') {
      return `${fmtPcs(pcs)} pcs · ${fmtDec(piecesTo4kgBoxes(pcs, count))} boxes${suffix}`
    }
    if (packType === 'CRATE_10KG') {
      return `${fmtPcs(pcs)} pcs · ${fmtDec(piecesTo10kgCrates(pcs, count))} crates${suffix}`
    }
    return `${fmtPcs(pcs)} pcs${suffix}`
  }
  const boxes = piecesTo4kgBoxes(pcs, count)
  const crates = piecesTo10kgCrates(pcs, count)
  const suffix = isMix(count) ? ' (est.)' : ''
  return `${fmtPcs(pcs)} pcs ≈ ${fmtDec(boxes)} boxes · ${fmtDec(crates)} crates${suffix}`
}

/**
 * Validate a count size before persisting a custom one (1..999 integer, or 'MIX').
 */
export function isValidCountCode(code: string): boolean {
  const t = code.trim().toUpperCase()
  if (t === MIX) return true
  const n = parseInt(t, 10)
  return String(n) === t && n >= 1 && n <= 999
}

/** Default seed list of count sizes: 10,12,...,38 plus MIX. */
export const DEFAULT_COUNT_CODES: string[] = [
  '10', '12', '14', '16', '18', '20', '22', '24',
  '26', '28', '30', '32', '34', '36', '38',
]

/** Label for a pack type in the UI. */
export const PACK_TYPE_LABELS: Record<PackType, string> = {
  BOX_4KG: '4 kg Box',
  CRATE_10KG: '10 kg Crate',
  LOOSE_KG: 'Loose / Repacked (pcs)',
  REPACK_MIX: 'Mix return (pcs)',
  MIX_BOX: 'Mix in boxes',
  MIX_CRATE: 'Mix in crates',
}