// ============================================================================
// Container Import: brand + unique container ID (with duplicate warning),
// destination branch/storage, and multi-line receipt (boxes/crates/loose).
// ============================================================================

import { useEffect, useMemo, useState } from 'react'
import { Fragment } from 'react'
import type { StorageType } from '../types/inventory'
import { call, today } from '../lib/api'
import {
  Badge, Button, Card, Field, Input, Modal, PagerFooter, SearchInput, Select, Table, TextArea,
  useAsyncAction, useDebounced, usePager, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { storageForBranch } from '../services/ledgerService'
import { linePieces } from '../services/ledgerService'
import { PACK_TYPE_LABELS, baseUnitLabel, fmtDec } from '../services/conversions'
import { piecesTo4kgBoxes, piecesTo10kgCrates, fmtPcs } from '../services/conversions'
import type { PackType } from '../types/inventory'
import type { ContainerCodeStatus } from '../types/api'
import { httpClient } from '../services/httpClient'
import { useAuth } from '../services/authStore'

interface ImportReceipt {
  id: string
  brand_id: number
  container_id: number
  branch_id: number
  storage_location_id: number
  movement_date: string
  notes: string | null
  status: string
  created_at: string
  created_by_user_id: number | null
  brand_name?: string
  branch_name?: string
  storage_name?: string
  container_code: string
  line_count?: number
  total_pcs?: number
  total_boxes?: number
  total_crates?: number
  total_loose_pcs?: number
}

interface ImportReceiptMovement {
  count_code: string
  pack_type: PackType
  pack_qty: number | null
  loose_kg: number | null
  delta_pcs: number
  voided_at?: string | null
}

interface Line {
  key: number
  count_code: string
  pack_type: PackType
  pack_qty: string
  loose_kg: string
}

let lineSeq = 1
const newLine = (count: string): Line => ({
  key: lineSeq++,
  count_code: count,
  pack_type: 'BOX_4KG',
  pack_qty: '',
  loose_kg: '',
})

type BrandSel = number | '' | '__new__'
type BranchSel = number | '' | '__new__'

export default function ImportContainerForm({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const toast = useToast()
  const { busy, run } = useAsyncAction()
  const user = useAuth((s) => s.user)

  const [brandId, setBrandId] = useState<BrandSel>('')
  const [newBrand, setNewBrand] = useState('')
  const [isOpeningStock, setIsOpeningStock] = useState(false)
  const [code, setCode] = useState('')
  const [status, setStatus] = useState<ContainerCodeStatus | null>(null)
  const [arrival, setArrival] = useState(today())
  const [notes, setNotes] = useState('')
  const [branchId, setBranchId] = useState<BranchSel>('')
  const [storageId, setStorageId] = useState<number | ''>('')
  const [newBranch, setNewBranch] = useState('')
  const [newBranchCode, setNewBranchCode] = useState('')
  const [newBranchType, setNewBranchType] = useState<StorageType>('WAREHOUSE')
  const [newStorageName, setNewStorageName] = useState('')
  const [lines, setLines] = useState<Line[]>([newLine('20')])
  const [receiptRows, setReceiptRows] = useState<ImportReceipt[]>([])
  const [receiptReload, setReceiptReload] = useState(0)
  const [receiptLoading, setReceiptLoading] = useState(true)
  const [receiptLoadError, setReceiptLoadError] = useState('')
  const [receiptSearch, setReceiptSearch] = useState('')
  const receiptQuery = useDebounced(receiptSearch, 250)
  const [expandedReceipts, setExpandedReceipts] = useState<Set<string>>(new Set())
  const [receiptLines, setReceiptLines] = useState<Record<string, ImportReceiptMovement[]>>({})
  const receiptPager = usePager(receiptRows, 10)
  const [editingReceipt, setEditingReceipt] = useState<ImportReceipt | null>(null)
  const [editArrival, setEditArrival] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [editBranchId, setEditBranchId] = useState<number | ''>('')
  const [editStorageId, setEditStorageId] = useState<number | ''>('')
  const [editLines, setEditLines] = useState<Line[]>([])
  const [editLoading, setEditLoading] = useState(false)

  const storages = useMemo(
    () => storageForBranch(masters, typeof branchId === 'number' ? branchId : null),
    [masters, branchId],
  )
  const countOptions = masters.counts.map((c) => c.code)
  const editStorages = storageForBranch(masters, editBranchId || null)

  useEffect(() => {
    let alive = true
    setReceiptLoading(true)
    setReceiptLoadError('')
    httpClient.importReceipts.list({ search: receiptQuery.trim() || undefined })
      .then((result) => { if (alive) setReceiptRows(result.data as ImportReceipt[]) })
      .catch((error) => {
        if (alive) setReceiptLoadError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => { if (alive) setReceiptLoading(false) })
    return () => { alive = false }
  }, [receiptReload, receiptQuery])

  /** Quantity the receipt line was recorded in — boxes / crates / pcs. */
  function lineBaseQty(line: ImportReceiptMovement): string {
    const packs = line.pack_qty ?? (
      line.pack_type === 'BOX_4KG' ? piecesTo4kgBoxes(line.delta_pcs, line.count_code)
        : line.pack_type === 'CRATE_10KG' ? piecesTo10kgCrates(line.delta_pcs, line.count_code)
          : null
    )
    if (packs == null) return `${fmtPcs(line.delta_pcs)} pcs`
    return `${fmtDec(packs)} ${baseUnitLabel(line.pack_type)}`
  }

  function toggleReceipt(id: string) {
    setExpandedReceipts((current) => {
      const next = new Set(current)
      if (next.has(id)) {
        next.delete(id)
        return next
      }
      next.add(id)
      if (!receiptLines[id]) {
        void httpClient.importReceipts.detail(id)
          .then((result) => {
            const detail = result.data as ImportReceipt & { lines: ImportReceiptMovement[] }
            setReceiptLines((existing) => ({ ...existing, [id]: detail.lines.filter((line) => !line.voided_at) }))
          })
          .catch((error) => toast('error', error instanceof Error ? error.message : 'Could not load import lines.'))
      }
      return next
    })
  }

  function canEditReceipt(receipt: ImportReceipt) {
    if (user?.role === 'ADMIN') return true
    if (user?.role !== 'OPERATOR' || receipt.created_by_user_id !== user.id) return false
    const createdAt = Date.parse(receipt.created_at)
    return Number.isFinite(createdAt) && Date.now() - createdAt <= 3 * 24 * 60 * 60 * 1000
  }

  async function openReceiptEdit(receipt: ImportReceipt) {
    setEditLoading(true)
    try {
      const result = await httpClient.importReceipts.detail(receipt.id)
      const detail = result.data as ImportReceipt & { lines: ImportReceiptMovement[] }
      const activeLines = detail.lines.filter((line) => !line.voided_at)
      setEditingReceipt(detail)
      setEditArrival(detail.movement_date)
      setEditNotes(detail.notes ?? '')
      setEditBranchId(detail.branch_id)
      setEditStorageId(detail.storage_location_id)
      setEditLines(activeLines.map((line) => {
        const qty = line.pack_qty ?? (
          line.pack_type === 'BOX_4KG' ? piecesTo4kgBoxes(line.delta_pcs, line.count_code)
            : line.pack_type === 'CRATE_10KG' ? piecesTo10kgCrates(line.delta_pcs, line.count_code)
              : line.delta_pcs
        )
        return {
          key: lineSeq++,
          count_code: line.count_code,
          pack_type: line.pack_type,
          pack_qty: String(qty),
          loose_kg: line.loose_kg == null ? '' : String(line.loose_kg),
        }
      }))
    } catch (error) {
      toast('error', error instanceof Error ? error.message : 'Could not load import receipt details.')
    } finally {
      setEditLoading(false)
    }
  }

  async function saveReceiptEdit() {
    if (!editingReceipt || !editBranchId || !editStorageId) {
      toast('error', 'Select a branch and storage location.')
      return
    }
    const payloadLines = editLines.map((line) => {
      const packQty = Number(line.pack_qty) || 0
      const pcs = linePieces(line.pack_type, packQty, line.count_code)
      return {
        count_code: line.count_code,
        pack_type: line.pack_type,
        pack_qty: packQty || null,
        loose_kg: line.pack_type === 'LOOSE_KG' ? Number(line.loose_kg) || null : null,
        pcs,
      }
    }).filter((line) => line.pcs > 0)
    if (!payloadLines.length) {
      toast('error', 'Add at least one receipt line with quantity.')
      return
    }
    await run(async () => {
      await httpClient.importReceipts.update(editingReceipt.id, {
        brand_id: editingReceipt.brand_id,
        container_code: editingReceipt.container_code,
        arrival_date: editArrival,
        notes: editNotes.trim() || null,
        branch_id: editBranchId,
        storage_location_id: editStorageId,
        lines: payloadLines,
      })
      setEditingReceipt(null)
      setReceiptReload((value) => value + 1)
      onSaved()
    }, 'Import receipt corrected. A ledger reversal was recorded.')
  }

  async function deleteReceipt(receipt: ImportReceipt) {
    if (!window.confirm(`Void import receipt ${receipt.container_code} from ${receipt.movement_date}? The server will block this if later stock movements depend on it.`)) return
    try {
      await httpClient.importReceipts.delete(receipt.id)
      setReceiptReload((value) => value + 1)
      onSaved()
      toast('success', 'Import receipt voided.')
    } catch (error) {
      toast('error', error instanceof Error ? error.message : 'Could not void import receipt.')
    }
  }

  // Live duplicate-container warning
  useEffect(() => {
    if (!code.trim()) {
      setStatus(null)
      return
    }
    const t = setTimeout(() => {
      void window.api.containers.codeStatus(code).then((r) => r.ok && setStatus(r.data))
    }, 300)
    return () => clearTimeout(t)
  }, [code])

  useEffect(() => {
    if (storages.length === 1) setStorageId(storages[0].id)
    else if (!storages.some((s) => s.id === storageId)) setStorageId('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, storages.length])

  const effectiveBrandId = typeof brandId === 'number' ? brandId : null

  const totals = lines.map((l) => {
    const qty = parseFloat(l.pack_qty) || 0
    const pcs = l.pack_type === 'LOOSE_KG' ? Math.round(qty) : linePieces(l.pack_type, qty, l.count_code)
    return { line: l, pcs }
  })
  const totalPcs = totals.reduce((s, t) => s + t.pcs, 0)

  async function submit() {
    if (!effectiveBrandId && !newBrand.trim()) return toast('error', 'Select a brand or type a new one.')
    if (!code.trim()) return toast('error', 'Container ID is required.')
    if (!branchId && !newBranch.trim()) return toast('error', 'Select the receiving branch, or type a new one.')
    if (branchId !== '__new__' && !storageId) return toast('error', 'Select the storage location.')
    const payloadLines = totals
      .filter((t) => t.pcs > 0)
      .map((t) => ({
        count_code: t.line.count_code,
        pack_type: t.line.pack_type,
        pack_qty: parseFloat(t.line.pack_qty) || null,
        loose_kg: t.line.pack_type === 'LOOSE_KG' ? parseFloat(t.line.loose_kg) || null : null,
        pcs: t.pcs,
      }))
    if (!payloadLines.length) return toast('error', 'Add at least one receipt line with quantity.')

    await run(async () => {
      let brand = effectiveBrandId
      if (!brand && newBrand.trim()) {
        const name = newBrand.trim()
        const known = masters.brands.find((b) => b.name.toLowerCase() === name.toLowerCase())
        brand = known
          ? known.id
          : (await call(window.api.brands.upsert({ name }))).id
      }

      // Inline branch creation: creates branch + a default storage location.
      let branch = typeof branchId === 'number' ? branchId : null
      let storage = storageId as number
      if (!branch && newBranch.trim()) {
        const name = newBranch.trim()
        const code = (newBranchCode.trim() || name.slice(0, 3).toUpperCase())
        const dup = masters.branches.find((b) => b.code.toLowerCase() === code.toLowerCase())
        const branchRow = await call(window.api.branches.upsert({ name, code: dup ? name.slice(0, 3).toUpperCase() : code }))
        branch = branchRow.id
        const storageName = (newStorageName.trim() || `${name} ${newBranchType === 'COLD_STORAGE' ? 'Cold Storage' : 'Warehouse'}`)
        const storageRow = await call(window.api.storage.upsert({ name: storageName, type: newBranchType, branch_id: branch }))
        storage = storageRow.id
      }

      await call(
        window.api.stock.import({
          brand_id: brand!,
          container_code: code.trim(),
          arrival_date: arrival,
          notes: notes.trim() || null,
          branch_id: branch!,
          storage_location_id: storage,
          lines: payloadLines,
        }),
      )
      setCode('')
      setNotes('')
      setLines([newLine(lines[0].count_code)])
      setStatus(null)
      if (brand && brandId === '__new__') {
        setBrandId(brand) // now that it exists, keep it selected as a normal option
        setNewBrand('')
      }
      if (branch && branchId === '__new__') {
        setBranchId(branch)
        setNewBranch('')
        setNewBranchCode('')
        setNewStorageName('')
      }
      setReceiptReload((value) => value + 1)
      onSaved()
    }, `Imported ${fmtPcs(totalPcs)} pcs into container "${code.trim()}" (auto-backup taken).`)
  }

  return (
    <div className="w-full space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Container / Shipment Import</h2>

      <Card title="Shipment identity">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="Brand" required>
            <Select
              value={brandId}
              onChange={(e) => {
                const v = e.target.value
                setBrandId(v === '' ? '' : v === '__new__' ? '__new__' : Number(v))
              }}
            >
              <option value="">— select brand —</option>
              {masters.brands.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.container_count ?? 0} containers)
                </option>
              ))}
              <option value="__new__">＋ Add new brand…</option>
            </Select>
            {brandId === '__new__' && (
              <div className="mt-2 space-y-2">
                <Input
                  placeholder="New brand name, e.g. HassGold"
                  value={newBrand}
                  onChange={(e) => {
                    setNewBrand(e.target.value)
                    if (isOpeningStock && (!code || code.startsWith('OPENING-'))) {
                      setCode(`OPENING-${e.target.value.toUpperCase()}`)
                    }
                  }}
                />
                <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold text-fluent-text">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 rounded border-fluent-strokeStrong text-avocado-600 focus:ring-avocado-500"
                    checked={isOpeningStock}
                    onChange={(e) => {
                      const checked = e.target.checked
                      setIsOpeningStock(checked)
                      if (checked) {
                        setCode(`OPENING-${(newBrand || 'STOCK').toUpperCase()}`)
                        setNotes('Initial opening stock')
                      } else if (code.startsWith('OPENING-')) {
                        setCode('')
                        setNotes('')
                      }
                    }}
                  />
                  <span>Is this old stock to take as opening stock?</span>
                </label>
              </div>
            )}
          </Field>
          <Field label="Container / Shipment ID" required hint="Unique per shipment; duplicates warn instead of blocking.">
            <Input
              placeholder="e.g. MSCU1234567"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            {status?.exists && (
              <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                ⚠ Container <b>{code}</b> already exists — brand <b>{status.brand_name}</b>, arrived{' '}
                {status.arrival_date}, currently <b>{fmtPcs(status.stock_pcs ?? 0)} pcs</b> in stock.
                Saving will add this receipt to the <b>same container</b>.
              </div>
            )}
          </Field>
          <Field label="Arrival date" required>
            <Input type="date" value={arrival} onChange={(e) => setArrival(e.target.value)} />
          </Field>
          <Field label="Notes">
            <TextArea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Vessel, Reefer temp, ETA notes…" />
          </Field>
        </div>
      </Card>

      <Card title="Receiving location">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="Branch" required>
            <Select
              value={branchId}
              onChange={(e) => {
                const v = e.target.value
                setBranchId(v === '' ? '' : v === '__new__' ? '__new__' : Number(v))
              }}
            >
              <option value="">— select branch —</option>
              {masters.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
              <option value="__new__">＋ Add new branch…</option>
            </Select>
            {branchId === '__new__' && (
              <div className="mt-2 space-y-2 rounded-lg border border-avocado-200 bg-avocado-50 p-3">
                <div className="grid grid-cols-2 gap-2">
                  <Input placeholder="Branch name, e.g. Pune" value={newBranch} onChange={(e) => setNewBranch(e.target.value)} />
                  <Input placeholder="Code, e.g. PNQ" maxLength={6} value={newBranchCode} onChange={(e) => setNewBranchCode(e.target.value)} />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Select value={newBranchType} onChange={(e) => setNewBranchType(e.target.value as StorageType)}>
                    <option value="COLD_STORAGE">❄ Cold Storage</option>
                    <option value="WAREHOUSE">🏬 Warehouse</option>
                  </Select>
                  <Input placeholder="Storage name (optional)" value={newStorageName} onChange={(e) => setNewStorageName(e.target.value)} />
                </div>
                <p className="text-[11px] text-avocado-700">
                  A default {newBranchType === 'COLD_STORAGE' ? 'cold storage' : 'warehouse'} location is created automatically with the branch.
                </p>
              </div>
            )}
          </Field>
          <Field
            label="Storage location"
            required
            hint={branchId === '__new__' ? 'Auto-created with the new branch (name + type below).' : 'Cold storage / warehouse inside the branch.'}
          >
            <Select
              value={storageId}
              onChange={(e) => setStorageId(e.target.value ? Number(e.target.value) : '')}
              disabled={!branchId || branchId === '__new__'}
            >
              <option value="">— select storage —</option>
              {storages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.type === 'COLD_STORAGE' ? '❄ Cold Storage' : '🏬 Warehouse'}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </Card>

      <Card
        title="Receipt lines"
        actions={
          <Button variant="secondary" onClick={() => setLines((ls) => [...ls, newLine(countOptions[5] ?? '20')])}>
            ＋ Add line
          </Button>
        }
      >
        <div className="space-y-2">
          <div className="grid grid-cols-12 gap-2 text-[11px] font-bold uppercase text-slate-500">
            <div className="col-span-2">Count</div>
            <div className="col-span-3">Pack type</div>
            <div className="col-span-2">Qty</div>
            <div className="col-span-2">≈ Pieces</div>
            <div className="col-span-2">≈ Boxes / Crates</div>
            <div className="col-span-1" />
          </div>
          {lines.map((l) => {
            const qty = parseFloat(l.pack_qty) || 0
            const pcs = l.pack_type === 'LOOSE_KG' ? Math.round(qty) : linePieces(l.pack_type, qty, l.count_code)
            return (
              <div key={l.key} className="grid grid-cols-12 items-center gap-2">
                <div className="col-span-2">
                  <Select value={l.count_code} onChange={(e) => setLines((ls) => ls.map((x) => (x.key === l.key ? { ...x, count_code: e.target.value } : x)))}>
                    {countOptions.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </Select>
                </div>
                <div className="col-span-3">
                  <Select
                    value={l.pack_type}
                    onChange={(e) => setLines((ls) => ls.map((x) => (x.key === l.key ? { ...x, pack_type: e.target.value as PackType } : x)))}
                  >
                    {(Object.keys(PACK_TYPE_LABELS) as PackType[])
                      .filter((p) => p !== 'REPACK_MIX')
                      .map((p) => (
                        <option key={p} value={p}>{PACK_TYPE_LABELS[p]}</option>
                      ))}
                  </Select>
                </div>
                <div className="col-span-2">
                  <Input
                    type="number" min="0" step="any"
                    placeholder={l.pack_type === 'LOOSE_KG' ? 'pcs' : l.pack_type === 'BOX_4KG' ? 'boxes' : 'crates'}
                    value={l.pack_qty}
                    onChange={(e) => setLines((ls) => ls.map((x) => (x.key === l.key ? { ...x, pack_qty: e.target.value } : x)))}
                  />
                </div>
                <div className="col-span-2 font-semibold text-avocado-800">{fmtPcs(pcs)} pcs</div>
                <div className="col-span-2 text-xs text-slate-500">
                  {l.pack_type === 'BOX_4KG'
                    ? `${fmtDec(piecesTo4kgBoxes(pcs, l.count_code))} boxes`
                    : l.pack_type === 'CRATE_10KG'
                      ? `${fmtDec(piecesTo10kgCrates(pcs, l.count_code))} crates`
                      : `${fmtPcs(pcs)} pcs`}
                  {l.pack_type === 'LOOSE_KG' && (
                    <input
                      className="mt-1 w-24 rounded border border-slate-300 px-1.5 py-0.5 text-xs"
                      type="number" min="0" step="any" placeholder="≈ kg"
                      value={l.loose_kg}
                      onChange={(e) => setLines((ls) => ls.map((x) => (x.key === l.key ? { ...x, loose_kg: e.target.value } : x)))}
                    />
                  )}
                </div>
                <div className="col-span-1 text-right">
                  {lines.length > 1 && (
                    <Button variant="ghost" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>✕</Button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3">
          <div className="text-sm text-slate-600">
            Total receipt: <b className="text-avocado-900">{fmtPcs(totalPcs)} pcs</b>{' '}
            <Badge tone="green">stored in pieces</Badge>
          </div>
          <Button onClick={submit} disabled={busy}>
            {busy ? 'Saving…' : 'Record import'}
          </Button>
        </div>
      </Card>

      <Card
        title="Import receipt history"
        actions={
          <>
            <SearchInput
              value={receiptSearch}
              onChange={setReceiptSearch}
              placeholder="Container / brand / notes…"
              className="w-64"
            />
            <Button variant="ghost" onClick={() => setReceiptReload((value) => value + 1)}>↻ Refresh</Button>
          </>
        }
      >
        {receiptLoadError && <p className="mb-3 text-sm text-red-700">{receiptLoadError}</p>}
        {receiptLoading ? (
          <p className="text-sm text-slate-500">Loading import history…</p>
        ) : receiptPager.total ? (
          <>
            <Table headers={['Date', 'Brand', 'Container', 'Branch / Storage', 'Lines', 'Imported (base unit)', 'Status', 'Actions']}>
              {receiptPager.visible.map((receipt) => {
                const brand = receipt.brand_name ?? masters.brands.find((item) => item.id === receipt.brand_id)?.name ?? `Brand #${receipt.brand_id}`
                const branch = receipt.branch_name ?? masters.branches.find((item) => item.id === receipt.branch_id)?.name ?? `Branch #${receipt.branch_id}`
                const expanded = expandedReceipts.has(receipt.id)
                const packs: string[] = []
                if (receipt.total_boxes) packs.push(`${fmtDec(receipt.total_boxes)} 4kg boxes`)
                if (receipt.total_crates) packs.push(`${fmtDec(receipt.total_crates)} 10kg crates`)
                if (receipt.total_loose_pcs) packs.push(`${fmtPcs(receipt.total_loose_pcs)} loose pcs`)
                return (
                  <Fragment key={receipt.id}>
                    <tr className="hover:bg-slate-50">
                      <td className="px-3 py-2 text-xs">{receipt.movement_date}</td>
                      <td className="px-3 py-2">{brand}</td>
                      <td className="px-3 py-2 font-mono text-xs">
                        <button
                          type="button"
                          onClick={() => toggleReceipt(receipt.id)}
                          aria-expanded={expanded}
                          title="Show the lines in this import"
                          className="font-semibold text-avocado-800 hover:underline"
                        >
                          {expanded ? '▾' : '▸'} {receipt.container_code}
                        </button>
                      </td>
                      <td className="px-3 py-2 text-xs">{branch}{receipt.storage_name ? ` · ${receipt.storage_name}` : ''}</td>
                      <td className="px-3 py-2 text-center">{receipt.line_count ?? 0}</td>
                      <td className="cell-wrap px-3 py-2 font-semibold">
                        {packs.length ? packs.join(' · ') : `${fmtPcs(receipt.total_pcs ?? 0)} pcs`}
                      </td>
                      <td className="px-3 py-2"><Badge tone={receipt.status === 'VOIDED' ? 'red' : receipt.status === 'EDITED' ? 'amber' : 'green'}>{receipt.status}</Badge></td>
                      <td className="px-3 py-2 text-right">
                        <div className="flex justify-end gap-1">
                          {receipt.status !== 'VOIDED' && canEditReceipt(receipt) && (
                            <Button variant="ghost" onClick={() => void openReceiptEdit(receipt)} className="px-2 py-1 text-xs">
                              Edit
                            </Button>
                          )}
                          {receipt.status !== 'VOIDED' && user?.role === 'ADMIN' && (
                            <Button variant="danger" onClick={() => void deleteReceipt(receipt)} className="px-2 py-1 text-xs">
                              Void
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={8} className="bg-slate-50 px-4 py-3">
                          {receiptLines[receipt.id] ? (
                            <Table headers={['Count', 'Pack type', 'Received (base unit)', '≈ Pieces', 'Notes']}>
                              {receiptLines[receipt.id].map((line, idx) => (
                                <tr key={`${receipt.id}-${idx}`}>
                                  <td className="px-3 py-2">{line.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : line.count_code}</td>
                                  <td className="px-3 py-2 text-xs">{PACK_TYPE_LABELS[line.pack_type] ?? line.pack_type}</td>
                                  <td className="px-3 py-2 font-semibold">{lineBaseQty(line)}</td>
                                  <td className="px-3 py-2 text-xs text-slate-500">{fmtPcs(line.delta_pcs)} pcs</td>
                                  <td className="cell-wrap px-3 py-2 text-xs text-slate-500">
                                    {line.loose_kg ? `≈ ${fmtDec(line.loose_kg)} kg` : '—'}
                                  </td>
                                </tr>
                              ))}
                            </Table>
                          ) : <p className="text-sm text-slate-500">Loading import lines…</p>}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </Table>
            <PagerFooter
              total={receiptPager.total}
              shown={receiptPager.visible.length}
              expanded={receiptPager.expanded}
              onToggle={receiptPager.toggle}
            />
          </>
        ) : (
          <p className="text-sm text-slate-500">
            {receiptSearch.trim() ? `No import receipts match “${receiptSearch.trim()}”.` : 'No import receipts recorded yet.'}
          </p>
        )}
      </Card>

      <Modal
        open={!!editingReceipt}
        title={`Correct import ${editingReceipt?.container_code ?? ''}`}
        onClose={() => setEditingReceipt(null)}
        wide
      >
        {editingReceipt && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Field label="Brand">
                <Input readOnly value={masters.brands.find((item) => item.id === editingReceipt.brand_id)?.name ?? ''} />
              </Field>
              <Field label="Container / shipment ID">
                <Input readOnly value={editingReceipt.container_code} />
              </Field>
              <Field label="Receipt date" required>
                <Input type="date" value={editArrival} onChange={(event) => setEditArrival(event.target.value)} />
              </Field>
              <Field label="Notes">
                <TextArea value={editNotes} onChange={(event) => setEditNotes(event.target.value)} />
              </Field>
              <Field label="Branch" required>
                <Select
                  value={editBranchId}
                  onChange={(event) => {
                    setEditBranchId(Number(event.target.value))
                    setEditStorageId('')
                  }}
                >
                  <option value="">— select branch —</option>
                  {masters.branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name} ({branch.code})</option>)}
                </Select>
              </Field>
              <Field label="Storage location" required>
                <Select
                  value={editStorageId}
                  onChange={(event) => setEditStorageId(event.target.value ? Number(event.target.value) : '')}
                  disabled={!editBranchId}
                >
                  <option value="">— select storage —</option>
                  {editStorages.map((storage) => <option key={storage.id} value={storage.id}>{storage.name}</option>)}
                </Select>
              </Field>
            </div>
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold">Receipt lines</h3>
              <Button variant="secondary" onClick={() => setEditLines((current) => [...current, newLine(countOptions[0] ?? '20')])}>
                ＋ Add line
              </Button>
            </div>
            {editLoading ? <p className="text-sm text-slate-500">Loading receipt…</p> : (
              <div className="space-y-2">
                {editLines.map((line) => {
                  const qty = Number(line.pack_qty) || 0
                  const pcs = linePieces(line.pack_type, qty, line.count_code)
                  return (
                    <div key={line.key} className="grid grid-cols-12 items-center gap-2">
                      <div className="col-span-2">
                        <Select value={line.count_code} onChange={(event) => setEditLines((current) => current.map((item) => item.key === line.key ? { ...item, count_code: event.target.value } : item))}>
                          {countOptions.map((count) => <option key={count} value={count}>{count}</option>)}
                        </Select>
                      </div>
                      <div className="col-span-3">
                        <Select value={line.pack_type} onChange={(event) => setEditLines((current) => current.map((item) => item.key === line.key ? { ...item, pack_type: event.target.value as PackType } : item))}>
                          {(Object.keys(PACK_TYPE_LABELS) as PackType[]).map((pack) => <option key={pack} value={pack}>{PACK_TYPE_LABELS[pack]}</option>)}
                        </Select>
                      </div>
                      <div className="col-span-2">
                        <Input type="number" min="0" step="any" value={line.pack_qty} onChange={(event) => setEditLines((current) => current.map((item) => item.key === line.key ? { ...item, pack_qty: event.target.value } : item))} />
                      </div>
                      <div className="col-span-2 text-xs font-semibold">{fmtPcs(pcs)} pcs</div>
                      <div className="col-span-2">
                        {line.pack_type === 'LOOSE_KG' && (
                          <Input type="number" min="0" step="any" placeholder="kg (optional)" value={line.loose_kg} onChange={(event) => setEditLines((current) => current.map((item) => item.key === line.key ? { ...item, loose_kg: event.target.value } : item))} />
                        )}
                      </div>
                      <div className="col-span-1 text-right">
                        <Button variant="ghost" disabled={editLines.length <= 1} onClick={() => setEditLines((current) => current.filter((item) => item.key !== line.key))}>✕</Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
            <p className="rounded border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              The server will allow this correction only for the receipt owner within three days, or for an admin at any time. Later stock movements must be corrected first.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditingReceipt(null)}>Cancel</Button>
              <Button onClick={() => void saveReceiptEdit()} disabled={busy || editLoading}>{busy ? 'Saving…' : 'Save correction'}</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
