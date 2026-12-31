// ============================================================================
// Wastage write-off entry:
//   • No party (wastage is internal)
//   • Multi-line: tick multiple lots, enter qty per line
//   • Invoice No field optional (for credit notes, vendor claims)
//   • Reason required: RIPENING, DAMAGED, TRANSIT, QC, OTHER
//   • Qty always in pcs
//   • 3-day edit window indicator
// ============================================================================

import { Fragment, useEffect, useMemo, useState } from 'react'
import { httpClient } from '../services/httpClient'
import {
  Badge, Button, Card, EmptyState, Field, Input, Modal, PagerFooter, SearchInput, Select, Table, TextArea,
  useAsyncAction, usePager, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { storageForBranch } from '../services/ledgerService'
import { baseUnitLabel, fmtDec, fmtPcs, parseCount, piecesToBaseUnit } from '../services/conversions'
import type { InventoryRow, WastageLineInput, WastageReason } from '../types/inventory'

const REASON_LABELS: Record<WastageReason, string> = {
  RIPENING: 'Over-ripening',
  DAMAGED: 'Damaged / spoiled',
  TRANSIT: 'Transit loss',
  QC: 'QC rejection',
  OTHER: 'Other',
}
type WastageEditDetail = {
  id: string
  movement_date: string
  reason: WastageReason
  invoice_number: string | null
  notes: string | null
  status: string
  lines: Array<InventoryRow & { transaction_qty_pcs: number }>
}
type WastageEditLine = { row: InventoryRow; qty: string }

export default function WastageForm({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const toast = useToast()
  const { busy, run } = useAsyncAction()

  const { data: recent, refresh: refreshRecent } = useReload<InventoryRow[]>(
    () => httpClient.stock.inventory({ include_zero: false }).then(r => r.data),
  )

  // Recent wastage for the list (with editability)
  const { data: wastageData, refresh: refreshWastage } = useReload<any[]>(
    () => httpClient.wastage.list({ limit: 500 }).then(r => r.data),
  )

  // ---- picking state
  const [branchId, setBranchId] = useState<number | ''>('')
  const [storageId, setStorageId] = useState<number | ''>('')
  const [lotQtys, setLotQtys] = useState<Map<number, string>>(new Map())
  const [date, setDate] = useState(() => {
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  })
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [notes, setNotes] = useState('')
  const [reason, setReason] = useState<WastageReason>('RIPENING')
  const [expandedWastageId, setExpandedWastageId] = useState<string | null>(null)
  const [wastageSearch, setWastageSearch] = useState('')
  const [lotSearch, setLotSearch] = useState('')
  const [wastageDetails, setWastageDetails] = useState<Record<string, WastageEditDetail>>({})
  const [editingWastage, setEditingWastage] = useState<WastageEditDetail | null>(null)
  const [editDate, setEditDate] = useState('')
  const [editInvoiceNumber, setEditInvoiceNumber] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [editReason, setEditReason] = useState<WastageReason>('RIPENING')
  const [editLines, setEditLines] = useState<Map<number, WastageEditLine>>(new Map())
  const [editAddLotId, setEditAddLotId] = useState('')

  const storages = useMemo(() => storageForBranch(masters, branchId || null), [masters, branchId])

  useEffect(() => {
    if (!storages.some((s) => s.id === storageId)) setStorageId('')
  }, [branchId])

  // Show every in-stock lot in the selected branch/storage, regardless of container.
  const lots = useMemo(() => {
    if (!branchId) return []
    return (recent ?? []).filter((r) =>
      r.branch_id === branchId && (!storageId || r.storage_location_id === storageId),
    )
  }, [recent, branchId, storageId])

  const editLots = useMemo(() => {
    const byId = new Map((recent ?? []).map((row) => [row.id, row]))
    editingWastage?.lines.forEach((line) => byId.set(line.id, line))
    return [...byId.values()]
  }, [recent, editingWastage])

  useEffect(() => {
    setLotQtys((selected) => {
      const visibleIds = new Set(lots.map((r) => r.id))
      const next = new Map([...selected].filter(([id]) => visibleIds.has(id)))
      return next.size === selected.size ? selected : next
    })
  }, [lots])

  // Lots the table actually renders: search matches first, then any lot the
  // operator already ticked, so a search never hides a selected line.
  const visibleLots = useMemo(() => {
    const q = lotSearch.trim().toLocaleLowerCase()
    const matched = !q
      ? lots
      : lots.filter((r) =>
          [r.brand_name, r.container_code, r.count_code, r.storage_name, r.pack_type]
            .some((value) => String(value ?? '').toLocaleLowerCase().includes(q)),
        )
    const picked = lots.filter((r) => lotQtys.has(r.id) && !matched.some((m) => m.id === r.id))
    return [...picked, ...matched]
  }, [lots, lotSearch, lotQtys])
  const lotPager = usePager(visibleLots, 12)
  const visibleWastage = useMemo(() => {
    const q = wastageSearch.trim().toLocaleLowerCase()
    return (wastageData ?? []).filter((w: any) =>
      !q ||
      [w.invoice_number, w.reason, w.movement_date, w.notes]
        .some((value: unknown) => String(value ?? '').toLocaleLowerCase().includes(q)),
    )
  }, [wastageData, wastageSearch])
  const wastagePager = usePager(visibleWastage, 10)

  const entries = useMemo(() => {
    const out: Array<{ row: InventoryRow; pcs: number; valid: boolean }> = []
    for (const [id, qtyStr] of lotQtys) {
      const row = lots.find((r) => r.id === id)
      if (!row) continue
      const pcs = Math.round(parseInt(qtyStr, 10) || 0)
      out.push({ row, pcs, valid: pcs > 0 && pcs <= row.qty_pcs })
    }
    return out
  }, [lotQtys, lots])

  const totalPcs = entries.reduce((s, e) => s + (e.pcs > 0 ? e.pcs : 0), 0)
  const anyInvalid = entries.some((e) => !e.valid)
  const canSubmit = branchId && entries.length > 0 && !anyInvalid

  async function toggleWastageDetails(id: string) {
    if (expandedWastageId === id) {
      setExpandedWastageId(null)
      return
    }
    setExpandedWastageId(id)
    if (wastageDetails[id]) return
    try {
      const detail = (await httpClient.wastage.detail(id)).data as WastageEditDetail
      setWastageDetails((current) => ({ ...current, [id]: detail }))
    } catch (error) {
      setExpandedWastageId(null)
      toast('error', error instanceof Error ? error.message : 'Could not load wastage details.')
    }
  }

  async function submit() {
    if (!canSubmit) {
      toast('error', 'Complete branch, at least one lot, and valid quantities.')
      return
    }
    const lines: WastageLineInput[] = entries.map((e) => ({ inventory_id: e.row.id, qty_pcs: e.pcs }))
    await run(async () => {
      await httpClient.wastage.create({
        lines,
        reason,
        movement_date: date,
        invoice_number: invoiceNumber.trim() || null,
        notes: notes.trim() || null,
      })
      resetPicking()
      refreshRecent()
      refreshWastage()
      onSaved()
    }, `Wastage written off — ${fmtPcs(totalPcs)} pcs (${REASON_LABELS[reason]}).`)
  }

  async function openWastageEdit(id: string) {
    try {
      const detail = (await httpClient.wastage.detail(id)).data as WastageEditDetail
      setEditingWastage(detail)
      setEditDate(detail.movement_date)
      setEditInvoiceNumber(detail.invoice_number ?? '')
      setEditNotes(detail.notes ?? '')
      setEditReason(detail.reason)
      setEditLines(new Map(detail.lines.map((line) => [
        line.id,
        { row: line, qty: String(line.transaction_qty_pcs) },
      ])))
      setEditAddLotId('')
    } catch (error) {
      toast('error', error instanceof Error ? error.message : 'Could not load wastage details.')
    }
  }

  function addWastageEditLot(id: number) {
    const row = editLots.find((candidate) => candidate.id === id)
    if (!row) return
    setEditLines((current) => new Map(current).set(id, { row, qty: '' }))
    setEditAddLotId('')
  }

  function changeWastageEditLine(id: number, field: 'qty' | 'remove', value?: string) {
    setEditLines((current) => {
      const next = new Map(current)
      if (field === 'remove') next.delete(id)
      else {
        const line = next.get(id)
        if (line) next.set(id, { ...line, qty: value ?? '' })
      }
      return next
    })
  }

  const editWastageEntries = [...editLines.entries()].map(([id, line]) => {
    const quantity = Math.round(Number(line.qty))
    const original = editingWastage?.lines.find((item) => item.id === id)?.transaction_qty_pcs ?? 0
    return { id, ...line, quantity, max: line.row.qty_pcs + original }
  })
  const editWastageInvalid = editWastageEntries.length === 0 || editWastageEntries.some(
    (line) => !Number.isInteger(line.quantity) || line.quantity <= 0 || line.quantity > line.max,
  )

  async function saveWastageEdit() {
    if (!editingWastage || !editDate || editWastageInvalid) {
      toast('error', 'Complete the date and valid lot quantities.')
      return
    }
    await run(async () => {
      await httpClient.wastage.update(editingWastage.id, {
        lines: editWastageEntries.map((line) => ({ inventory_id: line.id, qty_pcs: line.quantity })),
        movement_date: editDate,
        reason: editReason,
        invoice_number: editInvoiceNumber.trim() || null,
        notes: editNotes.trim() || null,
      })
      setEditingWastage(null)
      refreshRecent()
      refreshWastage()
      onSaved()
    }, 'Wastage updated.')
  }

  async function deleteWastage(id: string) {
    if (!window.confirm('Delete this wastage record? It will be voided and its stock restored; the audit record is retained.')) return
    await run(async () => {
      await httpClient.wastage.delete(id)
      refreshRecent()
      refreshWastage()
      onSaved()
    }, 'Wastage deleted and stock restored.')
  }

  function resetPicking() {
    setLotQtys(new Map())
    setInvoiceNumber('')
    setNotes('')
    setReason('RIPENING')
  }

  function toggleLot(id: number, on: boolean) {
    setLotQtys((prev) => {
      const next = new Map(prev)
      if (on) {
        if (!next.has(id)) next.set(id, '')
      } else {
        next.delete(id)
      }
      return next
    })
  }

  function setLotQty(id: number, qty: string) {
    setLotQtys((prev) => {
      const next = new Map(prev)
      next.set(id, qty)
      return next
    })
  }

  return (
    <div className="w-full space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Wastage Write-off</h2>

      <Card title="Wastage">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="Branch" required hint="Choose stock from any in-stock container at this branch.">
            <Select value={branchId} onChange={(e) => setBranchId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">— select branch —</option>
              {masters.branches.map((b) => (
                <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
              ))}
            </Select>
          </Field>
          <Field label="Storage location">
            <Select value={storageId} onChange={(e) => setStorageId(e.target.value ? Number(e.target.value) : '')} disabled={!branchId}>
              <option value="">All storage</option>
              {storages.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </Select>
          </Field>
          <Field label="Wastage reason" required>
            <Select value={reason} onChange={(e) => setReason(e.target.value as WastageReason)}>
              {(Object.keys(REASON_LABELS) as WastageReason[]).map((r) => (
                <option key={r} value={r}>{REASON_LABELS[r]}</option>
              ))}
            </Select>
          </Field>
          <Field label="Invoice No." hint="Optional — for credit notes or vendor claims.">
            <Input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="e.g. CN-2026-001" />
          </Field>
          <div className="md:col-span-2">
            <Field label="Date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
          </div>
          <div className="md:col-span-2">
            <Field label="Notes">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Details…" />
            </Field>
          </div>
        </div>

        {lots.length > 0 && (
          <div className="mt-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">Pick lots to write off (enter qty in pcs per lot):</span>
                <Button variant="ghost" size="sm" onClick={() => {
                  const next = new Map<number, string>()
                  lots.forEach(r => next.set(r.id, String(r.qty_pcs)))
                  setLotQtys(next)
                }}>
                  Select all (full qty)
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setLotQtys(new Map())} disabled={lotQtys.size === 0}>
                  Clear
                </Button>
              </div>
              <SearchInput
                value={lotSearch}
                onChange={setLotSearch}
                placeholder="Container / brand / count…"
                className="w-72"
              />
            </div>
            <Table headers={['', 'Brand', 'Container', 'Count', 'Storage', 'Available (base)', 'Available (pcs)', 'Qty (pcs)']}>
              {lotPager.visible.map((r) => {
                const on = lotQtys.has(r.id)
                const qtyVal = lotQtys.get(r.id) ?? ''
                const hasNumericCount = parseCount(r.count_code) !== null
                return (
                  <tr key={r.id} className={on ? 'bg-avocado-50' : 'hover:bg-slate-50'}>
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={(e) => toggleLot(r.id, e.target.checked)}
                        className="size-4 accent-avocado-600"
                      />
                    </td>
                    <td className="px-3 py-2">{r.brand_name}</td>
                    <td className="px-3 py-2 font-mono text-xs">{r.container_code}</td>
                    <td className="px-3 py-2">{r.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : r.count_code}</td>
                    <td className="px-3 py-2 text-xs">{r.storage_name}</td>
                    <td className="px-3 py-2 text-xs text-slate-600">
                      {hasNumericCount
                        ? `${fmtDec(piecesToBaseUnit(r.qty_pcs, r.count_code, r.pack_type), 2)} ${baseUnitLabel(r.pack_type)}`
                        : `${fmtPcs(r.qty_pcs)} pcs`}
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-600">{fmtPcs(r.qty_pcs)} pcs</td>
                    <td className="px-3 py-2">
                      <Input
                        type="number"
                        min="1"
                        max={r.qty_pcs}
                        placeholder={String(r.qty_pcs)}
                        value={on ? qtyVal : ''}
                        disabled={!on}
                        onChange={(e) => setLotQty(r.id, e.target.value)}
                        className="w-24"
                      />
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
          </div>
        )}

        {entries.length > 0 && (
          <div className="mt-3 rounded-lg bg-avocado-50 px-4 py-3 text-xs text-avocado-900">
            <div className="mb-1 font-bold">
              {entries.length} lot(s) → {fmtPcs(totalPcs)} pcs total
            </div>
            {entries.map((e) => (
              <div key={e.row.id}>
                • {e.row.brand_name} · {e.row.container_code} · count {e.row.count_code} · <b>{fmtPcs(e.pcs)} pcs</b>
              </div>
            ))}
            {anyInvalid && (
              <p className="mt-1 font-semibold text-red-600">
                One or more quantities exceed available stock.
              </p>
            )}
          </div>
        )}

        <div className="mt-4 flex justify-end">
          <Button onClick={submit} disabled={!canSubmit || busy} variant="danger">
            {busy ? 'Saving…' : 'Write Off Wastage'}
          </Button>
        </div>
      </Card>

      {/* Recent Wastage List with 3-day edit indicator */}
      <Card
        title={`Recent Wastage (${visibleWastage.length})`}
        collapsible
        actions={
          <SearchInput
            value={wastageSearch}
            onChange={setWastageSearch}
            placeholder="Invoice number / reason…"
            className="w-72"
          />
        }
      >
        {visibleWastage.length ? (
          <>
          <Table headers={['Date', 'Reason', 'Invoice', 'Total pcs', 'Lines', 'Status', '']}>
            {wastagePager.visible.map((w: any) => (
              <Fragment key={w.id}>
                <tr className="hover:bg-slate-50">
                  <td className="px-3 py-2 text-xs">{w.movement_date}</td>
                  <td className="px-3 py-2">{REASON_LABELS[w.reason as WastageReason] ?? w.reason}</td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {w.invoice_number ? (
                      <button type="button" className="text-avocado-700 underline hover:text-avocado-900" onClick={() => void toggleWastageDetails(w.id)}>
                        {w.invoice_number}
                      </button>
                    ) : '—'}
                  </td>
                  <td className="px-3 py-2 font-semibold">{fmtPcs(w.total_pcs)}</td>
                  <td className="px-3 py-2">{w.line_count}</td>
                  <td className="px-3 py-2">
                    {w.status === 'VOIDED' ? (
                      <Badge tone="slate">Voided</Badge>
                    ) : w.within_edit_window ? (
                      <Badge tone={w.editable ? 'green' : 'amber'}>
                        {w.editable ? 'Editable' : 'Owner only'}
                      </Badge>
                    ) : (
                      <Badge tone={w.editable ? 'blue' : 'slate'}>
                        {w.editable ? 'Admin only' : 'Locked'}
                      </Badge>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {w.editable && w.status !== 'VOIDED' && (
                      <div className="flex justify-end gap-2">
                        <Button variant="secondary" size="sm" onClick={() => void openWastageEdit(w.id)}>Edit</Button>
                        <Button variant="danger" size="sm" onClick={() => void deleteWastage(w.id)}>Delete</Button>
                      </div>
                    )}
                  </td>
                </tr>
                {expandedWastageId === w.id && (
                  <tr>
                    <td colSpan={7} className="bg-slate-50 px-4 py-3">
                      {wastageDetails[w.id] ? (
                        <Table headers={['Brand', 'Container', 'Count', 'Pack', 'Quantity (pcs)']}>
                          {wastageDetails[w.id].lines.map((line) => (
                            <tr key={line.id}>
                              <td className="px-3 py-2">{line.brand_name}</td>
                              <td className="px-3 py-2 font-mono text-xs">{line.container_code}</td>
                              <td className="px-3 py-2">{line.count_code}</td>
                              <td className="px-3 py-2 text-xs">{line.pack_type}</td>
                              <td className="px-3 py-2 font-semibold">{fmtPcs(line.transaction_qty_pcs)}</td>
                            </tr>
                          ))}
                        </Table>
                      ) : <p className="text-sm text-slate-500">Loading wastage lines…</p>}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </Table>
          <PagerFooter
            total={wastagePager.total}
            shown={wastagePager.visible.length}
            expanded={wastagePager.expanded}
            onToggle={wastagePager.toggle}
          />
          </>
        ) : (
          <EmptyState
            message={wastageSearch.trim() ? `No wastage matches “${wastageSearch.trim()}”.` : 'No wastage recorded yet.'}
          />
        )}
      </Card>

      <Modal open={!!editingWastage} title="Edit wastage" onClose={() => setEditingWastage(null)} wide>
        {editingWastage && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Wastage reason" required>
                <Select value={editReason} onChange={(e) => setEditReason(e.target.value as WastageReason)}>
                  {(Object.keys(REASON_LABELS) as WastageReason[]).map((item) => (
                    <option key={item} value={item}>{REASON_LABELS[item]}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Invoice No.">
                <Input value={editInvoiceNumber} onChange={(e) => setEditInvoiceNumber(e.target.value)} />
              </Field>
              <Field label="Date" required>
                <Input type="date" value={editDate} onChange={(e) => setEditDate(e.target.value)} />
              </Field>
              <Field label="Add a stock lot">
                <Select value={editAddLotId} onChange={(e) => e.target.value && addWastageEditLot(Number(e.target.value))}>
                  <option value="">— select lot —</option>
                  {editLots.filter((row) => !editLines.has(row.id)).map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.brand_name} · {row.container_code} · {row.count_code} · {row.branch_name} · {row.storage_name} ({fmtPcs(row.qty_pcs)} pcs)
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Notes" className="md:col-span-2">
                <TextArea value={editNotes} onChange={(e) => setEditNotes(e.target.value)} />
              </Field>
            </div>
            <Table headers={['Brand', 'Container', 'Count', 'Branch / storage', 'Available after restore', 'Qty (pcs)', '']}>
              {editWastageEntries.map((line) => (
                <tr key={line.id}>
                  <td className="px-3 py-2">{line.row.brand_name}</td>
                  <td className="px-3 py-2 font-mono text-xs">{line.row.container_code}</td>
                  <td className="px-3 py-2">{line.row.count_code}</td>
                  <td className="px-3 py-2 text-xs">{line.row.branch_name} / {line.row.storage_name}</td>
                  <td className="px-3 py-2 text-xs">{fmtPcs(line.max)} pcs</td>
                  <td className="px-3 py-2">
                    <Input
                      type="number"
                      min="1"
                      max={line.max}
                      step="1"
                      value={line.qty}
                      onChange={(e) => changeWastageEditLine(line.id, 'qty', e.target.value)}
                      className="w-24"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <Button variant="ghost" size="sm" onClick={() => changeWastageEditLine(line.id, 'remove')}>Remove</Button>
                  </td>
                </tr>
              ))}
            </Table>
            {editWastageInvalid && <p className="text-xs font-semibold text-red-600">Add at least one lot and keep each quantity within available stock.</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditingWastage(null)}>Cancel</Button>
              <Button variant="danger" onClick={() => void saveWastageEdit()} disabled={busy || editWastageInvalid || !editDate}>
                {busy ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}