// ============================================================================
// Branch / storage transfers — transfer-note workflow.
//
//   1. CREATE  — pick lots, set qty in the lot's pack unit, choose destination.
//                A Transfer Note is generated and the stock goes "in transit".
//   2. PRINT   — the note (all inventory lines + a receiver signature block)
//                can be downloaded / printed at any time and travels with the goods.
//   3. RECEIVE — the receiver signs the copy. The operator either ticks
//                "received correctly", or enters what actually arrived, and
//                attaches the photo/scan of the signed copy.
//   4. DIFFERENCE — anything short stays ON HOLD (still in transit). It is then
//                settled per line: back to the origin, or damaged in transit.
//   5. ADMIN   — can edit or void any note at any time (operators only within 3
//                days, and only their own notes).
// ============================================================================

import { useEffect, useMemo, useState } from 'react'
import { call, today } from '../lib/api'
import {
  Badge, Button, Card, EmptyState, Field, Input, Modal, PagerFooter, SearchInput, Select, StatCard, Table, TextArea,
  useAsyncAction, usePager, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { storageForBranch } from '../services/ledgerService'
import { fmtPcs, parseCount, fmtDec } from '../services/conversions'
import { piecesTo4kgBoxes, piecesTo10kgCrates } from '../services/conversions'
import { useAuth } from '../services/authStore'
import type {
  InventoryRow, TransferNote, TransferNoteLine, TransferNotePhoto,
  TransferNoteStatus, TransferHoldSummary,
} from '../types/api'

type NoteDetail = TransferNote & { lines: TransferNoteLine[]; photos: TransferNotePhoto[] }

/** Loads and renders a stored transfer-note photo (async URL). */
function NotePhoto({
  noteId,
  filename,
  onRemove,
  onOpen,
}: {
  noteId: number
  filename: string
  onRemove?: () => void
  onOpen?: (url: string) => void
}) {
  const [url, setUrl] = useState<string | null>(null)
  const [loadError, setLoadError] = useState(false)
  useEffect(() => {
    let alive = true
    let objectUrl: string | null = null
    setUrl(null)
    setLoadError(false)
    void window.api.stock.getPhoto(noteId, filename).then((u) => {
      objectUrl = u
      if (alive) setUrl(u)
      else URL.revokeObjectURL(u)
    }).catch(() => {
      if (alive) setLoadError(true)
    })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId, filename])
  if (loadError) return <p className="text-sm text-red-600">Unable to load this transfer note image.</p>
  if (!url) return <div className="h-32 w-full animate-pulse rounded-lg bg-slate-100" />
  return (
    <div className="overflow-hidden rounded-lg border border-slate-200">
      <button type="button" className="block w-full cursor-zoom-in bg-slate-100" onClick={() => onOpen?.(url)} aria-label={`View ${filename} full size`}>
        <img src={url} alt="transfer note" onError={() => setLoadError(true)} className="max-h-52 w-full object-contain" />
      </button>
      {onRemove && (
        <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-2 py-1.5 text-[11px] text-slate-500">
          <span className="truncate">{filename}</span>
          <button className="font-semibold text-red-600 hover:underline" onClick={onRemove}>Remove</button>
        </div>
      )}
    </div>
  )
}

const STATUS_TONE: Record<TransferNoteStatus, 'green' | 'amber' | 'blue' | 'slate' | 'red'> = {
  IN_TRANSIT: 'blue',
  ON_HOLD: 'amber',
  COMPLETED: 'green',
  CLOSED: 'slate',
  CANCELLED: 'red',
}


export default function TransferForm({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const toast = useToast()
  const isAdmin = useAuth((s) => s.user?.role === 'ADMIN')
  const { busy, run } = useAsyncAction()

  const { data: inventory, refresh: refreshInv } = useReload<InventoryRow[]>(
    () => call(window.api.stock.inventory({ include_zero: false })),
  )
  const { data: transferNotes, refresh: refreshNotes } = useReload<NoteDetail[]>(
    () => call(window.api.stock.listTransferNotes({})),
  )
  const { data: holdSummary, refresh: refreshSummary } = useReload<TransferHoldSummary>(
    () => call(window.api.stock.transferHoldSummary()),
  )

  // ---- source filters (for create)
  const [branchId, setBranchId] = useState<number | ''>('')
  const [brandId, setBrandId] = useState<number | ''>('')
  const [search, setSearch] = useState('')

  // ---- destination
  const [toBranch, setToBranch] = useState<number | ''>('')
  const [toStorage, setToStorage] = useState<number | ''>('')
  const [date, setDate] = useState(today())
  const [notes, setNotes] = useState('')
  const [vehicleNo, setVehicleNo] = useState('')
  const [driverName, setDriverName] = useState('')
  const [openNoteSearch, setOpenNoteSearch] = useState('')
  const [allNoteSearch, setAllNoteSearch] = useState('')
  const [showLotList, setShowLotList] = useState(true)

  // ---- multi-select lots: inventoryId -> qty string ('' = full balance)
  const [selected, setSelected] = useState<Map<number, string>>(new Map())

  // ---- modals
  const [activeNote, setActiveNote] = useState<NoteDetail | null>(null)
  const [confirmingNote, setConfirmingNote] = useState<NoteDetail | null>(null)
  const [resolvingNote, setResolvingNote] = useState<NoteDetail | null>(null)
  const [editingNote, setEditingNote] = useState<NoteDetail | null>(null)

  // ---- receive form
  const [allOk, setAllOk] = useState(true)
  const [receivedBy, setReceivedBy] = useState('')
  const [receivedDate, setReceivedDate] = useState(today())
  const [receivedNotes, setReceivedNotes] = useState('')
  const [receivedQtys, setReceivedQtys] = useState<Map<number, string>>(new Map())
  const [photoData, setPhotoData] = useState<{ base64: string; name: string; type: string } | null>(null)
  const [photoPreview, setPhotoPreview] = useState<{ url: string; filename: string } | null>(null)

  // ---- resolve-hold form: line_id -> { returned, damaged, notes }
  const [holdEntries, setHoldEntries] = useState<Map<number, { returned: string; damaged: string; notes: string }>>(new Map())

  const destStorages = useMemo(() => storageForBranch(masters, toBranch || null), [masters, toBranch])

  const rows = useMemo(() => {
    let list = inventory ?? []
    if (branchId) list = list.filter((r) => r.branch_id === branchId)
    if (brandId) list = list.filter((r) => r.brand_id === brandId)
    const q = search.trim().toLowerCase()
    if (q) {
      list = list.filter(
        (r) =>
          r.container_code?.toLowerCase().includes(q) ||
          (r.brand_name ?? '').toLowerCase().includes(q) ||
          r.count_code.toLowerCase().includes(q),
      )
    }
    return list
  }, [inventory, branchId, brandId, search])

  // Drop selections that no longer exist in the visible list
  useEffect(() => {
    setSelected((sel) => {
      const ids = new Set(rows.map((r) => r.id))
      let changed = false
      const next = new Map<number, string>()
      sel.forEach((qty, id) => {
        if (ids.has(id)) next.set(id, qty)
        else changed = true
      })
      return changed ? next : sel
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length])

  useEffect(() => {
    if (destStorages.length === 1) setToStorage(destStorages[0].id)
    else if (!destStorages.some((s) => s.id === toStorage)) setToStorage('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toBranch])

  // ---- Unit per lot: derived from pack_type. Box / Crate / pcs.
  const PACK_UNIT: Record<string, { label: string; per: number }> = {
    BOX_4KG: { label: '4kg boxes', per: 1 },
    CRATE_10KG: { label: '10kg crates', per: 1 },
    LOOSE_KG: { label: 'pcs', per: 1 },
    REPACK_MIX: { label: 'pcs', per: 1 },
  }
  // For BOX_4KG/CRATE_10KG with numeric count, per = count (or count*2.5).
  const lotUnit = (r: { pack_type: string; count_code: string }): { label: string; per: number } => {
    if (r.pack_type === 'CRATE_10KG') {
      const c = parseCount(r.count_code)
      return { label: '10kg crates', per: c ? c * 2.5 : 42.5 }
    }
    if (r.pack_type === 'BOX_4KG') {
      const c = parseCount(r.count_code)
      return { label: '4kg boxes', per: c ?? 17 }
    }
    // LOOSE_KG / REPACK_MIX — entered directly in pcs
    return PACK_UNIT[r.pack_type] ?? { label: 'pcs', per: 1 }
  }
  const lotMax = (r: InventoryRow) => Math.floor(r.qty_pcs / lotUnit(r).per)
  /** Quantity expressed in the lot's pack unit. */
  const inUnits = (pcs: number, line: { pack_type: string; count_code: string }) => {
    const u = lotUnit(line)
    return u.per === 1 ? `${fmtPcs(pcs)} pcs` : `${fmtDec(pcs / u.per, 2)} ${u.label}`
  }
  const settlementOverLimit = resolvingNote?.lines.some((line) => {
    const entry = holdEntries.get(line.id)
    if (!entry) return false
    const per = lotUnit(line).per
    const entered = Math.round((parseFloat(entry.returned) || 0) * per)
      + Math.round((parseFloat(entry.damaged) || 0) * per)
    return entered > (line.hold_pcs ?? 0)
  }) ?? false

  // Resolve effective pcs per selection ('' → full balance, capped)
  const entries = useMemo(() => {
    const out: Array<{ row: InventoryRow; pcs: number; valid: boolean }> = []
    for (const [id, qtyStr] of selected) {
      const row = (inventory ?? []).find((r) => r.id === id)
      if (!row) continue
      const per = lotUnit(row).per
      const pcs = qtyStr === '' ? row.qty_pcs : Math.round((parseInt(qtyStr, 10) || 0) * per)
      out.push({ row, pcs, valid: pcs > 0 && pcs <= row.qty_pcs })
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, inventory])

  const totalPcs = entries.reduce((s, e) => s + (e.pcs > 0 ? e.pcs : 0), 0)
  const anyInvalid = entries.some((e) => !e.valid)
  const canCreate = entries.length > 0 && !anyInvalid && !!toBranch && !!toStorage && !!branchId && vehicleNo.trim().length > 0

  // A note's lots must all sit in one source storage — derive it from the picks.
  const sourceStorageId = useMemo(() => {
    const storages = new Set(entries.map((e) => e.row.storage_location_id))
    return storages.size === 1 ? [...storages][0] : null
  }, [entries])

  function toggle(id: number, on: boolean) {
    setSelected((sel) => {
      const next = new Map(sel)
      if (on) {
        if (!next.has(id)) next.set(id, '')
      } else {
        next.delete(id)
      }
      return next
    })
  }

  function setQty(id: number, qty: string) {
    setSelected((sel) => {
      const next = new Map(sel)
      if (qty === '') next.set(id, '')
      else {
        const n = Math.round(parseInt(qty, 10) || 0)
        next.set(id, String(n))
      }
      return next
    })
  }

  function reloadAll() {
    refreshInv()
    refreshNotes()
    refreshSummary()
    onSaved()
  }

  async function createNote() {
    if (!canCreate) {
      toast('error', 'Select one or more lots, set quantities, choose the destination, and enter the vehicle number.')
      return
    }
    if (sourceStorageId == null) {
      toast('error', 'A transfer note must draw from a single source storage location. Filter by one storage.')
      return
    }
    await run(async () => {
      const res = await call(
        window.api.stock.createTransferNote({
          lines: entries.map((e) => ({ inventory_id: e.row.id, qty_pcs: e.pcs })),
          from_branch_id: branchId as number,
          from_storage_location_id: sourceStorageId,
          to_branch_id: toBranch as number,
          to_storage_location_id: toStorage as number,
          movement_date: date,
          notes: notes.trim() || null,
          vehicle_no: vehicleNo.trim() || null,
          driver_name: driverName.trim() || null,
        }),
      )
      setSelected(new Map())
      setNotes('')
      reloadAll()
      // Offer the printable copy straight away — it travels with the goods.
      if (res?.note_id) {
        const full = await call(window.api.stock.getTransferNote(res.note_id))
        const { downloadTransferNotePDF } = await import('../services/pdfGenerator')
        downloadTransferNotePDF(full as any)
      }
    }, `Transfer note created — stock is now in transit and the note is printing.`)
  }

  async function openNote(note: TransferNote) {
    try {
      setActiveNote(await call(window.api.stock.getTransferNote(note.id)))
    } catch (e) {
      toast('error', (e as Error).message)
    }
  }

  async function printNote(note: TransferNote) {
    try {
      const full = await call(window.api.stock.getTransferNote(note.id))
      const { downloadTransferNotePDF } = await import('../services/pdfGenerator')
      downloadTransferNotePDF(full as any)
    } catch (e) {
      toast('error', (e as Error).message)
    }
  }

  // ---- Receive modal -----------------------------------------------------
  async function openConfirm(note: TransferNote) {
    try {
      const full = await call(window.api.stock.getTransferNote(note.id))
      setConfirmingNote(full)
      setAllOk(true)
      setReceivedBy('')
      setReceivedDate(today())
      setReceivedNotes('')
      setPhotoData(null)
      // Pre-fill received qty = sent qty
      const map = new Map<number, string>()
      full.lines.forEach((l) => map.set(l.inventory_id, String(Math.round(l.sent_pcs / lotUnit(l).per))))
      setReceivedQtys(map)
    } catch (e) {
      toast('error', (e as Error).message)
    }
  }

  function onPhotoChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) { setPhotoData(null); return }
    if (!file.type.startsWith('image/')) {
      toast('error', 'Attach an image (photo or scan of the signed transfer copy).')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = reader.result as string
      const base64 = dataUrl.split(',')[1] ?? ''
      setPhotoData({ base64, name: file.name, type: file.type })
    }
    reader.readAsDataURL(file)
  }

  async function confirmNote() {
    if (!confirmingNote) return
    if (!receivedBy.trim()) {
      toast('error', 'Enter the name of the person who received the goods.')
      return
    }
    if (!receivedDate) {
      toast('error', 'Select the date the goods were received.')
      return
    }
    if (!allOk && !photoData) {
      toast('error', 'For a difference, attach the photo/scan of the signed transfer copy.')
      return
    }

    const lines = confirmingNote.lines.map((l) => {
      const per = lotUnit(l).per
      const qtyVal = receivedQtys.get(l.inventory_id) ?? ''
      const receivedPcs = qtyVal === '' ? 0 : Math.round((parseInt(qtyVal, 10) || 0) * per)
      return { inventory_id: l.inventory_id, received_pcs: receivedPcs }
    })

    await run(async () => {
      const res = await call(
        window.api.stock.confirmTransferNote({
          note_id: confirmingNote.id,
          received_by_name: receivedBy.trim(),
          movement_date: receivedDate,
          all_ok: allOk,
          received_notes: receivedNotes.trim() || null,
          lines,
        }),
      )
      if (photoData) {
        await call(
          window.api.stock.uploadTransferNotePhoto({
            note_id: confirmingNote.id,
            filename: photoData.name,
            content_type: photoData.type,
            size_bytes: 0,
            base64: photoData.base64,
          }),
        )
      }
      setConfirmingNote(null)
      setPhotoData(null)
      reloadAll()
      if (res?.hold_pcs && res.hold_pcs > 0) {
        toast('info', `${fmtPcs(res.hold_pcs)} pcs are on hold — settle them as returned to origin or damaged in transit.`)
      }
    }, `Receipt recorded for ${confirmingNote.note_no}.`)
  }

  // ---- Resolve the on-hold difference ------------------------------------
  async function openResolve(note: TransferNote) {
    try {
      const full = await call(window.api.stock.getTransferNote(note.id))
      setResolvingNote(full)
      const map = new Map<number, { returned: string; damaged: string; notes: string }>()
      full.lines.forEach((l) => {
        if ((l.hold_pcs ?? 0) > 0) map.set(l.id, { returned: '', damaged: '', notes: '' })
      })
      setHoldEntries(map)
    } catch (e) {
      toast('error', (e as Error).message)
    }
  }

  async function submitResolve() {
    if (!resolvingNote) return
    const lines = [...holdEntries.entries()].map(([line_id, v]) => {
      const line = resolvingNote.lines.find((candidate) => candidate.id === line_id)
      if (!line) return null
      const per = lotUnit(line).per
      return {
        line_id,
        returned_pcs: Math.round((parseFloat(v.returned) || 0) * per),
        damaged_pcs: Math.round((parseFloat(v.damaged) || 0) * per),
        notes: v.notes.trim() || null,
      }
    }).filter((line): line is NonNullable<typeof line> => Boolean(line && (line.returned_pcs || line.damaged_pcs)))

    if (!lines.length) {
      toast('error', 'Enter the quantity that came back or was damaged.')
      return
    }

    await run(async () => {
      const res = await call(window.api.stock.resolveTransferHold(resolvingNote.id, {
        lines,
        movement_date: today(),
      }))
      const full = await call(window.api.stock.getTransferNote(resolvingNote.id))
      reloadAll()
      if (res?.status === 'CLOSED') {
        setResolvingNote(null)
        setHoldEntries(new Map())
        toast('success', `${resolvingNote.note_no} closed — difference fully settled.`)
      } else {
        setResolvingNote(full)
        setHoldEntries(new Map(full.lines
          .filter((line) => (line.hold_pcs ?? 0) > 0)
          .map((line) => [line.id, { returned: '', damaged: '', notes: '' }])))
        toast('info', `${fmtPcs(res?.hold_pcs ?? 0)} pcs are still on hold.`)
      }
    }, 'Difference settled.')
  }

  // ---- Admin edit / void -------------------------------------------------
  function openEdit(note: TransferNote) {
    void call(window.api.stock.getTransferNote(note.id)).then((full) => {
      setEditingNote(full)
    })
  }

  async function submitEdit() {
    if (!editingNote) return
    await run(async () => {
      await call(window.api.stock.updateTransferNote(editingNote.id, {
        movement_date: editingNote.movement_date,
        notes: editingNote.notes ?? null,
        vehicle_no: editingNote.vehicle_no ?? null,
        driver_name: editingNote.driver_name ?? null,
      }))
      setEditingNote(null)
      reloadAll()
    }, `Transfer note ${editingNote.note_no} updated.`)
  }

  async function cancelNote(note: TransferNote) {
    if (!window.confirm(`Void transfer note ${note.note_no}?\nAll dispatched stock goes back to the source lots.`)) return
    await run(async () => {
      await call(window.api.stock.cancelTransferNote(note.id, 'Voided in app'))
      setActiveNote(null)
      reloadAll()
    }, `${note.note_no} voided — stock returned to the source lots.`)
  }

  async function removePhoto(photo: TransferNotePhoto) {
    if (!activeNote) return
    await run(async () => {
      await call(window.api.stock.deleteTransferNotePhoto(photo.id))
      const full = await call(window.api.stock.getTransferNote(activeNote.id))
      setActiveNote(full)
    }, 'Photo removed.')
  }

  // ---- Status badge helper
  const statusBadge = (s: TransferNoteStatus) => (
    <Badge tone={STATUS_TONE[s] ?? 'neutral'}>
      {s === 'IN_TRANSIT' ? 'In transit'
        : s === 'ON_HOLD' ? 'On hold'
        : s === 'COMPLETED' ? 'Completed'
        : s === 'CLOSED' ? 'Closed'
        : 'Cancelled'}
    </Badge>
  )

  const openNotes = (transferNotes ?? []).filter((n) => n.status === 'IN_TRANSIT' || n.status === 'ON_HOLD')
  const openNotePager = usePager(openNotes, 8)
  const allNotePager = usePager(transferNotes ?? [], 10)
  const lotPager = usePager(rows, 12)

  return (
    <div className="w-full space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Branch & Storage Transfers</h2>

      {/* ---------------- In-transit strip ---------------- */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="In transit notes" sub="Dispatched, not received yet" value={String(holdSummary?.in_transit_notes ?? 0)} />
        <StatCard label="In transit pcs" sub="Not yet arrived" value={fmtPcs(holdSummary?.in_transit_pcs ?? 0)} />
        <StatCard label="On hold notes" sub="Received with a difference" value={String(holdSummary?.on_hold_notes ?? 0)} tone={holdSummary?.on_hold_notes ? 'warn' : 'default'} />
        <StatCard label="On hold pcs" sub="Awaiting return / damage" value={fmtPcs(holdSummary?.on_hold_pcs ?? 0)} tone={holdSummary?.on_hold_pcs ? 'warn' : 'default'} />
      </div>

      {/* ---------------- Create ---------------- */}
      <Card
        title={
          <>
            Create a transfer note (stock leaves — goes in transit)
            <span className="ml-2 font-normal text-xs text-slate-500">
              Qty in the lot's pack unit (4kg box / 10kg crate / pcs)
            </span>
          </>
        }
        actions={
          <>
            <Button variant="ghost" onClick={() => setSelected(new Map(rows.map((r) => [r.id, ''])))}>
              Select all visible
            </Button>
            <Button variant="ghost" onClick={() => setSelected(new Map())} disabled={!selected.size}>
              Clear
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <Field label="From branch" required>
            <Select value={branchId} onChange={(e) => setBranchId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">All branches</option>
              {masters.branches.map((b) => (
                <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
              ))}
            </Select>
          </Field>
          <Field label="Brand">
            <Select value={brandId} onChange={(e) => setBrandId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">All brands</option>
              {masters.brands.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </Select>
          </Field>
          <Field label="Search">
            <Input
              placeholder="container / brand / count…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </Field>
        </div>

        <div className="mt-3">
          {rows.length ? (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-slate-500">
                {rows.length} source lot{rows.length === 1 ? '' : 's'}
              </span>
              <Button variant="ghost" size="sm" onClick={() => setShowLotList((v) => !v)}>
                {showLotList ? '▲ Collapse lots' : '▼ Expand lots'}
              </Button>
            </div>
          ) : null}
          {showLotList && rows.length ? (
            <>
              <Table headers={['', 'Brand', 'Container', 'Count', 'Branch / Storage', 'Available', 'Move qty']}>
                {lotPager.visible.map((r) => {
                  const on = selected.has(r.id)
                  const qtyVal = selected.get(r.id) ?? ''
                  const unit = lotUnit(r)
                  return (
                    <tr key={r.id} className={on ? 'bg-avocado-50' : 'hover:bg-slate-50'}>
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={(e) => toggle(r.id, e.target.checked)}
                          className="size-4 accent-avocado-600"
                        />
                      </td>
                      <td className="px-3 py-2">{r.brand_name}</td>
                      <td className="px-3 py-2 font-mono text-xs">{r.container_code}</td>
                      <td className="px-3 py-2">
                        {r.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : r.count_code}
                      </td>
                      <td className="px-3 py-2 text-xs">{r.branch_code} · {r.storage_name}</td>
                      <td className="px-3 py-2 text-xs text-slate-600">
                        {fmtPcs(r.qty_pcs)} pcs
                        {r.pack_type === 'BOX_4KG' && ` · ${fmtDec(piecesTo4kgBoxes(r.qty_pcs, r.count_code))} bx`}
                        {r.pack_type === 'CRATE_10KG' && ` · ${fmtDec(piecesTo10kgCrates(r.qty_pcs, r.count_code))} cr`}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <Input
                            type="number"
                            min="1"
                            max={lotMax(r)}
                            placeholder={String(lotMax(r))}
                            value={on ? (qtyVal === '' ? '' : qtyVal) : ''}
                            disabled={!on}
                            onChange={(e) => setQty(r.id, e.target.value)}
                            className="w-24"
                          />
                          <span className="w-20 shrink-0 text-[11px] text-slate-500">{unit.label}</span>
                        </div>
                        {on && qtyVal !== '' && (
                          <div className="mt-1 text-[11px] text-slate-500">
                            = {fmtPcs(Math.round((parseInt(qtyVal, 10) || 0) * unit.per))} pcs
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </Table>
              <PagerFooter
                total={lotPager.total}
                shown={lotPager.visible.length}
                expanded={lotPager.expanded}
                onToggle={lotPager.toggle}
              />
            </>
          ) : showLotList && (
            <EmptyState message="No stock matches — record an import first, or widen the filters." />
          )}
        </div>
      </Card>

      {entries.length > 0 && (
        <Card title={`Transfer note — ${entries.length} lot(s), ${fmtPcs(totalPcs)} pcs total`}>
          {anyInvalid && (
            <p className="mb-3 text-xs font-semibold text-red-600">
              One or more quantities are invalid (must be 1…available balance).
            </p>
          )}
          {!branchId && (
            <p className="mb-3 text-xs font-semibold text-amber-600">
              Select a "From branch" — the source branch for this transfer note.
            </p>
          )}
          {branchId && sourceStorageId == null && (
            <p className="mb-3 text-xs font-semibold text-amber-600">
              A transfer note draws from one storage location. The selected lots sit in different storages.
            </p>
          )}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
            <Field label="To branch" required>
              <Select value={toBranch} onChange={(e) => setToBranch(e.target.value ? Number(e.target.value) : '')}>
                <option value="">— select —</option>
                {masters.branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
                ))}
              </Select>
            </Field>
            <Field label="To storage" required>
              <Select value={toStorage} onChange={(e) => setToStorage(e.target.value ? Number(e.target.value) : '')} disabled={!toBranch}>
                <option value="">— select —</option>
                {destStorages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · {s.type === 'COLD_STORAGE' ? '❄' : '🏬'}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Transfer date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Vehicle No" required hint="Required — the vehicle moves the goods.">
              <Input value={vehicleNo} onChange={(e) => setVehicleNo(e.target.value)} placeholder="e.g. MH01AB1234" />
            </Field>
            <Field label="Driver Name">
              <Input value={driverName} onChange={(e) => setDriverName(e.target.value)} placeholder="e.g. Ramesh" />
            </Field>
            <Field label="Notes">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="optional" />
            </Field>
          </div>

          <div className="mt-3 flex items-center justify-between">
            <div className="max-w-2xl text-xs text-slate-600">
              {entries.map((e) => (
                <div key={e.row.id}>
                  • {e.row.brand_name} · {e.row.container_code} · count {e.row.count_code} ·{' '}
                  <b>{inUnits(e.pcs, e.row)}</b>
                </div>
              ))}
              <div className="mt-2 text-[11px] text-slate-500">
                The printable transfer note opens straight after saving — print it, have it signed, and attach the photo when the goods are received.
              </div>
            </div>
            <Button onClick={createNote} disabled={!canCreate || busy}>
              {busy ? 'Saving…' : 'Create transfer note'}
            </Button>
          </div>
        </Card>
      )}

      {/* ---------------- Open notes: in transit / on hold ---------------- */}
      <Card
        title={`Open transfer notes (${openNotes.length})`}
        collapsible
        defaultOpen
      >
        {openNotePager.total ? (
          <>
          <Table headers={['Note', 'Date', 'From → To', 'Status', 'Sent', 'Received', 'On hold', 'Actions']}>
            {openNotePager.visible.map((n) => {
              const sent = n.lines.reduce((s: number, l: TransferNoteLine) => s + l.sent_pcs, 0)
              const received = n.lines.reduce((s: number, l: TransferNoteLine) => s + (l.received_pcs ?? 0), 0)
              return (
                <tr key={n.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2 font-mono text-xs font-semibold text-avocado-800">{n.note_no}</td>
                  <td className="px-3 py-2 text-xs">{n.movement_date}</td>
                  <td className="px-3 py-2 text-xs">{n.from_branch_name} → {n.to_branch_name}</td>
                  <td className="px-3 py-2">{statusBadge(n.status)}</td>
                  <td className="px-3 py-2 text-xs font-semibold">{fmtPcs(sent)} pcs</td>
                  <td className="px-3 py-2 text-xs">{n.status === 'IN_TRANSIT' ? '—' : `${fmtPcs(received)} pcs`}</td>
                  <td className="px-3 py-2 text-xs">
                    {n.status === 'ON_HOLD'
                      ? <span className="font-semibold text-amber-700">{fmtPcs(n.hold_pcs ?? 0)} pcs</span>
                      : <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button variant="secondary" size="sm" onClick={() => openNote(n)}>Details</Button>
                      <Button variant="ghost" size="sm" onClick={() => printNote(n)} title="Download / print the transfer note">
                        🖨 Note
                      </Button>
                      {n.status === 'IN_TRANSIT' && (
                        <Button variant="secondary" size="sm" onClick={() => openConfirm(n)}>Receive</Button>
                      )}
                      {n.status === 'ON_HOLD' && (
                        <Button variant="secondary" size="sm" onClick={() => openResolve(n)}>Settle difference</Button>
                      )}
                      {(isAdmin || n.status !== 'COMPLETED') && (
                        <Button variant="ghost" size="sm" onClick={() => openEdit(n)} title="Edit date / vehicle / driver / remarks">
                          Edit
                        </Button>
                      )}
                      {(isAdmin || n.status === 'IN_TRANSIT') && (
                        <Button variant="danger" size="sm" onClick={() => cancelNote(n)} title="Void the note and return the stock">
                          Void
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </Table>
          <PagerFooter
            total={openNotePager.total}
            shown={openNotePager.visible.length}
            expanded={openNotePager.expanded}
            onToggle={openNotePager.toggle}
          />
          </>
        ) : (
          <EmptyState message="No open transfer notes — create one above to send stock to another branch." />
        )}
      </Card>

      {/* ---------------- All notes ---------------- */}
      <Card
        title={`All transfer notes (${allNotePager.total})`}
        collapsible
        defaultOpen={false}
      >
        {allNotePager.total ? (
          <>
          <Table headers={['Note', 'Date', 'From → To', 'Status', 'Received by', 'Settled', 'Actions']}>
            {allNotePager.visible.map((n) => (
              <tr key={n.id} className="hover:bg-slate-50">
                <td className="px-3 py-2 font-mono text-xs font-semibold text-avocado-800">{n.note_no}</td>
                <td className="px-3 py-2 text-xs">{n.movement_date}</td>
                <td className="px-3 py-2 text-xs">{n.from_branch_name} → {n.to_branch_name}</td>
                <td className="px-3 py-2">{statusBadge(n.status)}</td>
                <td className="px-3 py-2 text-xs text-slate-500">{n.received_by_name ?? '—'}</td>
                <td className="px-3 py-2 text-xs text-slate-500">
                  {n.status === 'CLOSED' ? (n.resolved_by_username ?? '—') : '—'}
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <Button variant="secondary" size="sm" onClick={() => openNote(n)}>Details</Button>
                    <Button variant="ghost" size="sm" onClick={() => printNote(n)} title="Download / print this transfer note">
                      🖨 Note
                    </Button>
                    {isAdmin && n.status !== 'CANCELLED' && (
                      <Button variant="ghost" size="sm" onClick={() => openEdit(n)}>Edit</Button>
                    )}
                    {isAdmin && (n.status === 'IN_TRANSIT' || n.status === 'ON_HOLD') && (
                      <Button variant="danger" size="sm" onClick={() => void cancelNote(n)}>Void</Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </Table>
          <PagerFooter
            total={allNotePager.total}
            shown={allNotePager.visible.length}
            expanded={allNotePager.expanded}
            onToggle={allNotePager.toggle}
          />
          </>
        ) : (
          <EmptyState message="No transfer notes yet." />
        )}
      </Card>

      {/* ---------- Note detail modal ---------- */}
      <Modal open={!!activeNote} title={activeNote ? `Transfer note ${activeNote.note_no}` : ''} onClose={() => setActiveNote(null)} wide>
        {activeNote && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span>{statusBadge(activeNote.status)}</span>
              <span className="text-slate-600">{activeNote.from_branch_name} → {activeNote.to_branch_name}</span>
              <span className="text-xs text-slate-500">{activeNote.movement_date}</span>
              {activeNote.vehicle_no && <span className="text-xs text-slate-500">🚚 {activeNote.vehicle_no}</span>}
              {activeNote.driver_name && <span className="text-xs text-slate-500">Driver: {activeNote.driver_name}</span>}
              {activeNote.received_by_name && (
                <span className="text-xs text-slate-500">Received by: <b>{activeNote.received_by_name}</b></span>
              )}
              {(activeNote.received_movement_date || activeNote.received_at) && (
                <span className="text-xs text-slate-500">
                  Received on: <b>{activeNote.received_movement_date ?? activeNote.received_at?.slice(0, 10)}</b>
                </span>
              )}
            </div>

            {activeNote.status === 'ON_HOLD' && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                <b>{fmtPcs(activeNote.hold_pcs)} pcs</b> are still in transit — the difference between what was sent and what arrived.
                Settle each line as <i>returned to origin</i> or <i>damaged in transit</i> to close this note.
              </div>
            )}

            <div>
              <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Lines</h4>
              <Table headers={['Brand', 'Container', 'Count', 'Pack', 'Sent', 'Received', 'Difference']}>
                {activeNote.lines.map((l) => {
                  const received = l.received_pcs ?? 0
                  const diff = l.sent_pcs - received
                  return (
                    <tr key={l.id}>
                      <td className="px-3 py-2">{l.brand_name}</td>
                      <td className="px-3 py-2 font-mono text-xs">{l.container_code}</td>
                      <td className="px-3 py-2">{l.count_code}</td>
                      <td className="px-3 py-2 text-xs">{lotUnit(l).label}</td>
                      <td className="px-3 py-2 text-sm font-semibold">{inUnits(l.sent_pcs, l)}</td>
                      <td className="px-3 py-2 text-sm font-semibold">
                        {activeNote.status === 'IN_TRANSIT' ? <span className="text-slate-400">—</span> : inUnits(received, l)}
                      </td>
                      <td className="px-3 py-2 text-xs">
                        {activeNote.status === 'IN_TRANSIT' ? (
                          <span className="text-slate-400">in transit</span>
                        ) : diff === 0 ? (
                          <span className="text-emerald-600">OK ✓</span>
                        ) : (l.returned_pcs ?? 0) > 0 || (l.damaged_pcs ?? 0) > 0 ? (
                          <span className="text-slate-600">
                            {(l.returned_pcs ?? 0) > 0 && `${fmtPcs(l.returned_pcs)} pcs returned`}
                            {(l.returned_pcs ?? 0) > 0 && (l.damaged_pcs ?? 0) > 0 && ' · '}
                            {(l.damaged_pcs ?? 0) > 0 && `${fmtPcs(l.damaged_pcs)} pcs damaged`}
                          </span>
                        ) : (
                          <span className="font-semibold text-amber-700">{fmtPcs(diff)} pcs on hold</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </Table>
            </div>

            {activeNote.notes && <p className="text-xs text-slate-600"><b>Dispatch notes:</b> {activeNote.notes}</p>}
            {activeNote.received_notes && <p className="text-xs text-slate-600"><b>Receiver remarks:</b> {activeNote.received_notes}</p>}
            {activeNote.cancel_reason && <p className="text-xs text-red-700"><b>Void reason:</b> {activeNote.cancel_reason}</p>}

            <div>
              <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Signed transfer copy</h4>
              {activeNote.photos.length ? (
                <div className="grid grid-cols-2 gap-3">
                  {activeNote.photos.map((p) => (
                    <NotePhoto
                      key={p.id}
                      noteId={activeNote.id}
                      filename={p.filename}
                      onOpen={(url) => setPhotoPreview({ url, filename: p.filename })}
                      onRemove={isAdmin ? () => removePhoto(p) : undefined}
                    />
                  ))}
                </div>
              ) : (
                <p className="text-sm text-slate-500">No photo attached yet.</p>
              )}
              <p className="mt-1 text-xs text-slate-500">Photos are automatically deleted after 30 days.</p>
            </div>

            <div className="flex flex-wrap justify-between gap-2">
              <Button variant="secondary" onClick={() => printNote(activeNote)}>
                🖨 Download / print note
              </Button>
              <div className="flex flex-wrap gap-2">
                {isAdmin && activeNote.status !== 'CANCELLED' && (
                  <Button variant="ghost" onClick={() => { const note = activeNote; setActiveNote(null); openEdit(note); }}>
                    Edit details
                  </Button>
                )}
                {isAdmin && (activeNote.status === 'IN_TRANSIT' || activeNote.status === 'ON_HOLD') && (
                  <Button variant="danger" onClick={() => void cancelNote(activeNote)} disabled={busy}>
                    Void note
                  </Button>
                )}
                {activeNote.status === 'IN_TRANSIT' && (
                  <>
                    <Button variant="secondary" onClick={() => { setActiveNote(null); void openConfirm(activeNote); }}>
                      Receive
                    </Button>
                  </>
                )}
                {activeNote.status === 'ON_HOLD' && (
                  <Button onClick={() => { setActiveNote(null); void openResolve(activeNote); }} disabled={busy}>
                    Settle difference
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!photoPreview} title={photoPreview?.filename ?? 'Signed transfer copy'} onClose={() => setPhotoPreview(null)} wide>
        {photoPreview && (
          <img src={photoPreview.url} alt={photoPreview.filename} className="mx-auto max-h-[72vh] w-full object-contain" />
        )}
      </Modal>

      {/* ---------- Receive modal ---------- */}
      <Modal open={!!confirmingNote} title={confirmingNote ? `Receive — ${confirmingNote.note_no}` : ''} onClose={() => setConfirmingNote(null)} wide>
        {confirmingNote && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600">
              Receiving at <b>{confirmingNote.to_branch_name} ({confirmingNote.to_storage_name})</b>.
              Tick <b>received correctly</b> if everything matches the transfer note, otherwise enter what actually arrived —
              the difference stays on hold until it is returned or written off.
            </p>

            <label className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800">
              <input
                type="checkbox"
                checked={allOk}
                onChange={(e) => setAllOk(e.target.checked)}
                className="size-4 accent-avocado-600"
              />
              Received correctly — every line exactly as per the transfer note
            </label>

            <Table headers={['Brand', 'Container', 'Count', 'Pack', 'Sent', 'Received']}>
              {confirmingNote.lines.map((l) => {
                const per = lotUnit(l).per
                const sentUnit = Math.round(l.sent_pcs / per)
                return (
                  <tr key={l.id}>
                    <td className="px-3 py-2">{l.brand_name}</td>
                    <td className="px-3 py-2 font-mono text-xs">{l.container_code}</td>
                    <td className="px-3 py-2">{l.count_code}</td>
                    <td className="px-3 py-2 text-xs">{lotUnit(l).label}</td>
                    <td className="px-3 py-2 font-semibold">{sentUnit} {lotUnit(l).label}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-2">
                        <Input
                          type="number"
                          min="0"
                          max={sentUnit}
                          placeholder={String(sentUnit)}
                          value={receivedQtys.get(l.inventory_id) ?? ''}
                          disabled={allOk}
                          onChange={(e) => setReceivedQtys((m) => new Map(m).set(l.inventory_id, e.target.value))}
                          className="w-24 disabled:bg-slate-100"
                        />
                        <span className="text-[11px] text-slate-500">{lotUnit(l).label}</span>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </Table>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <Field label="Received by (name)" required>
                <Input value={receivedBy} onChange={(e) => setReceivedBy(e.target.value)} placeholder="Person who received and signed" />
              </Field>
              <Field label="Date received" required>
                <Input type="date" value={receivedDate} onChange={(e) => setReceivedDate(e.target.value)} />
              </Field>
              <Field label="Attach the signed transfer copy" hint="Photo or scan of the signed note (required for a difference).">
                <Input type="file" accept="image/*" onChange={onPhotoChange} />
                {photoData && <p className="mt-1 text-xs text-emerald-600">✓ {photoData.name}</p>}
              </Field>
            </div>

            <Field label="Receiver remarks" hint="Short / damaged remarks written on the signed copy (optional).">
              <TextArea value={receivedNotes} onChange={(e) => setReceivedNotes(e.target.value)} placeholder="e.g. 2 crates crushed, driver informed" />
            </Field>

            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirmingNote(null)}>Cancel</Button>
              <Button onClick={confirmNote} disabled={busy}>
                {busy ? 'Saving…' : allOk ? 'Confirm received correctly ✓' : 'Save receipt'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* ---------- Settle the difference modal ---------- */}
      <Modal open={!!resolvingNote} title={resolvingNote ? `Settle difference — ${resolvingNote.note_no}` : ''} onClose={() => setResolvingNote(null)} wide>
        {resolvingNote && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600">
              For each short line, choose where the difference went: <b>returned to origin</b> (stock comes back to the
              lot it left from) or <b>damaged in transit</b> (written off). Anything you leave unentered stays on hold.
            </p>

            {resolvingNote.lines.some((l) => (l.hold_pcs ?? 0) > 0) ? (
              <Table headers={['Brand', 'Container', 'Count', 'On hold', 'Returned to origin', 'Damaged in transit', 'Remarks']}>
                {resolvingNote.lines.map((l) => {
                  const hold = l.hold_pcs ?? 0
                  if (hold <= 0) {
                    return (
                      <tr key={l.id} className="text-slate-400">
                        <td className="px-3 py-2">{l.brand_name}</td>
                        <td className="px-3 py-2 font-mono text-xs">{l.container_code}</td>
                        <td className="px-3 py-2">{l.count_code}</td>
                        <td className="px-3 py-2 text-xs">—</td>
                        <td className="px-3 py-2 text-xs">{(l.returned_pcs ?? 0) > 0 ? `${fmtPcs(l.returned_pcs)} pcs` : '—'}</td>
                        <td className="px-3 py-2 text-xs">{(l.damaged_pcs ?? 0) > 0 ? `${fmtPcs(l.damaged_pcs)} pcs` : '—'}</td>
                        <td className="px-3 py-2 text-xs">{l.settlement_notes ?? ''}</td>
                      </tr>
                    )
                  }
                  const entry = holdEntries.get(l.id) ?? { returned: '', damaged: '', notes: '' }
                  const per = lotUnit(l).per
                  const entered = Math.round((parseFloat(entry.returned) || 0) * per)
                    + Math.round((parseFloat(entry.damaged) || 0) * per)
                  return (
                    <tr key={l.id}>
                      <td className="px-3 py-2">{l.brand_name}</td>
                      <td className="px-3 py-2 font-mono text-xs">{l.container_code}</td>
                      <td className="px-3 py-2">{l.count_code}</td>
                      <td className="px-3 py-2 text-sm font-semibold text-amber-700">{inUnits(hold, l)}<div className="text-xs font-normal">{fmtPcs(hold)} pcs</div></td>
                      <td className="px-3 py-2">
                        <Input
                          type="number"
                          min="0"
                          max={Math.round((hold / per) * 100) / 100}
                          step="0.01"
                          value={entry.returned}
                          onChange={(e) => setHoldEntries((m) => new Map(m).set(l.id, { ...entry, returned: e.target.value }))}
                          className="w-24"
                        />
                        <span className="text-[11px] text-slate-500">{lotUnit(l).label}</span>
                      </td>
                      <td className="px-3 py-2">
                        <Input
                          type="number"
                          min="0"
                          max={Math.round((hold / per) * 100) / 100}
                          step="0.01"
                          value={entry.damaged}
                          onChange={(e) => setHoldEntries((m) => new Map(m).set(l.id, { ...entry, damaged: e.target.value }))}
                          className="w-24"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={entry.notes}
                            placeholder="optional"
                            onChange={(e) => setHoldEntries((m) => new Map(m).set(l.id, { ...entry, notes: e.target.value }))}
                            className="w-28"
                          />
                          {entered > hold && <span className="text-[10px] font-semibold text-red-600">over</span>}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </Table>
            ) : (
              <p className="text-sm text-slate-500">Nothing is on hold on this note.</p>
            )}

            <div>
              <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Transfer copy on file</h4>
              {resolvingNote.photos.length ? (
                <div className="grid grid-cols-2 gap-3">
                  {resolvingNote.photos.map((p) => (
                    <NotePhoto
                      key={p.id}
                      noteId={resolvingNote.id}
                      filename={p.filename}
                      onOpen={(url) => setPhotoPreview({ url, filename: p.filename })}
                    />
                  ))}
                </div>
              ) : (
                <p className="text-sm text-slate-500">No photo attached.</p>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setResolvingNote(null)}>Close</Button>
              <Button onClick={submitResolve} disabled={busy || settlementOverLimit}>
                {busy ? 'Saving…' : 'Save settlement'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* ---------- Edit note modal ---------- */}
      <Modal open={!!editingNote} title={editingNote ? `Edit transfer note ${editingNote.note_no}` : ''} onClose={() => setEditingNote(null)}>
        {editingNote && (
          <div className="space-y-4">
            {!isAdmin && (
              <p className="text-xs text-amber-700">
                Operators can edit their own transfer notes within 3 days. An admin can edit any note at any time.
              </p>
            )}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Field label="Transfer date">
                <Input type="date" value={editingNote.movement_date} onChange={(e) => setEditingNote({ ...editingNote, movement_date: e.target.value })} />
              </Field>
              <Field label="Vehicle No">
                <Input value={editingNote.vehicle_no ?? ''} onChange={(e) => setEditingNote({ ...editingNote, vehicle_no: e.target.value })} />
              </Field>
              <Field label="Driver Name">
                <Input value={editingNote.driver_name ?? ''} onChange={(e) => setEditingNote({ ...editingNote, driver_name: e.target.value })} />
              </Field>
            </div>
            <Field label="Dispatch notes">
              <TextArea value={editingNote.notes ?? ''} onChange={(e) => setEditingNote({ ...editingNote, notes: e.target.value })} />
            </Field>
            <div className="flex justify-between">
              {(editingNote.status === 'IN_TRANSIT' || editingNote.status === 'ON_HOLD') && (
                <Button variant="danger" onClick={() => { const n = editingNote; setEditingNote(null); void cancelNote(n); }} disabled={busy}>
                  Void this note
                </Button>
              )}
              <Button onClick={submitEdit} disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
