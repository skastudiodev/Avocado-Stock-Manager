// ============================================================================
// Sales entry (GT / TWO_NO parties only):
//   • Party → auto-detects branch (default or recent history), overridable
//   • Pick stock lots from every in-stock container in the selected branch/storage
//   • Multi-line: tick multiple lots, enter qty per line
//   • Invoice No field required
//   • GT: qty entered in 4kg boxes and/or 10kg crates (auto-converts to pcs)
//   • TWO_NO: qty entered in pcs (or boxes/crates if count known)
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
import {
  fmtDec, fmtPcs, parseCount, toPieces,
} from '../services/conversions'
import type { InventoryRow, SaleLineInput } from '../types/inventory'

type PackQtyInput = { boxes: string; crates: string; pcs: string }
type SaleEditDetail = {
  id: string
  party_id: number
  movement_date: string
  invoice_number: string | null
  notes: string | null
  status: string
  lines: Array<InventoryRow & { transaction_qty_pcs: number }>
}
type SaleEditLine = { row: InventoryRow; qty: string }

export default function SalesForm({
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

  // Recent sales for the list (with editability)
  const { data: salesData, refresh: refreshSales } = useReload<any[]>(
    () => httpClient.sales.list({ limit: 500 }).then(r => r.data),
  )

  // ---- shared picking state
  const [partyId, setPartyId] = useState<number | ''>('')
  const [branchId, setBranchId] = useState<number | ''>('')
  const [storageId, setStorageId] = useState<number | ''>('')
  const [lotQtys, setLotQtys] = useState<Map<number, PackQtyInput>>(new Map())
  const [date, setDate] = useState(() => {
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  })
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [notes, setNotes] = useState('')
  const [autoBranchNote, setAutoBranchNote] = useState('')
  const [expandedSaleId, setExpandedSaleId] = useState<string | null>(null)
  const [saleSearch, setSaleSearch] = useState('')
  const [lotSearch, setLotSearch] = useState('')
  const [saleDetails, setSaleDetails] = useState<Record<string, SaleEditDetail>>({})
  const [editingSale, setEditingSale] = useState<SaleEditDetail | null>(null)
  const [editDate, setEditDate] = useState('')
  const [editPartyId, setEditPartyId] = useState<number | ''>('')
  const [editInvoiceNumber, setEditInvoiceNumber] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [editLines, setEditLines] = useState<Map<number, SaleEditLine>>(new Map())
  const [editAddLotId, setEditAddLotId] = useState('')

  const storages = useMemo(() => storageForBranch(masters, branchId || null), [masters, branchId])

  // Party → branch auto-detection
  useEffect(() => {
    if (!partyId) {
      setAutoBranchNote('')
      return
    }
    httpClient.parties.branchHint(partyId as number).then((r) => {
      if (r.ok && r.data.branch_id) {
        setBranchId(r.data.branch_id)
        if (r.data.storage_location_id) setStorageId(r.data.storage_location_id)
        const hint = r.data.source === 'default' ? "party's default branch" : 'most recent sale history'
        setAutoBranchNote(`Branch auto-filled from ${hint} — override if needed.`)
      } else {
        setAutoBranchNote('No branch on record for this party — select one.')
      }
    })
  }, [partyId])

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
  const visibleSales = useMemo(() => {
    const q = saleSearch.trim().toLocaleLowerCase()
    return (salesData ?? []).filter((s: any) =>
      !q ||
      [s.invoice_number, s.party_name, s.movement_date, s.notes]
        .some((value: unknown) => String(value ?? '').toLocaleLowerCase().includes(q)),
    )
  }, [salesData, saleSearch])
  const salePager = usePager(visibleSales, 10)

  const editLots = useMemo(() => {
    const byId = new Map((recent ?? []).map((row) => [row.id, row]))
    editingSale?.lines.forEach((line) => byId.set(line.id, line))
    return [...byId.values()]
  }, [recent, editingSale])

  useEffect(() => {
    setLotQtys((selected) => {
      const visibleIds = new Set(lots.map((r) => r.id))
      const next = new Map([...selected].filter(([id]) => visibleIds.has(id)))
      return next.size === selected.size ? selected : next
    })
  }, [lots])

  // GT parties only
  const gtParties = masters.parties.filter((p) => p.channel === 'GT' || p.channel === 'TWO_NO')

  // Unit per lot: the imported pack type is the base unit.
  // Pcs is always the alternate unit; a box lot never exposes/crates.
  const lotUnit = (r: InventoryRow) => {
    const c = parseCount(r.count_code)
    const isMix = r.count_code === 'MIX'
    if (!c || isMix || r.pack_type === 'LOOSE_KG' || r.pack_type === 'REPACK_MIX') {
      return { boxes: false, crates: false, pcs: true, per: 1 }
    }
    return r.pack_type === 'CRATE_10KG'
      ? { boxes: false, crates: true, pcs: true, per: c * 2.5 }
      : r.pack_type === 'BOX_4KG'
        ? { boxes: true, crates: false, pcs: true, per: c }
        : { boxes: false, crates: false, pcs: true, per: 1 }
  }

  const lotMaxPcs = (r: InventoryRow) => r.qty_pcs

  const entries = useMemo(() => {
    const out: Array<{ row: InventoryRow; pcs: number; valid: boolean; inputs: PackQtyInput }> = []
    for (const [id, inputs] of lotQtys) {
      const row = lots.find((r) => r.id === id)
      if (!row) continue
      const unit = lotUnit(row)
      const boxes = parseInt(inputs.boxes, 10) || 0
      const crates = parseInt(inputs.crates, 10) || 0
      const pcs = parseInt(inputs.pcs, 10) || 0
      const totalPcs = unit.boxes
        ? toPieces('BOX_4KG', boxes, row.count_code) + pcs
        : unit.crates
          ? toPieces('CRATE_10KG', crates, row.count_code) + pcs
          : pcs
      out.push({
        row,
        pcs: Math.round(totalPcs),
        valid: totalPcs > 0 && totalPcs <= row.qty_pcs,
        inputs,
      })
    }
    return out
  }, [lotQtys, lots])

  const totalPcs = entries.reduce((s, e) => s + (e.pcs > 0 ? e.pcs : 0), 0)
  const anyInvalid = entries.some((e) => !e.valid)
  const canSubmit = partyId && branchId && entries.length > 0 && !anyInvalid && invoiceNumber.trim()

  async function toggleSaleDetails(id: string) {
    if (expandedSaleId === id) {
      setExpandedSaleId(null)
      return
    }
    setExpandedSaleId(id)
    if (saleDetails[id]) return
    try {
      const detail = (await httpClient.sales.detail(id)).data as SaleEditDetail
      setSaleDetails((current) => ({ ...current, [id]: detail }))
    } catch (error) {
      setExpandedSaleId(null)
      toast('error', error instanceof Error ? error.message : 'Could not load sale details.')
    }
  }

  async function submit() {
    if (!canSubmit) {
      toast('error', 'Complete party, branch, at least one lot, invoice number, and valid quantities.')
      return
    }
    const lines: SaleLineInput[] = entries.map((e) => ({ inventory_id: e.row.id, qty_pcs: e.pcs }))
    await run(async () => {
      await httpClient.sales.create({
        lines,
        party_id: partyId as number,
        movement_date: date,
        invoice_number: invoiceNumber.trim(),
        notes: notes.trim() || null,
      })
      resetPicking()
      refreshRecent()
      refreshSales()
      onSaved()
    }, `Sale booked — ${fmtPcs(totalPcs)} pcs to ${masters.parties.find((p) => p.id === partyId)?.name ?? 'party'}.`)
  }

  async function openSaleEdit(id: string) {
    try {
      const detail = (await httpClient.sales.detail(id)).data as SaleEditDetail
      setEditingSale(detail)
      setEditDate(detail.movement_date)
      setEditPartyId(detail.party_id)
      setEditInvoiceNumber(detail.invoice_number ?? '')
      setEditNotes(detail.notes ?? '')
      setEditLines(new Map(detail.lines.map((line) => [
        line.id,
        { row: line, qty: String(line.transaction_qty_pcs) },
      ])))
      setEditAddLotId('')
    } catch (error) {
      toast('error', error instanceof Error ? error.message : 'Could not load sale details.')
    }
  }

  function addSaleEditLot(id: number) {
    const row = editLots.find((candidate) => candidate.id === id)
    if (!row) return
    setEditLines((current) => new Map(current).set(id, { row, qty: '' }))
    setEditAddLotId('')
  }

  function changeSaleEditLine(id: number, field: 'qty' | 'remove', value?: string) {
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

  const editSaleEntries = [...editLines.entries()].map(([id, line]) => {
    const quantity = Math.round(Number(line.qty))
    const original = editingSale?.lines.find((item) => item.id === id)?.transaction_qty_pcs ?? 0
    return { id, ...line, quantity, max: line.row.qty_pcs + original }
  })
  const editSaleInvalid = editSaleEntries.length === 0 || editSaleEntries.some(
    (line) => !Number.isInteger(line.quantity) || line.quantity <= 0 || line.quantity > line.max,
  )

  async function saveSaleEdit() {
    if (!editingSale || !editPartyId || !editDate || !editInvoiceNumber.trim() || editSaleInvalid) {
      toast('error', 'Complete the party, date, invoice number, and valid lot quantities.')
      return
    }
    await run(async () => {
      await httpClient.sales.update(editingSale.id, {
        lines: editSaleEntries.map((line) => ({ inventory_id: line.id, qty_pcs: line.quantity })),
        party_id: editPartyId,
        movement_date: editDate,
        invoice_number: editInvoiceNumber.trim(),
        notes: editNotes.trim() || null,
      })
      setEditingSale(null)
      refreshRecent()
      refreshSales()
      onSaved()
    }, 'Sale updated.')
  }

  async function deleteSale(id: string) {
    if (!window.confirm('Delete this sale? The sale will be voided and its stock restored; the audit record is retained.')) return
    await run(async () => {
      await httpClient.sales.delete(id)
      refreshRecent()
      refreshSales()
      onSaved()
    }, 'Sale deleted and stock restored.')
  }

  function resetPicking() {
    setLotQtys(new Map())
    setInvoiceNumber('')
    setNotes('')
  }

  function toggleLot(id: number, on: boolean) {
    setLotQtys((prev) => {
      const next = new Map(prev)
      if (on) {
        if (!next.has(id)) next.set(id, { boxes: '', crates: '', pcs: '' })
      } else {
        next.delete(id)
      }
      return next
    })
  }

  function setLotInput(id: number, field: keyof PackQtyInput, value: string) {
    setLotQtys((prev) => {
      const next = new Map(prev)
      const current = next.get(id) ?? { boxes: '', crates: '', pcs: '' }
      next.set(id, { ...current, [field]: value })
      return next
    })
  }

  return (
    <div className="w-full space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Sales Entry (GT / 2 No. Market)</h2>

      <Card title="Sale">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="Party" required hint="GT and 2 No. Market parties only.">
            <Select value={partyId} onChange={(e) => setPartyId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">— select party —</option>
              {gtParties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.channel === 'GT' ? 'General Trade' : '2 No. Market'}
                </option>
              ))}
            </Select>
            {autoBranchNote && <p className="mt-1 text-xs text-avocado-700">↳ {autoBranchNote}</p>}
          </Field>
          <Field label="Invoice No." required hint="Required for sales records.">
            <Input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="e.g. INV-2026-001" />
          </Field>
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
          <div className="md:col-span-2">
            <Field label="Date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
          </div>
          <div className="md:col-span-2">
            <Field label="Notes">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Vehicle / reference…" />
            </Field>
          </div>
        </div>

        {lots.length > 0 && (
          <div className="mt-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">Pick lots to sell (enter qty per lot):</span>
                <Button variant="ghost" size="sm" onClick={() => {
                  const next = new Map<number, PackQtyInput>()
                  lots.forEach(r => next.set(r.id, { boxes: '', crates: '', pcs: '' }))
                  setLotQtys(next)
                }}>
                  Select all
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
            <Table headers={['', 'Brand', 'Container', 'Count', 'Storage', 'Available (base)', 'Available (pcs)', 'Qty to Sell']}>
              {lotPager.visible.map((r) => {
                const on = lotQtys.has(r.id)
                const inputs = lotQtys.get(r.id) ?? { boxes: '', crates: '', pcs: '' }
                const unit = lotUnit(r)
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
                      {!unit.boxes && !unit.crates
                        ? `${fmtPcs(r.qty_pcs)} pcs`
                        : `${fmtDec(r.qty_pcs / unit.per, 2)} ${unit.boxes ? '4kg boxes' : '10kg crates'}`}
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-600">{fmtPcs(r.qty_pcs)} pcs</td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1.5">
                        {unit.boxes && (
                          <div className="flex items-center gap-1">
                            <Input
                              type="number"
                              min="0"
                              placeholder="boxes"
                              value={inputs.boxes}
                              onChange={(e) => setLotInput(r.id, 'boxes', e.target.value)}
                              disabled={!on}
                              className="w-20"
                            />
                            <span className="text-[11px] text-slate-500">4kg boxes</span>
                          </div>
                        )}
                        {unit.crates && (
                          <div className="flex items-center gap-1">
                            <Input
                              type="number"
                              min="0"
                              placeholder="crates"
                              value={inputs.crates}
                              onChange={(e) => setLotInput(r.id, 'crates', e.target.value)}
                              disabled={!on}
                              className="w-20"
                            />
                            <span className="text-[11px] text-slate-500">10kg crates</span>
                          </div>
                        )}
                        {unit.pcs && (
                          <div className="flex items-center gap-1">
                            <Input
                              type="number"
                              min="0"
                              placeholder="pcs"
                              value={inputs.pcs}
                              onChange={(e) => setLotInput(r.id, 'pcs', e.target.value)}
                              disabled={!on}
                              className="w-20"
                            />
                            <span className="text-[11px] text-slate-500">pcs</span>
                          </div>
                        )}
                        {on && (
                          <div className="text-[11px] text-slate-500">
                            = {entries.find(e => e.row.id === r.id)?.pcs ?? 0} pcs
                          </div>
                        )}
                      </div>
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
          <Button onClick={submit} disabled={!canSubmit || busy} variant="primary">
            {busy ? 'Saving…' : 'Record Sale'}
          </Button>
        </div>
      </Card>

      {/* Recent Sales List with 3-day edit indicator */}
      <Card
        title={`Recent Sales (${visibleSales.length})`}
        collapsible
        actions={
          <SearchInput
            value={saleSearch}
            onChange={setSaleSearch}
            placeholder="Invoice number / party…"
            className="w-72"
          />
        }
      >
        {visibleSales.length ? (
          <>
          <Table headers={['Date', 'Invoice', 'Party', 'Channel', 'Total pcs', 'Lines', 'Status', '']}>
            {salePager.visible.map((s: any) => (
              <Fragment key={s.id}>
                <tr className="hover:bg-slate-50">
                  <td className="px-3 py-2 text-xs">{s.movement_date}</td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {s.invoice_number ? (
                      <button type="button" className="text-avocado-700 underline hover:text-avocado-900" onClick={() => void toggleSaleDetails(s.id)}>
                        {s.invoice_number}
                      </button>
                    ) : '—'}
                  </td>
                  <td className="px-3 py-2">{s.party_name ?? '—'}</td>
                  <td className="px-3 py-2"><Badge tone={s.party_channel === 'GT' ? 'blue' : 'amber'}>{s.party_channel}</Badge></td>
                  <td className="px-3 py-2 font-semibold">{fmtPcs(s.total_pcs)}</td>
                  <td className="px-3 py-2">{s.line_count}</td>
                  <td className="px-3 py-2">
                    {s.status === 'VOIDED' ? (
                      <Badge tone="slate">Voided</Badge>
                    ) : s.within_edit_window ? (
                      <Badge tone={s.editable ? 'green' : 'amber'}>
                        {s.editable ? 'Editable' : 'Owner only'}
                      </Badge>
                    ) : (
                      <Badge tone={s.editable ? 'blue' : 'slate'}>
                        {s.editable ? 'Admin only' : 'Locked'}
                      </Badge>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {s.editable && s.status !== 'VOIDED' && (
                      <div className="flex justify-end gap-2">
                        <Button variant="secondary" size="sm" onClick={() => void openSaleEdit(s.id)}>Edit</Button>
                        <Button variant="danger" size="sm" onClick={() => void deleteSale(s.id)}>Delete</Button>
                      </div>
                    )}
                  </td>
                </tr>
                {expandedSaleId === s.id && (
                  <tr>
                    <td colSpan={8} className="bg-slate-50 px-4 py-3">
                      {saleDetails[s.id] ? (
                        <Table headers={['Brand', 'Container', 'Count', 'Pack', 'Quantity (pcs)']}>
                          {saleDetails[s.id].lines.map((line) => (
                            <tr key={line.id}>
                              <td className="px-3 py-2">{line.brand_name}</td>
                              <td className="px-3 py-2 font-mono text-xs">{line.container_code}</td>
                              <td className="px-3 py-2">{line.count_code}</td>
                              <td className="px-3 py-2 text-xs">{line.pack_type}</td>
                              <td className="px-3 py-2 font-semibold">{fmtPcs(line.transaction_qty_pcs)}</td>
                            </tr>
                          ))}
                        </Table>
                      ) : <p className="text-sm text-slate-500">Loading invoice lines…</p>}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </Table>
          <PagerFooter
            total={salePager.total}
            shown={salePager.visible.length}
            expanded={salePager.expanded}
            onToggle={salePager.toggle}
          />
          </>
        ) : (
          <EmptyState
            message={saleSearch.trim() ? `No sales match “${saleSearch.trim()}”.` : 'No sales recorded yet.'}
          />
        )}
      </Card>

      <Modal open={!!editingSale} title="Edit sale" onClose={() => setEditingSale(null)} wide>
        {editingSale && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Party" required>
                <Select value={editPartyId} onChange={(e) => setEditPartyId(e.target.value ? Number(e.target.value) : '')}>
                  <option value="">— select party —</option>
                  {gtParties.map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                </Select>
              </Field>
              <Field label="Invoice No." required>
                <Input value={editInvoiceNumber} onChange={(e) => setEditInvoiceNumber(e.target.value)} />
              </Field>
              <Field label="Date" required>
                <Input type="date" value={editDate} onChange={(e) => setEditDate(e.target.value)} />
              </Field>
              <Field label="Add a stock lot">
                <Select value={editAddLotId} onChange={(e) => e.target.value && addSaleEditLot(Number(e.target.value))}>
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
              {editSaleEntries.map((line) => (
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
                      onChange={(e) => changeSaleEditLine(line.id, 'qty', e.target.value)}
                      className="w-24"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <Button variant="ghost" size="sm" onClick={() => changeSaleEditLine(line.id, 'remove')}>Remove</Button>
                  </td>
                </tr>
              ))}
            </Table>
            {editSaleInvalid && <p className="text-xs font-semibold text-red-600">Add at least one lot and keep each quantity within available stock.</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditingSale(null)}>Cancel</Button>
              <Button onClick={() => void saveSaleEdit()} disabled={busy || editSaleInvalid || !editPartyId || !editDate || !editInvoiceNumber.trim()}>
                {busy ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}