// ============================================================================
// Branch / storage transfers — transfer-note workflow.
//   • CREATE: pick lots, set qty in the lot's actual pack unit (Box/Crate/Loose),
//     choose destination → generates a Transfer Note (stock goes "in transit",
//     status PENDING).
//   • CONFIRM: the destination branch receives, verifies, enters received qty
//     per line (defaults to sent), uploads a photo, and confirms the note.
//   • COMPLETE: the source operator checks the photo + qty, completes the note
//     (posts TRANSFER_IN with the received qty). Mismatch → DISCREPANCY, gap
//     left for manual clearing.
//   • DETAILS: every note's lines and attached photos are viewable anytime.
// ============================================================================

import { useEffect, useMemo, useState } from 'react'
import { call, today } from '../lib/api'
import {
  Badge, Button, Card, EmptyState, Field, Input, Modal, Select, Table,
  useAsyncAction, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { storageForBranch } from '../services/ledgerService'
import { fmtPcs, parseCount, fmtDec } from '../services/conversions'
import { piecesTo4kgBoxes, piecesTo10kgCrates } from '../services/conversions'
import type {
  InventoryRow, TransferHistoryRow,
  TransferNote, TransferNoteLine, TransferNotePhoto,
} from '../types/api'

/** Loads and renders a stored transfer-note photo (async URL). */
function NotePhoto({ noteId, filename }: { noteId: number; filename: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void window.api.stock.getPhoto(noteId, filename).then((u) => alive && setUrl(u))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId, filename])
  if (!url) return <div className="h-32 w-full animate-pulse rounded-lg bg-slate-100" />
  return (
    <div className="overflow-hidden rounded-lg border border-slate-200">
      <img src={url} alt="transfer note" className="max-h-48 w-full object-contain bg-slate-100" />
    </div>
  )
}

export default function TransferForm({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const toast = useToast()
  const { busy, run } = useAsyncAction()
  const { data: inventory, refresh: refreshInv } = useReload<InventoryRow[]>(
    () => call(window.api.stock.inventory({ include_zero: false })),
  )
  const { data: transferNotes, refresh: refreshNotes } = useReload<TransferNote[]>(
    () => call(window.api.stock.listTransferNotes({})),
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

  // ---- multi-select lots: inventoryId -> qty string ('' = full balance)
  const [selected, setSelected] = useState<Map<number, string>>(new Map())

  // ---- active note detail modal
  const [activeNote, setActiveNote] = useState<TransferNote & { lines: TransferNoteLine[]; photos: TransferNotePhoto[] } | null>(null)
  const [confirmingNote, setConfirmingNote] = useState<TransferNote & { lines: TransferNoteLine[] } | null>(null)
  const [receivedBy, setReceivedBy] = useState('')
  const [receivedQtys, setReceivedQtys] = useState<Map<number, string>>(new Map())
  const [photoData, setPhotoData] = useState<{ base64: string; name: string; type: string } | null>(null)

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

  // ---- Unit per lot: derive from pack_type. Box/Crate/Loose.
  const PACK_UNIT: Record<string, { label: string; per: number }> = {
    BOX_4KG: { label: '4kg boxes', per: 1 },
    CRATE_10KG: { label: '10kg crates', per: 1 },
    LOOSE_KG: { label: 'pcs', per: 1 },
    REPACK_MIX: { label: 'pcs', per: 1 },
  }
  // For BOX_4KG/CRATE_10KG with numeric count, per = count (or count*2.5).
  const lotUnit = (r: InventoryRow): { label: string; per: number } => {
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
  const canCreate = entries.length > 0 && !anyInvalid && toBranch && toStorage && branchId

  async function createNote() {
    if (!canCreate) {
      toast('error', 'Select one or more lots, set quantities, and choose the destination.')
      return
    }
    await run(async () => {
      await call(
        window.api.stock.createTransferNote({
          lines: entries.map((e) => ({ inventory_id: e.row.id, qty_pcs: e.pcs })),
          from_branch_id: branchId as number,
          from_storage_location_id: (inventory ?? []).find((r) => r.id === entries[0].row.id)?.storage_location_id as number,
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
      refreshInv()
      refreshNotes()
      onSaved()
    }, `Transfer note created — stock is now in transit.`)
  }

  function openNote(note: TransferNote) {
    void call(window.api.stock.getTransferNote(note.id)).then((full) => setActiveNote(full as any))
  }

  function openConfirm(note: TransferNote) {
    void call(window.api.stock.getTransferNote(note.id)).then((full) => {
      setConfirmingNote(full as any)
      setReceivedBy('')
      setPhotoData(null)
      // Pre-fill received qty = sent qty
      const map = new Map<number, string>()
      ;(full as any).lines.forEach((l: TransferNoteLine) => map.set(l.inventory_id, String(l.sent_pcs)))
      setReceivedQtys(map)
    })
  }

  function onPhotoChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) { setPhotoData(null); return }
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
    // If a photo was selected but not required, still upload it after confirm.
    const lines = confirmingNote.lines.map((l) => {
      const unit = lotUnit({ pack_type: l.pack_type, count_code: l.count_code } as any)
      const qtyVal = receivedQtys.get(l.inventory_id) ?? ''
      // If user clears input, treat as 0 received.
      const receivedPcs = qtyVal === '' ? l.sent_pcs : Math.round((parseInt(qtyVal, 10) || 0) * unit.per)
      return { inventory_id: l.inventory_id, received_pcs: receivedPcs }
    })

    await run(async () => {
      await call(
        window.api.stock.confirmTransferNote({
          note_id: confirmingNote.id,
          received_by_name: receivedBy.trim(),
          movement_date: today(),
          lines,
        }),
      )
      // Upload photo if provided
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
      refreshNotes()
      refreshInv()
      onSaved()
    }, `Receipt confirmed for ${confirmingNote.note_no}.`)
  }

  async function completeNote(note_id: number) {
    await run(async () => {
      await call(window.api.stock.completeTransferNote(note_id))
      setActiveNote(null)
      refreshNotes()
      refreshInv()
      onSaved()
    }, `Transfer note completed — stock posted at destination.`)
  }

  // ---- Status badge helper
  const statusBadge = (s: string) =>
    s === 'COMPLETED' ? <Badge tone="green">Completed</Badge>
      : s === 'DISCREPANCY' ? <Badge tone="amber">Discrepancy</Badge>
      : <Badge tone="blue">In transit</Badge>

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Branch & Storage Transfers</h2>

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
            <Table headers={['', 'Brand', 'Container', 'Count', 'Branch / Storage', 'Available', 'Move qty']}>
              {rows.map((r) => {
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
                      {fmtPcs(r.qty_pcs)} pcs · {fmtDec(piecesTo4kgBoxes(r.qty_pcs, r.count_code))} bx · {fmtDec(piecesTo10kgCrates(r.qty_pcs, r.count_code))} cr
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
          ) : (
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
            <Field label="Vehicle No">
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
                  {lotUnit(e.row).label !== 'pcs' && (
                    <b>{fmtPcs(Math.round(e.pcs / lotUnit(e.row).per))} {lotUnit(e.row).label}</b>
                  )}{' '}
                  <b>{fmtPcs(e.pcs)} pcs</b>
                </div>
              ))}
            </div>
            <Button onClick={createNote} disabled={!canCreate || busy}>
              {busy ? 'Saving…' : `Create transfer note`}
            </Button>
          </div>
        </Card>
      )}

      <Card title="Transfer notes (send / receive / complete)">
        {transferNotes?.length ? (
          <Table
            headers={['Note', 'Date', 'From', 'To', 'Status', 'Received by', 'Actions']}
          >
            {transferNotes.map((n) => (
              <tr key={n.id} className="hover:bg-slate-50">
                <td className="px-3 py-2 font-mono text-xs font-semibold text-avocado-800">{n.note_no}</td>
                <td className="px-3 py-2 text-xs">{n.movement_date}</td>
                <td className="px-3 py-2 text-xs">{n.from_branch_name} ({n.from_storage_name})</td>
                <td className="px-3 py-2 text-xs">{n.to_branch_name} ({n.to_storage_name})</td>
                <td className="px-3 py-2">{statusBadge(n.status)}</td>
                <td className="px-3 py-2 text-xs text-slate-500">{n.received_by_name ?? '—'}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <Button variant="secondary" size="sm" onClick={() => openNote(n)}>Details</Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        void call(window.api.stock.getTransferNote(n.id)).then((full) => {
                          import('../services/pdfGenerator').then(m => m.downloadTransferNotePDF(full as any))
                        })
                      }}
                      title="Download Transfer Note PDF"
                    >
                      🖨 PDF
                    </Button>
                    {n.status === 'PENDING' && (
                      <Button variant="secondary" size="sm" onClick={() => openConfirm(n)}>Confirm receipt</Button>
                    )}
                    {(n.status === 'PENDING' || n.status === 'DISCREPANCY') && (
                      <Button variant="ghost" size="sm" onClick={() => completeNote(n.id)}>Complete</Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState message="No transfer notes yet — create one above to send stock to another branch." />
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
              {activeNote.received_by_name && (
                <span className="text-xs text-slate-500">Received by: <b>{activeNote.received_by_name}</b></span>
              )}
            </div>

            <div>
              <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Lines</h4>
              <Table headers={['Brand', 'Container', 'Count', 'Pack Type', 'Sent', 'Received', 'Diff']}>
                {activeNote.lines.map((l) => {
                  const received = l.received_pcs ?? 0
                  const diff = l.sent_pcs - received
                  const unit = lotUnit({ pack_type: l.pack_type, count_code: l.count_code } as any)
                  const sentUnit = Math.round(l.sent_pcs / unit.per)
                  const receivedUnit = Math.round(received / unit.per)
                  const diffUnit = sentUnit - receivedUnit
                  
                  return (
                    <tr key={l.id}>
                      <td className="px-3 py-2">{l.brand_name}</td>
                      <td className="px-3 py-2 font-mono text-xs">{l.container_code}</td>
                      <td className="px-3 py-2">{l.count_code}</td>
                      <td className="px-3 py-2 text-xs">{unit.label}</td>
                      <td className="px-3 py-2 font-semibold">{sentUnit} {unit.label} ({fmtPcs(l.sent_pcs)} pcs)</td>
                      <td className="px-3 py-2 font-semibold">{receivedUnit} {unit.label} ({fmtPcs(received)} pcs)</td>
                      <td className="px-3 py-2 text-xs">
                        {diff === 0 ? <span className="text-emerald-600">—</span> : <span className="text-amber-600">short {diffUnit} {unit.label}</span>}
                      </td>
                    </tr>
                  )
                })}
              </Table>
            </div>

            <div>
              <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Attached photos</h4>
              {activeNote.photos.length ? (
                <div className="grid grid-cols-2 gap-3">
                  {activeNote.photos.map((p) => (
                    <NotePhoto key={p.id} noteId={activeNote.id} filename={p.filename} />
                  ))}
                </div>
              ) : (
                <p className="text-sm text-slate-500">No photos attached.</p>
              )}
            </div>

            {activeNote.status !== 'COMPLETED' && (
             <div className="flex justify-between">
               <Button variant="secondary" onClick={() => {
                 import('../services/pdfGenerator').then(m => m.downloadTransferNotePDF(activeNote as any))
               }}>
                 🖨 Download PDF
               </Button>
               <Button onClick={() => completeNote(activeNote.id)} disabled={busy}>
                 {busy ? 'Completing…' : 'Complete transfer'}
               </Button>
             </div>
           )}
          </div>
        )}
      </Modal>

      {/* ---------- Confirm receipt modal ---------- */}
      <Modal open={!!confirmingNote} title={confirmingNote ? `Confirm receipt — ${confirmingNote.note_no}` : ''} onClose={() => setConfirmingNote(null)} wide>
        {confirmingNote && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600">
              Receiving at <b>{confirmingNote.to_branch_name} ({confirmingNote.to_storage_name})</b>. Check each line,
              set the actual quantity received (default = sent), and confirm.
            </p>

            <Table headers={['Brand', 'Container', 'Count', 'Pack Type', 'Sent', 'Received Qty']}>
              {confirmingNote.lines.map((l) => {
                const unit = lotUnit({ pack_type: l.pack_type, count_code: l.count_code } as any)
                const sentUnit = Math.round(l.sent_pcs / unit.per)
                return (
                  <tr key={l.id}>
                    <td className="px-3 py-2">{l.brand_name}</td>
                    <td className="px-3 py-2 font-mono text-xs">{l.container_code}</td>
                    <td className="px-3 py-2">{l.count_code}</td>
                    <td className="px-3 py-2 text-xs">{unit.label}</td>
                    <td className="px-3 py-2 font-semibold">{sentUnit} {unit.label}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-2">
                        <Input
                          type="number"
                          min="0"
                          max={sentUnit}
                          placeholder={String(sentUnit)}
                          value={receivedQtys.get(l.inventory_id) ?? ''}
                          onChange={(e) => setReceivedQtys((m) => new Map(m).set(l.inventory_id, e.target.value))}
                          className="w-24"
                        />
                        <span className="text-[11px] text-slate-500">{unit.label}</span>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </Table>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Field label="Received by (name)" required>
                <Input value={receivedBy} onChange={(e) => setReceivedBy(e.target.value)} placeholder="Person who received the goods" />
              </Field>
              <Field label="Attach received-note photo" hint="Photo of the signed note / goods (optional but recommended).">
                <Input type="file" accept="image/*" onChange={onPhotoChange} />
                {photoData && <p className="mt-1 text-xs text-emerald-600">✓ {photoData.name}</p>}
              </Field>
            </div>

            <div className="flex justify-end">
              <Button onClick={confirmNote} disabled={busy}>
                {busy ? 'Confirming…' : 'Confirm receipt'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
