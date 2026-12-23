// ============================================================================
// Wastage write-off entry:
//   • No party (wastage is internal)
//   • Multi-line: tick multiple lots, enter qty per line
//   • Invoice No field optional (for credit notes, vendor claims)
//   • Reason required: RIPENING, DAMAGED, TRANSIT, QC, OTHER
//   • Qty always in pcs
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
import { fmtPcs } from '../services/conversions'
import type { InventoryRow, WastageLineInput, StockFilters, WastageReason } from '../types/inventory'

const REASON_LABELS: Record<WastageReason, string> = {
  RIPENING: 'Over-ripening',
  DAMAGED: 'Damaged / spoiled',
  TRANSIT: 'Transit loss',
  QC: 'QC rejection',
  OTHER: 'Other',
}

export default function WastageForm({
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

  // Recent wastage for the list (with editability)
  const { data: wastageData, refresh: refreshWastage } = useReload<any[]>(
    () => httpClient.wastage.list({ limit: 50 }).then(r => r.data),
  )

  // ---- picking state
  const [branchId, setBranchId] = useState<number | ''>('')
  const [storageId, setStorageId] = useState<number | ''>('')
  const [containerId, setContainerId] = useState<number | ''>('')
  const [lotQtys, setLotQtys] = useState<Map<number, string>>(new Map())
  const [date, setDate] = useState(() => {
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  })
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [notes, setNotes] = useState('')
  const [reason, setReason] = useState<WastageReason>('RIPENING')

  const storages = useMemo(() => storageForBranch(masters, branchId || null), [masters, branchId])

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

  const entries = useMemo(() => {
    const out: Array<{ row: InventoryRow; pcs: number; valid: boolean }> = []
    for (const [id, qtyStr] of lotQtys) {
      const row = lots?.find((r) => r.id === id)
      if (!row) continue
      const pcs = Math.round(parseInt(qtyStr, 10) || 0)
      out.push({ row, pcs, valid: pcs > 0 && pcs <= row.qty_pcs })
    }
    return out
  }, [lotQtys, lots])

  const totalPcs = entries.reduce((s, e) => s + (e.pcs > 0 ? e.pcs : 0), 0)
  const anyInvalid = entries.some((e) => !e.valid)
  const canSubmit = branchId && containerId && entries.length > 0 && !anyInvalid

  async function submit() {
    if (!canSubmit) {
      toast('error', 'Complete branch, container, at least one lot, and valid quantities.')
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
      refreshContainers()
      refreshWastage()
      onSaved()
    }, `Wastage written off — ${fmtPcs(totalPcs)} pcs (${REASON_LABELS[reason]}).`)
  }

  function resetPicking() {
    setLotQtys(new Map())
    setContainerId('')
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
    <div className="mx-auto max-w-5xl space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Wastage Write-off</h2>

      <Card title="Wastage">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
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

        {lots?.length && containerId && (
          <div className="mt-4">
            <div className="mb-2 flex items-center gap-2">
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
            <Table headers={['', 'Brand', 'Container', 'Count', 'Storage', 'Available', 'Qty (pcs)']}>
              {lots.map((r) => {
                const on = lotQtys.has(r.id)
                const qtyVal = lotQtys.get(r.id) ?? ''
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
      <Card title="Recent Wastage">
        {wastageData?.length ? (
          <Table headers={['Date', 'Reason', 'Invoice', 'Total pcs', 'Lines', 'Status', '']}>
            {wastageData.map((w: any) => (
              <tr key={w.id} className="hover:bg-slate-50">
                <td className="px-3 py-2 text-xs">{w.movement_date}</td>
                <td className="px-3 py-2">{REASON_LABELS[w.reason as WastageReason] ?? w.reason}</td>
                <td className="px-3 py-2 font-mono text-xs">{w.invoice_number ?? '—'}</td>
                <td className="px-3 py-2 font-semibold">{fmtPcs(w.total_pcs)}</td>
                <td className="px-3 py-2">{w.line_count}</td>
                <td className="px-3 py-2">
                  {w.within_edit_window ? (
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
                  {w.editable && (
                    <Button variant="secondary" size="sm" onClick={() => {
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
          <EmptyState message="No wastage recorded yet." />
        )}
      </Card>
    </div>
  )
}