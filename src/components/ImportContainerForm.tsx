// ============================================================================
// Container Import: brand + unique container ID (with duplicate warning),
// destination branch/storage, and multi-line receipt (boxes/crates/loose).
// ============================================================================

import { useEffect, useMemo, useState } from 'react'
import type { StorageType } from '../types/inventory'
import { call, today } from '../lib/api'
import {
  Badge, Button, Card, Field, Input, Select, TextArea, useAsyncAction, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { storageForBranch } from '../services/ledgerService'
import { linePieces } from '../services/ledgerService'
import { PACK_TYPE_LABELS, fmtDec } from '../services/conversions'
import { piecesTo4kgBoxes, piecesTo10kgCrates, fmtPcs } from '../services/conversions'
import type { PackType } from '../types/inventory'
import type { ContainerCodeStatus } from '../types/api'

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

  const storages = useMemo(
    () => storageForBranch(masters, typeof branchId === 'number' ? branchId : null),
    [masters, branchId],
  )
  const countOptions = masters.counts.map((c) => c.code)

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
      onSaved()
    }, `Imported ${fmtPcs(totalPcs)} pcs into container "${code.trim()}" (auto-backup taken).`)
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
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
    </div>
  )
}
