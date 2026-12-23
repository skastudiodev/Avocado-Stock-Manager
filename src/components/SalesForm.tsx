// ============================================================================
// Sales entry (GT / TWO_NO parties only):
//   • Party → auto-detects branch (default or recent history), overridable
//   • Container dropdown lists ONLY containers with stock in that branch
//   • Multi-line: tick multiple lots, enter qty per line
//   • Invoice No field required
//   • GT: qty entered in 4kg boxes and/or 10kg crates (auto-converts to pcs)
//   • TWO_NO: qty entered in pcs (or boxes/crates if count known)
//   • 3-day edit window indicator
// ============================================================================

import { useEffect, useMemo, useState } from 'react'
import { httpClient } from '../services/httpClient'
import { useAuth } from '../services/authStore'
import {
  Badge, Button, Card, EmptyState, Field, Input, Select, Table,
  useAsyncAction, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { storageForBranch } from '../services/ledgerService'
import { fmtPcs, parseCount, toPieces, piecesTo4kgBoxes } from '../services/conversions'
import type { InventoryRow, SaleLineInput, StockFilters, Channel } from '../types/inventory'

type PackQtyInput = { boxes: string; crates: string; pcs: string }

export default function SalesForm({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const toast = useToast()
  const { busy, run } = useAsyncAction()
  const { user } = useAuth()

  const { data: recent, refresh: refreshRecent } = useReload<InventoryRow[]>(
    () => httpClient.stock.inventory({ include_zero: false }).then(r => r.data),
  )

  // Recent sales for the list (with editability)
  const { data: salesData, refresh: refreshSales } = useReload<any[]>(
    () => httpClient.sales.list({ limit: 50 }).then(r => r.data),
  )

  // ---- shared picking state
  const [partyId, setPartyId] = useState<number | ''>('')
  const [branchId, setBranchId] = useState<number | ''>('')
  const [storageId, setStorageId] = useState<number | ''>('')
  const [containerId, setContainerId] = useState<number | ''>('')
  const [lotQtys, setLotQtys] = useState<Map<number, PackQtyInput>>(new Map())
  const [date, setDate] = useState(() => {
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  })
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [notes, setNotes] = useState('')
  const [autoBranchNote, setAutoBranchNote] = useState('')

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

  // Container dropdown: ONLY containers with available stock in this branch
  const { data: containers, refresh: refreshContainers } = useReload<any[]>(
    async () => {
      if (!branchId) return []
      return httpClient.stock.availableContainers(branchId as number, storageId as number | null).then(r => r.data)
    },
    [branchId, storageId],
  )

  useEffect(() => {
    if (containerId && !(containers ?? []).some((c) => c.container_id === containerId)) {
      setContainerId('')
      setLotQtys(new Map())
    }
  }, [containers?.length, branchId])

  // Lots for selected container
  const { data: lots } = useReload<InventoryRow[]>(
    async () => {
      if (!containerId || !branchId) return []
      return httpClient.stock.containerLines(containerId as number, branchId as number, storageId as number | null).then(r => r.data)
    },
    [containerId, branchId, storageId],
  )

  // GT parties only
  const gtParties = masters.parties.filter((p) => p.channel === 'GT' || p.channel === 'TWO_NO')

  // Current party channel
  const partyChannel = gtParties.find((p) => p.id === partyId)?.channel as Channel | undefined

  // Unit per lot: for numeric counts, GT enters boxes/crates; MIX or TWO_NO enters pcs
  const lotUnit = (r: InventoryRow) => {
    const c = parseCount(r.count_code)
    const isGT = partyChannel === 'GT'
    const isMix = r.count_code === 'MIX'
    if (!c || isMix) return { boxes: false, crates: false, pcs: true, per: 1 }
    return { boxes: isGT, crates: isGT, pcs: !isGT, per: c }
  }

  const lotMaxPcs = (r: InventoryRow) => r.qty_pcs

  const entries = useMemo(() => {
    const out: Array<{ row: InventoryRow; pcs: number; valid: boolean; inputs: PackQtyInput }> = []
    for (const [id, inputs] of lotQtys) {
      const row = lots?.find((r) => r.id === id)
      if (!row) continue
      const unit = lotUnit(row)
      const boxes = parseInt(inputs.boxes, 10) || 0
      const crates = parseInt(inputs.crates, 10) || 0
      const pcs = parseInt(inputs.pcs, 10) || 0
      const totalPcs = unit.boxes || unit.crates
        ? toPieces('BOX_4KG', boxes, row.count_code) + toPieces('CRATE_10KG', crates, row.count_code) + pcs
        : pcs
      out.push({
        row,
        pcs: Math.round(totalPcs),
        valid: totalPcs > 0 && totalPcs <= row.qty_pcs,
        inputs,
      })
    }
    return out
  }, [lotQtys, lots, partyChannel])

  const totalPcs = entries.reduce((s, e) => s + (e.pcs > 0 ? e.pcs : 0), 0)
  const anyInvalid = entries.some((e) => !e.valid)
  const canSubmit = partyId && branchId && containerId && entries.length > 0 && !anyInvalid && invoiceNumber.trim()

  async function submit() {
    if (!canSubmit) {
      toast('error', 'Complete party, branch, container, at least one lot, invoice number, and valid quantities.')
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
      refreshContainers()
      refreshSales()
      onSaved()
    }, `Sale booked — ${fmtPcs(totalPcs)} pcs to ${masters.parties.find((p) => p.id === partyId)?.name ?? 'party'}.`)
  }

  function resetPicking() {
    setLotQtys(new Map())
    setContainerId('')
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
    <div className="mx-auto max-w-5xl space-y-4">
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
          <Field label="Branch" required>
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
          <Field label="Container (only in-stock)" required hint={containers?.length ? undefined : 'Pick a branch first — containers show live availability.'}>
            <Select value={containerId} onChange={(e) => setContainerId(e.target.value ? Number(e.target.value) : '')} disabled={!branchId}>
              <option value="">— select container —</option>
              {(containers ?? []).map((c) => (
                <option key={c.container_id} value={c.container_id}>
                  {c.container_code} ({c.brand_name}) — {fmtPcs(c.available_pcs)} pcs · {c.counts}
                </option>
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

        {lots?.length && containerId && (
          <div className="mt-4">
            <div className="mb-2 flex items-center gap-2">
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
            <Table headers={['', 'Brand', 'Container', 'Count', 'Storage', 'Available', 'Qty to Sell']}>
              {lots.map((r) => {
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
      <Card title="Recent Sales">
        {salesData?.length ? (
          <Table headers={['Date', 'Invoice', 'Party', 'Channel', 'Total pcs', 'Lines', 'Status', '']}>
            {salesData.map((s: any) => (
              <tr key={s.id} className="hover:bg-slate-50">
                <td className="px-3 py-2 text-xs">{s.movement_date}</td>
                <td className="px-3 py-2 font-mono text-xs">{s.invoice_number ?? '—'}</td>
                <td className="px-3 py-2">{s.party_name ?? '—'}</td>
                <td className="px-3 py-2"><Badge tone={s.party_channel === 'GT' ? 'blue' : 'amber'}>{s.party_channel}</Badge></td>
                <td className="px-3 py-2 font-semibold">{fmtPcs(s.total_pcs)}</td>
                <td className="px-3 py-2">{s.line_count}</td>
                <td className="px-3 py-2">
                  {s.within_edit_window ? (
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
                  {s.editable && (
                    <Button variant="secondary" size="sm" onClick={() => {
                      // TODO: Open edit modal
                      toast('info', 'Edit not yet implemented')
                    }}>
                      Edit
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState message="No sales recorded yet." />
        )}
      </Card>
    </div>
  )
}