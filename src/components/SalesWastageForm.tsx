// ============================================================================
// Sales & Wastage entry:
//   • Party → auto-detects branch (default or recent history), overridable
//   • Container dropdown lists ONLY containers with stock in that branch,
//     showing available pcs + count breakdown
//   • Sale picks an exact lot (container + count/MIX + storage)
//   • Wastage tab: ripening / damaged / transit / QC write-offs
// ============================================================================

import { useEffect, useMemo, useState } from 'react'
import { call, today } from '../lib/api'
import {
  Badge, Button, Card, EmptyState, Field, Input, Select, Table,
  useAsyncAction, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { CHANNEL_LABELS, storageForBranch } from '../services/ledgerService'
import { fmtPcs } from '../services/conversions'
import type { AvailableContainer, InventoryRow, WastageReason } from '../types/inventory'

type Mode = 'SALE' | 'WASTAGE'

const REASON_LABELS: Record<WastageReason, string> = {
  RIPENING: 'Over-ripening',
  DAMAGED: 'Damaged / spoiled',
  TRANSIT: 'Transit loss',
  QC: 'QC rejection',
  OTHER: 'Other',
}

export default function SalesWastageForm({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const toast = useToast()
  const { busy, run } = useAsyncAction()
  const { data: recent, refresh: refreshRecent } = useReload<InventoryRow[]>(
    () => call(window.api.stock.inventory({ include_zero: false })),
  )

  const [mode, setMode] = useState<Mode>('SALE')

  // ---- shared picking state
  const [partyId, setPartyId] = useState<number | ''>('')
  const [branchId, setBranchId] = useState<number | ''>('')
  const [storageId, setStorageId] = useState<number | ''>('')
  const [containerId, setContainerId] = useState<number | ''>('')
  const [lotId, setLotId] = useState<number | ''>('')
  const [qty, setQty] = useState('')
  const [date, setDate] = useState(today())
  const [notes, setNotes] = useState('')
  const [reason, setReason] = useState<WastageReason>('RIPENING')
  const [autoBranchNote, setAutoBranchNote] = useState('')

  const storages = useMemo(() => storageForBranch(masters, branchId || null), [masters, branchId])

  // Party → branch auto-detection (sales mode only; wastage has no party)
  useEffect(() => {
    if (mode !== 'SALE' || !partyId) {
      setAutoBranchNote('')
      return
    }
    void window.api.parties.branchHint(partyId).then((r) => {
      if (r.ok && r.data.branch_id) {
        setBranchId(r.data.branch_id)
        if (r.data.storage_location_id) setStorageId(r.data.storage_location_id)
        const hint = r.data.source === 'default' ? "party's default branch" : 'most recent sale history'
        setAutoBranchNote(`Branch auto-filled from ${hint} — override if needed.`)
      } else {
        setAutoBranchNote('No branch on record for this party — select one.')
      }
    })
  }, [partyId, mode])

  useEffect(() => {
    if (!storages.some((s) => s.id === storageId)) setStorageId('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId])

  // Container dropdown: ONLY containers with available stock in this branch
  const { data: containers, refresh: refreshContainers } = useReload<AvailableContainer[]>(
    async () => {
      if (!branchId) return []
      return call(window.api.stock.availableContainers(branchId, storageId || null))
    },
    [branchId, storageId],
  )

  useEffect(() => {
    if (containerId && !(containers ?? []).some((c) => c.container_id === containerId)) {
      setContainerId('')
      setLotId('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containers?.length, branchId])

  // Lots for selected container
  const { data: lots } = useReload<InventoryRow[]>(
    async () => {
      if (!containerId || !branchId) return []
      return call(window.api.stock.containerLines(containerId, branchId, storageId || null))
    },
    [containerId, branchId, storageId],
  )

  useEffect(() => {
    if (lotId && !(lots ?? []).some((l) => l.id === lotId)) setLotId('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lots?.length])

  const selLot = (lots ?? []).find((l) => l.id === lotId)
  const qtyNum = Math.round(parseFloat(qty) || 0)
  const enough = selLot ? qtyNum > 0 && qtyNum <= selLot.qty_pcs : false
  const canSubmit = branchId && containerId && selLot && enough && (mode === 'WASTAGE' || partyId)

  async function submit() {
    if (!canSubmit) {
      toast('error', 'Complete party/branch, container, lot and a quantity within balance.')
      return
    }
    if (mode === 'SALE') {
      await run(async () => {
        await call(
          window.api.stock.sale({
            inventory_id: lotId as number,
            qty_pcs: qtyNum,
            party_id: partyId as number,
            movement_date: date,
            notes: notes.trim() || null,
          }),
        )
        resetPicking()
        refreshRecent()
        refreshContainers()
        onSaved()
      }, `Sale booked — ${fmtPcs(qtyNum)} pcs to ${(masters.parties.find((p) => p.id === partyId)?.name ?? 'party')}.`)
    } else {
      await run(async () => {
        await call(
          window.api.stock.wastage({
            inventory_id: lotId as number,
            qty_pcs: qtyNum,
            reason,
            movement_date: date,
            notes: notes.trim() || null,
          }),
        )
        resetPicking()
        refreshRecent()
        refreshContainers()
        onSaved()
      }, `Wastage written off — ${fmtPcs(qtyNum)} pcs (${REASON_LABELS[reason]}).`)
    }
  }

  function resetPicking() {
    setQty('')
    setNotes('')
    setLotId('')
    setContainerId('')
  }

  const channels = mode === 'SALE' ? (['GT', 'MT', 'TWO_NO'] as const) : []

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-bold text-avocado-950">Sales & Wastage Entry</h2>
        <div className="flex rounded-lg border border-avocado-300 bg-white p-1">
          {(['SALE', 'WASTAGE'] as Mode[]).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`rounded-md px-4 py-1.5 text-sm font-semibold ${
                mode === m ? 'bg-avocado-600 text-white' : 'text-avocado-700 hover:bg-avocado-50'
              }`}
            >
              {m === 'SALE' ? '💵 Sale' : '🗑 Wastage'}
            </button>
          ))}
        </div>
      </div>

      <Card title={mode === 'SALE' ? 'Sale' : 'Wastage write-off'}>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {mode === 'SALE' && (
            <>
              <Field label="Party" required hint="Auto-detects branch + filters available containers.">
                <Select value={partyId} onChange={(e) => setPartyId(e.target.value ? Number(e.target.value) : '')}>
                  <option value="">— select party —</option>
                  {channels.flatMap((ch) =>
                    masters.parties
                      .filter((p) => p.channel === ch)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} · {CHANNEL_LABELS[ch]}
                        </option>
                      )),
                  )}
                </Select>
                {autoBranchNote && (
                  <p className="mt-1 text-xs text-avocado-700">↳ {autoBranchNote}</p>
                )}
              </Field>
              <div />
            </>
          )}
          <Field label="Branch" required>
            <Select value={branchId} onChange={(e) => setBranchId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">— select branch —</option>
              {masters.branches.map((b) => (
                <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
              ))}
            </Select>
          </Field>
          <Field label="Storage location">
            <Select value={storageId} onChange={(e) => setStorageId(e.target.value ? Number(e.target.value) : '')}>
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
          <Field label="Stock line (count / pack)" required>
            <Select value={lotId} onChange={(e) => setLotId(e.target.value ? Number(e.target.value) : '')} disabled={!containerId}>
              <option value="">— select line —</option>
              {(lots ?? []).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.count_code === 'MIX' ? 'MIX (unlabelled return)' : `Count ${l.count_code}`} · {l.storage_name} ·{' '}
                  {fmtPcs(l.qty_pcs)} pcs
                </option>
              ))}
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label={`Quantity pcs${selLot ? ` (max ${fmtPcs(selLot.qty_pcs)})` : ''}`} required>
              <Input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} />
            </Field>
            <Field label="Date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
          </div>
          {mode === 'WASTAGE' ? (
            <Field label="Wastage reason" required>
              <Select value={reason} onChange={(e) => setReason(e.target.value as WastageReason)}>
                {(Object.keys(REASON_LABELS) as WastageReason[]).map((r) => (
                  <option key={r} value={r}>{REASON_LABELS[r]}</option>
                ))}
              </Select>
            </Field>
          ) : (
            <Field label="Notes">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Invoice / vehicle reference…" />
            </Field>
          )}
          {mode === 'WASTAGE' && (
            <Field label="Notes">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Details…" />
            </Field>
          )}
        </div>
        {selLot && qtyNum > selLot.qty_pcs && (
          <p className="mt-2 text-xs font-semibold text-red-600">
            Only {fmtPcs(selLot.qty_pcs)} pcs available on this line.
          </p>
        )}
        <div className="mt-4 flex items-center justify-between">
          <div className="text-xs text-slate-500">
            {selLot && `Deducting from ${selLot.brand_name} · ${selLot.container_code} · ${selLot.branch_name}/${selLot.storage_name}`}
          </div>
          <Button onClick={submit} disabled={!canSubmit || busy} variant={mode === 'WASTAGE' ? 'danger' : 'primary'}>
            {busy ? 'Saving…' : mode === 'SALE' ? 'Record sale' : 'Write off wastage'}
          </Button>
        </div>
      </Card>

      <Card title="Lots currently in stock">
        {recent?.length ? (
          <Table headers={['Brand', 'Container', 'Branch', 'Storage', 'Count', 'Pack', 'Available pcs']}>
            {recent.slice(0, 25).map((r) => (
              <tr key={r.id} className="hover:bg-slate-50">
                <td className="px-3 py-2">{r.brand_name}</td>
                <td className="px-3 py-2 font-mono text-xs">{r.container_code}</td>
                <td className="px-3 py-2">{r.branch_code}</td>
                <td className="px-3 py-2 text-xs">{r.storage_name}</td>
                <td className="px-3 py-2">
                  {r.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : r.count_code}
                </td>
                <td className="px-3 py-2 text-xs">{r.pack_type}</td>
                <td className="px-3 py-2 font-semibold">{fmtPcs(r.qty_pcs)}</td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState message="Nothing in stock right now — record a container import first." />
        )}
      </Card>
    </div>
  )
}
