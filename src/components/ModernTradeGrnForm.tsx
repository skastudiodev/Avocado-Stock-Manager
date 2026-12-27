// ============================================================================
// Modern Trade PO & GRN loop:
//   1. DISPATCH pcs of a count from a specific lot against a new PO number
//   2. RECONCILE the GRN: received + QC loss + returned = dispatched,
//      returns land back on the SAME container/branch/storage under MIX.
// ============================================================================

import { Fragment, useEffect, useMemo, useState } from 'react'
import { call, today } from '../lib/api'
import {
  Badge, Button, Card, EmptyState, Field, Input, Modal, Select, Table,
  useAsyncAction, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { storageForBranch } from '../services/ledgerService'
import { fmtPcs } from '../services/conversions'
import type { InventoryRow, MtPurchaseOrder, PoLineRow } from '../types/inventory'
import { useAuth } from '../services/authStore'
import { httpClient } from '../services/httpClient'

export default function ModernTradeGrnForm({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const toast = useToast()
  const user = useAuth((s) => s.user)
  const isAdmin = user?.role === 'ADMIN'
  const { busy, run } = useAsyncAction()
  const { data: pos, refresh: refreshPos } = useReload<MtPurchaseOrder[]>(
    () => call(window.api.po.list({})),
  )
  const { data: inventory, refresh: refreshInv } = useReload<InventoryRow[]>(
    () => call(window.api.stock.inventory({ include_zero: false })),
  )

  const mtParties = masters.parties.filter((p) => p.channel === 'MT')

  // ---- Dispatch state
  const [poNumber, setPoNumber] = useState('')
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [partyId, setPartyId] = useState<number | ''>('')
  const [partyBranchIds, setPartyBranchIds] = useState<number[]>([])
  const [branchId, setBranchId] = useState<number | ''>('')
  const [storageId, setStorageId] = useState<number | ''>('')
  const [dispatchDate, setDispatchDate] = useState(today())
  // Multi-lot selection: inventoryId -> qty string in pcs ('' = full balance).
  const [selected, setSelected] = useState<Map<number, string>>(new Map())
  const [editingPo, setEditingPo] = useState<MtPurchaseOrder | null>(null)
  const [editPoNumber, setEditPoNumber] = useState('')
  const [editPoInvoice, setEditPoInvoice] = useState('')
  const [editPoPartyId, setEditPoPartyId] = useState<number | ''>('')
  const [editPoDate, setEditPoDate] = useState('')
  const [editPoLines, setEditPoLines] = useState<Map<number, { row: InventoryRow; qty: string }>>(new Map())
  const [editPoOriginalQty, setEditPoOriginalQty] = useState<Map<number, number>>(new Map())
  const [editPoAddLotId, setEditPoAddLotId] = useState('')

  // ---- GRN modal state
  const [grnPo, setGrnPo] = useState<MtPurchaseOrder | null>(null)
  const [grnLines, setGrnLines] = useState<PoLineRow[]>([])
  const [grnInvoice, setGrnInvoice] = useState('')
  const [received, setReceived] = useState('')
  const [qcLoss, setQcLoss] = useState('')
  const [returned, setReturned] = useState('')
  const [grnDate, setGrnDate] = useState(today())
  const [editingGrn, setEditingGrn] = useState(false)
  const [expandedPoId, setExpandedPoId] = useState<number | null>(null)
  const [poLineDetails, setPoLineDetails] = useState<Map<number, PoLineRow[]>>(new Map())

  const storages = useMemo(() => storageForBranch(masters, branchId || null), [masters, branchId])

  // Branches that actually hold stock.
  const branchesWithStock = useMemo(
    () => new Set((inventory ?? []).map((r) => r.branch_id)),
    [inventory],
  )

  // Load the branches this party operates in (default + last + history).
  useEffect(() => {
    setPartyBranchIds([])
    if (!partyId) return
    void call(window.api.parties.branches(partyId)).then(setPartyBranchIds).catch(() => setPartyBranchIds([]))
  }, [partyId])

  // Branch dropdown: with a party selected, show only that party's branches
  // (a party at multiple branches lists all of them). A party with no branch
  // history yet falls back to every branch that holds stock.
  const branchOptions = useMemo(() => {
    if (!partyId) return masters.branches
    if (partyBranchIds.length === 0) {
      return masters.branches.filter((b) => branchesWithStock.has(b.id))
    }
    const allowed = new Set(partyBranchIds)
    return masters.branches.filter((b) => allowed.has(b.id))
  }, [masters, partyId, partyBranchIds, branchesWithStock])

  const validBranchIds = useMemo(
    () => new Set(branchOptions.map((b) => b.id)),
    [branchOptions],
  )

  // Party auto-branch: fill the party's hint branch/storage when selected.
  useEffect(() => {
    if (!partyId) return
    void window.api.parties.branchHint(partyId).then((r) => {
      if (r.ok && r.data.branch_id) {
        setBranchId(r.data.branch_id)
        if (r.data.storage_location_id) setStorageId(r.data.storage_location_id)
      }
    })
  }, [partyId])

  useEffect(() => {
    if (!storages.some((s) => s.id === storageId)) setStorageId('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId])

  // Branch lock: with an MT party selected, only that party's branches are
  // valid dispatch origins — re-lock to the party's default branch otherwise.
  useEffect(() => {
    if (!partyId || !branchId || validBranchIds.has(branchId)) return
    void window.api.parties.branchHint(partyId).then((r) => {
      const hint = r.ok ? r.data.branch_id : null
      if (hint && validBranchIds.has(hint)) {
        setBranchId(hint)
        toast('error', 'This party is not linked to that branch. Branch locked to the party\'s default.')
      } else {
        setBranchId('')
        toast('error', 'This party is not linked to that branch. Pick one of the party\'s branches.')
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, partyId, validBranchIds])

  const lots = useMemo(() => {
    let list = inventory ?? []
    if (branchId) list = list.filter((r) => r.branch_id === branchId)
    if (storageId) list = list.filter((r) => r.storage_location_id === storageId)
    return list
  }, [inventory, branchId, storageId])

  // Drop selections that no longer exist in the visible lot list
  useEffect(() => {
    setSelected((sel) => {
      const ids = new Set(lots.map((r) => r.id))
      let changed = false
      const next = new Map<number, string>()
      sel.forEach((qty, id) => {
        if (ids.has(id)) next.set(id, qty)
        else changed = true
      })
      return changed ? next : sel
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lots.length])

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
      else next.set(id, String(Math.round(parseInt(qty, 10) || 0)))
      return next
    })
  }

  const lotMax = (r: InventoryRow) => r.qty_pcs

  const entries = useMemo(() => {
    const out: Array<{ row: InventoryRow; pcs: number; valid: boolean }> = []
    for (const [id, qtyStr] of selected) {
      const row = lots.find((r) => r.id === id)
      if (!row) continue
      const pcs = qtyStr === '' ? row.qty_pcs : Math.round(parseInt(qtyStr, 10) || 0)
      out.push({ row, pcs, valid: pcs > 0 && pcs <= row.qty_pcs })
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, lots])

  const totalPcs = entries.reduce((s, e) => s + (e.pcs > 0 ? e.pcs : 0), 0)
  const anyInvalid = entries.some((e) => !e.valid)
  const canDispatch = poNumber.trim() && partyId && entries.length > 0 && !anyInvalid

  async function dispatch() {
    if (!canDispatch) {
      toast('error', 'Fill PO number, MT party, and tick at least one stock lot with a valid quantity.')
      return
    }
    await run(async () => {
      await call(
        window.api.po.dispatch({
          po_number: poNumber.trim(),
          invoice_number: invoiceNumber.trim() || null,
          party_id: partyId as number,
          lines: entries.map((e) => ({ inventory_id: e.row.id, qty_pcs: e.pcs })),
          movement_date: dispatchDate,
        }),
      )
      setPoNumber('')
      setInvoiceNumber('')
      setSelected(new Map())
      refreshPos()
      refreshInv()
      onSaved()
    }, `PO dispatched — ${entries.length} lot(s), ${fmtPcs(totalPcs)} pcs now in transit against ${poNumber.trim()}.`)
  }

  // ---- GRN reconcile math
  const openPos = (pos ?? []).filter((p) => p.status === 'DISPATCHED')
  const nReceived = Math.round(parseFloat(received) || 0)
  const nQc = Math.round(parseFloat(qcLoss) || 0)
  const nReturned = Math.round(parseFloat(returned) || 0)
  const sum = nReceived + nQc + nReturned
  const grnBalanced = grnPo ? sum === grnPo.dispatched_pcs : false

  function canEditPo(po: MtPurchaseOrder) {
    if (isAdmin) return true
    if (user?.role !== 'OPERATOR' || po.created_by_user_id !== user.id) return false
    const createdAt = Date.parse(po.created_at)
    return Number.isFinite(createdAt) && Date.now() - createdAt <= 3 * 24 * 60 * 60 * 1000
  }

  function canEditGrn(po: MtPurchaseOrder) {
    if (isAdmin) return true
    if (user?.role !== 'OPERATOR' || po.received_by_user_id !== user.id || !po.received_at) return false
    const receivedAt = Date.parse(po.received_at)
    return Number.isFinite(receivedAt) && Date.now() - receivedAt <= 3 * 24 * 60 * 60 * 1000
  }

  async function openGrn(po: MtPurchaseOrder) {
    try {
      const lines = await call(window.api.po.lines(po.id))
      setEditingGrn(false)
      setGrnPo(po)
      setGrnLines(lines)
      setGrnInvoice(po.invoice_number ?? '')
      setReceived(String(po.dispatched_pcs))
      setQcLoss('0')
      setReturned('0')
      setGrnDate(today())
    } catch (error) {
      toast('error', error instanceof Error ? error.message : 'Could not load PO item details.')
    }
  }

  async function openGrnEdit(po: MtPurchaseOrder) {
    try {
      const lines = await call(window.api.po.lines(po.id))
      setEditingGrn(true)
      setGrnPo(po)
      setGrnLines(lines)
      setGrnInvoice(po.invoice_number ?? '')
      setReceived(String(po.received_pcs))
      setQcLoss(String(po.qc_loss_pcs))
      setReturned(String(po.returned_pcs))
      setGrnDate(po.grn_date ?? po.received_at?.slice(0, 10) ?? today())
    } catch (error) {
      toast('error', error instanceof Error ? error.message : 'Could not load GRN details.')
    }
  }

  async function togglePoLines(po: MtPurchaseOrder) {
    if (expandedPoId === po.id) {
      setExpandedPoId(null)
      return
    }
    setExpandedPoId(po.id)
    if (poLineDetails.has(po.id)) return
    try {
      const lines = await call(window.api.po.lines(po.id))
      setPoLineDetails((current) => new Map(current).set(po.id, lines))
    } catch (error) {
      setExpandedPoId(null)
      toast('error', error instanceof Error ? error.message : 'Could not load PO item details.')
    }
  }

  async function deletePo(poId: number) {
    if (!window.confirm(`Delete PO #${poId}? This reverses its GRN (if present) and restores all dispatched stock to its origin locations. This cannot be undone.`)) return
    try {
      const res = await call(window.api.po.delete(poId))
      toast('success', `PO deleted. Restored ${res.restoredLines?.length ?? 0} lot(s) to stock.`)
      refreshPos()
      refreshInv()
      onSaved()
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err))
    }
  }

  async function openPoEdit(po: MtPurchaseOrder) {
    try {
      const lines = await call(window.api.po.lines(po.id)) as PoLineRow[]
      const originals = new Map<number, number>()
      const editableLines = new Map<number, { row: InventoryRow; qty: string }>()
      for (const line of lines) {
        if (!line.inventory_id) throw new Error(`Stock row for ${line.container_code} / ${line.count_code} is missing.`)
        const row: InventoryRow = {
          id: line.inventory_id,
          brand_id: line.brand_id,
          container_id: line.container_id,
          branch_id: line.branch_id,
          storage_location_id: line.storage_location_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
          qty_pcs: line.available_pcs ?? 0,
          status: (line.available_pcs ?? 0) > 0 ? 'ACTIVE' : 'EXHAUSTED',
          brand_name: line.brand_name,
          container_code: line.container_code,
          branch_code: line.branch_code,
          storage_name: line.storage_name,
        }
        originals.set(line.inventory_id, line.dispatched_pcs)
        editableLines.set(line.inventory_id, { row, qty: String(line.dispatched_pcs) })
      }
      setEditingPo(po)
      setEditPoNumber(po.po_number)
      setEditPoInvoice(po.invoice_number ?? '')
      setEditPoPartyId(po.party_id)
      setEditPoDate(lines[0]?.movement_date ?? po.created_at.slice(0, 10))
      setEditPoLines(editableLines)
      setEditPoOriginalQty(originals)
      setEditPoAddLotId('')
    } catch (error) {
      toast('error', error instanceof Error ? error.message : 'Could not load PO details.')
    }
  }

  const editPoLots = useMemo(() => {
    const byId = new Map((inventory ?? []).map((row) => [row.id, row]))
    editPoLines.forEach(({ row }) => byId.set(row.id, row))
    return [...byId.values()]
  }, [inventory, editPoLines])

  function addPoEditLot(id: number) {
    const row = editPoLots.find((candidate) => candidate.id === id)
    if (!row) return
    setEditPoLines((current) => new Map(current).set(id, { row, qty: '' }))
    setEditPoAddLotId('')
  }

  function changePoEditLine(id: number, field: 'qty' | 'remove', value?: string) {
    setEditPoLines((current) => {
      const next = new Map(current)
      if (field === 'remove') next.delete(id)
      else {
        const line = next.get(id)
        if (line) next.set(id, { ...line, qty: value ?? '' })
      }
      return next
    })
  }

  const editPoEntries = [...editPoLines.entries()].map(([id, line]) => {
    const quantity = Math.round(Number(line.qty))
    return { id, ...line, quantity, max: line.row.qty_pcs + (editPoOriginalQty.get(id) ?? 0) }
  })
  const editPoInvalid = editPoEntries.length === 0 || editPoEntries.some(
    (line) => !Number.isInteger(line.quantity) || line.quantity <= 0 || line.quantity > line.max,
  )

  async function savePoEdit() {
    if (!editingPo || !editPoNumber.trim() || !editPoPartyId || !editPoDate || editPoInvalid) {
      toast('error', 'Complete the PO number, party, date, and valid lot quantities.')
      return
    }
    await run(async () => {
      await call(window.api.po.update(editingPo.id, {
        po_number: editPoNumber.trim(),
        invoice_number: editPoInvoice.trim() || null,
        party_id: editPoPartyId,
        movement_date: editPoDate,
        lines: editPoEntries.map((line) => ({ inventory_id: line.id, qty_pcs: line.quantity })),
      }))
      setEditingPo(null)
      refreshPos()
      refreshInv()
      onSaved()
    }, 'Purchase order updated.')
  }

  async function saveGrn() {
    if (!grnPo) return
    if (!grnBalanced) {
      toast('error', `received + QC + returned must equal dispatched (${grnPo.dispatched_pcs} pcs).`)
      return
    }
    await run(async () => {
      const input = {
        received_pcs: nReceived,
        qc_loss_pcs: nQc,
        returned_pcs: nReturned,
        movement_date: grnDate,
        invoice_number: grnInvoice.trim() || null,
      }
      if (editingGrn) {
        await httpClient.po.updateReceipt(grnPo.id, input)
      } else {
        await call(window.api.po.receipt({ po_id: grnPo.id, ...input }))
      }
      setGrnPo(null)
      setEditingGrn(false)
      refreshPos()
      refreshInv()
      onSaved()
    },
      nReturned > 0
        ? `GRN reconciled — ${fmtPcs(nReturned)} pcs re-entered stock as MIX on container ${grnPo.container_code}.`
        : editingGrn ? 'GRN correction saved.' : 'GRN reconciled.',
    )
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Modern Trade — PO Dispatch & GRN</h2>

      <Card
        title={
          <>
            1 · Dispatch against a PO <span className="font-normal text-xs text-slate-500">(tick any number of lots — one PO, many lines)</span>
          </>
        }
        actions={
          <>
            <Button variant="ghost" onClick={() => setSelected(new Map(lots.map((r) => [r.id, ''])))}>
              Select all visible
            </Button>
            <Button variant="ghost" onClick={() => setSelected(new Map())} disabled={selected.size === 0}>
              Clear
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="PO number" required>
            <Input value={poNumber} onChange={(e) => setPoNumber(e.target.value)} placeholder="e.g. MT-PO-2026-1042" />
          </Field>
          <Field label="Invoice number (Tally)" hint="Optional — for Tally reconciliation.">
            <Input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="e.g. INV-2026-001" />
          </Field>
          <Field label="MT party" required hint="Branch auto-fills from party master / recent history.">
            <Select value={partyId} onChange={(e) => setPartyId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">— select —</option>
              {mtParties.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
            {mtParties.length === 0 && (
              <p className="mt-1 text-xs text-amber-700">No Modern Trade parties yet — add one in Masters.</p>
            )}
          </Field>
          <Field label="Branch" hint={partyId ? 'Locked to branches where stock exists for this party.' : undefined}>
            <Select value={branchId} onChange={(e) => setBranchId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">{partyId ? 'All branches with stock' : 'All branches'}</option>
              {branchOptions.map((b) => (
                <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
              ))}
            </Select>
          </Field>
          <Field label="Storage location">
            <Select value={storageId} onChange={(e) => setStorageId(e.target.value ? Number(e.target.value) : '')} disabled={!branchId}>
              <option value="">All locations</option>
              {storages.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </Select>
          </Field>
          <div className="md:col-span-2">
            <Field label="Dispatch date">
              <Input type="date" value={dispatchDate} onChange={(e) => setDispatchDate(e.target.value)} />
            </Field>
          </div>
        </div>

        <div className="mt-3">
          {lots.length ? (
            <Table headers={['', 'Brand', 'Container', 'Count', 'Branch / Storage', 'Available (pcs)', 'Dispatch qty (pcs)']}>
              {lots.map((r) => {
                const on = selected.has(r.id)
                const qtyVal = selected.get(r.id) ?? ''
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
                    <td className="px-3 py-2 text-xs text-slate-600">{fmtPcs(r.qty_pcs)} pcs</td>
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
                        <span className="w-14 shrink-0 text-[11px] text-slate-500">pcs</span>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </Table>
          ) : (
            <EmptyState message="No stock at the selected branch/storage — record an import or transfer first." />
          )}
        </div>

        {entries.length > 0 && (
          <div className="mt-3 rounded-lg bg-avocado-50 px-4 py-3 text-xs text-avocado-900">
            <div className="mb-1 font-bold">
              {entries.length} lot(s) → {fmtPcs(totalPcs)} pcs total into PO {poNumber.trim() || '…'}
            </div>
            {entries.map((e) => (
              <div key={e.row.id}>
                • {e.row.brand_name} · {e.row.container_code} · count {e.row.count_code} ·{' '}
                <b>{fmtPcs(e.pcs)} pcs</b>
              </div>
            ))}
            {anyInvalid && (
              <p className="mt-1 font-semibold text-red-600">
                One or more quantities are invalid (must be 1…available balance, blank = full balance).
              </p>
            )}
          </div>
        )}
        <div className="mt-4 flex justify-end">
          <Button onClick={dispatch} disabled={!canDispatch || busy}>
            {busy ? 'Saving…' : entries.length > 1 ? `Dispatch PO · ${entries.length} lots` : 'Dispatch PO'}
          </Button>
        </div>
      </Card>

      <Card title="2 · Open POs awaiting GRN">
        {openPos.length ? (
          <Table headers={['PO #', 'Party', 'Brand / Container', 'Count', 'Dispatched', 'Dispatched on', '']}>
            {openPos.map((po) => (
              <Fragment key={po.id}>
                <tr className="hover:bg-slate-50">
                  <td className="px-3 py-2 font-mono text-xs font-bold">
                    <button type="button" className="text-avocado-700 underline hover:text-avocado-900" onClick={() => void togglePoLines(po)}>
                      {po.po_number}
                    </button>
                  </td>
                  <td className="px-3 py-2">{po.party_name}</td>
                  <td className="px-3 py-2 text-xs">{po.brand_name} · {po.container_code}</td>
                  <td className="px-3 py-2">{po.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : po.count_code}</td>
                  <td className="px-3 py-2 font-semibold">{fmtPcs(po.dispatched_pcs)} pcs</td>
                  <td className="px-3 py-2 text-xs text-slate-500">{po.created_at.slice(0, 10)}</td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex items-center gap-2 justify-end">
                      {canEditPo(po) && (
                        <Button variant="ghost" onClick={() => void openPoEdit(po)} className="px-2 py-1 text-xs">
                          Edit
                        </Button>
                      )}
                      <Button variant="secondary" onClick={() => void openGrn(po)}>Reconcile GRN</Button>
                      {isAdmin && (
                        <Button variant="danger" onClick={() => deletePo(po.id)} className="px-2 py-1 text-xs">
                          Delete
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
                {expandedPoId === po.id && (
                  <tr>
                    <td colSpan={7} className="bg-slate-50 px-4 py-3">
                      {poLineDetails.has(po.id) ? (
                        <Table headers={['Brand', 'Container', 'Count', 'Branch / storage', 'Dispatched']}>
                          {(poLineDetails.get(po.id) ?? []).map((line) => (
                            <tr key={line.id}>
                              <td className="px-3 py-2">{line.brand_name}</td>
                              <td className="px-3 py-2 font-mono text-xs">{line.container_code}</td>
                              <td className="px-3 py-2">{line.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : line.count_code}</td>
                              <td className="px-3 py-2 text-xs">{line.branch_code} · {line.storage_name}</td>
                              <td className="px-3 py-2 font-semibold">{fmtPcs(line.dispatched_pcs)} pcs</td>
                            </tr>
                          ))}
                        </Table>
                      ) : <p className="text-sm text-slate-500">Loading PO items…</p>}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </Table>
        ) : (
          <EmptyState message="No POs are awaiting GRN reconciliation." />
        )}
      </Card>

      <Modal open={!!editingPo} title={`Edit PO ${editingPo?.po_number ?? ''}`} onClose={() => setEditingPo(null)} wide>
        {editingPo && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="PO number" required>
                <Input value={editPoNumber} onChange={(e) => setEditPoNumber(e.target.value)} />
              </Field>
              <Field label="Invoice number">
                <Input value={editPoInvoice} onChange={(e) => setEditPoInvoice(e.target.value)} />
              </Field>
              <Field label="MT party" required>
                <Select value={editPoPartyId} onChange={(e) => setEditPoPartyId(e.target.value ? Number(e.target.value) : '')}>
                  <option value="">— select party —</option>
                  {mtParties.map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                </Select>
              </Field>
              <Field label="Dispatch date" required>
                <Input type="date" value={editPoDate} onChange={(e) => setEditPoDate(e.target.value)} />
              </Field>
              <Field label="Add a stock lot" className="md:col-span-2">
                <Select value={editPoAddLotId} onChange={(e) => e.target.value && addPoEditLot(Number(e.target.value))}>
                  <option value="">— select lot —</option>
                  {editPoLots.filter((row) => !editPoLines.has(row.id)).map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.brand_name} · {row.container_code} · {row.count_code} · {row.branch_code} · {row.storage_name} ({fmtPcs(row.qty_pcs)} pcs)
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Table headers={['Brand', 'Container', 'Count', 'Branch / storage', 'Available after restore', 'Dispatch qty (pcs)', '']}>
              {editPoEntries.map((line) => (
                <tr key={line.id}>
                  <td className="px-3 py-2">{line.row.brand_name}</td>
                  <td className="px-3 py-2 font-mono text-xs">{line.row.container_code}</td>
                  <td className="px-3 py-2">{line.row.count_code}</td>
                  <td className="px-3 py-2 text-xs">{line.row.branch_code} / {line.row.storage_name}</td>
                  <td className="px-3 py-2 text-xs">{fmtPcs(line.max)} pcs</td>
                  <td className="px-3 py-2">
                    <Input
                      type="number"
                      min="1"
                      max={line.max}
                      step="1"
                      value={line.qty}
                      onChange={(e) => changePoEditLine(line.id, 'qty', e.target.value)}
                      className="w-24"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <Button variant="ghost" size="sm" onClick={() => changePoEditLine(line.id, 'remove')}>Remove</Button>
                  </td>
                </tr>
              ))}
            </Table>
            {editPoInvalid && <p className="text-xs font-semibold text-red-600">Add at least one lot and keep dispatch quantities within stock.</p>}
            <div className="rounded border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              {editingPo.status === 'RECEIVED'
                ? 'Editing this reconciled PO reverses its GRN and dispatch safely; reconcile the PO again after saving.'
                : 'The original dispatch is reversed and re-applied atomically.'}
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditingPo(null)}>Cancel</Button>
              <Button onClick={() => void savePoEdit()} disabled={busy || editPoInvalid || !editPoNumber.trim() || !editPoPartyId || !editPoDate}>
                {busy ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!grnPo} title={`${editingGrn ? 'Correct GRN' : 'GRN for'} ${grnPo?.po_number ?? ''}`} onClose={() => setGrnPo(null)} wide>
        {grnPo && (
          <div className="space-y-4">
            <div className="rounded-lg bg-avocado-50 px-4 py-3 text-sm text-avocado-900">
              Dispatched <b>{fmtPcs(grnPo.dispatched_pcs)} pcs</b>
              {grnLines.length > 1 && (
                <span> from <b>{grnLines.length} lots</b>:</span>
              )}
              {grnLines.length <= 1 && (
                <> of <b>{grnPo.brand_name}</b> · container <b>{grnPo.container_code}</b> · count <b>{grnPo.count_code}</b></>
              )}{' '}
              → <b>{grnPo.party_name}</b> ({grnPo.branch_name}/{grnPo.storage_name})
            </div>
            {grnLines.length > 0 && (
              <Table headers={['Brand', 'Container', 'Count', 'Branch / Storage', 'Dispatched']}>
                {grnLines.map((l) => (
                  <tr key={l.id} className="hover:bg-slate-50">
                    <td className="px-3 py-2 text-xs">{l.brand_name}</td>
                    <td className="px-3 py-2 font-mono text-xs">{l.container_code}</td>
                    <td className="px-3 py-2">
                      {l.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : l.count_code}
                    </td>
                    <td className="px-3 py-2 text-xs">{l.branch_code} · {l.storage_name}</td>
                    <td className="px-3 py-2 text-xs font-semibold">{fmtPcs(l.dispatched_pcs)} pcs</td>
                  </tr>
                ))}
              </Table>
            )}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
              <Field label="Invoice number (Tally)" hint="Optional — update Tally ref.">
                <Input value={grnInvoice} onChange={(e) => setGrnInvoice(e.target.value)} placeholder="e.g. INV-2026-001" />
              </Field>
              <Field label="Accepted / received pcs" hint="Finalized as delivered.">
                <Input type="number" min="0" value={received} onChange={(e) => setReceived(e.target.value)} />
              </Field>
              <Field label="QC tested loss pcs" hint="Written off permanently as QC loss.">
                <Input type="number" min="0" value={qcLoss} onChange={(e) => setQcLoss(e.target.value)} />
              </Field>
              <Field label="Returned pcs" hint="Booked back to the same container under MIX.">
                <Input type="number" min="0" value={returned} onChange={(e) => setReturned(e.target.value)} />
              </Field>
            </div>
            <Field label="GRN date">
              <Input type="date" value={grnDate} onChange={(e) => setGrnDate(e.target.value)} />
            </Field>
            <div
              className={`rounded-lg px-4 py-3 text-sm font-semibold ${
                grnBalanced ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'
              }`}
            >
              {fmtPcs(nReceived)} + {fmtPcs(nQc)} + {fmtPcs(nReturned)} = {fmtPcs(sum)} pcs vs dispatched{' '}
              {fmtPcs(grnPo.dispatched_pcs)} pcs — {grnBalanced ? 'balanced ✔' : 'must match exactly'}
              {nReturned > 0 && grnBalanced && (
                <div className="mt-1 text-xs font-medium">
                  ↳ {fmtPcs(nReturned)} MIX pcs will return to {grnPo.branch_name}/{grnPo.storage_name} on{' '}
                  container {grnPo.container_code}.
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setGrnPo(null)}>Cancel</Button>
              <Button onClick={saveGrn} disabled={!grnBalanced || busy}>
                {busy ? 'Saving…' : editingGrn ? 'Save GRN correction' : 'Save GRN'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {(pos ?? []).some((p) => p.status === 'RECEIVED') && (
        <Card title="Recently reconciled POs">
          <Table headers={['PO #', 'Party', 'Container', 'GRN date', 'Dispatched', 'Received', 'QC loss', 'Returned → MIX', 'Status', 'Actions']}>
            {(pos ?? [])
              .filter((p) => p.status === 'RECEIVED')
              .slice(0, 10)
              .map((po) => (
                <tr key={po.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2 font-mono text-xs">{po.po_number}</td>
                  <td className="px-3 py-2">{po.party_name}</td>
                  <td className="px-3 py-2 text-xs">{po.container_code}</td>
                  <td className="px-3 py-2 text-xs">{po.grn_date ?? po.received_at?.slice(0, 10) ?? '—'}</td>
                  <td className="px-3 py-2">{fmtPcs(po.dispatched_pcs)}</td>
                  <td className="px-3 py-2">{fmtPcs(po.received_pcs)}</td>
                  <td className="px-3 py-2 text-red-700">{fmtPcs(po.qc_loss_pcs)}</td>
                  <td className="px-3 py-2 text-amber-700">{fmtPcs(po.returned_pcs)}</td>
                  <td className="px-3 py-2"><Badge tone="green">RECEIVED</Badge></td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex justify-end gap-1">
                      {isAdmin && (
                        <Button variant="ghost" onClick={() => void openPoEdit(po)} className="px-2 py-1 text-xs">
                          Edit PO
                        </Button>
                      )}
                      {canEditGrn(po) && (
                        <Button variant="ghost" onClick={() => void openGrnEdit(po)} className="px-2 py-1 text-xs">Edit GRN</Button>
                      )}
                      {isAdmin && (
                        <>
                          <Button
                            variant="danger"
                            className="px-2 py-1 text-xs"
                            onClick={async () => {
                              if (!window.confirm(`Delete the GRN for PO ${po.po_number}? This reverses the receipt but leaves the PO awaiting reconciliation.`)) return
                              try {
                                await httpClient.po.deleteReceipt(po.id)
                                toast('success', 'GRN deleted; the PO is awaiting reconciliation again.')
                                refreshPos()
                                refreshInv()
                                onSaved()
                              } catch (error) {
                                toast('error', error instanceof Error ? error.message : 'Could not delete GRN.')
                              }
                            }}
                          >Delete GRN</Button>
                          <Button variant="danger" onClick={() => void deletePo(po.id)} className="px-2 py-1 text-xs">Delete PO</Button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
          </Table>
        </Card>
      )}
    </div>
  )
}
