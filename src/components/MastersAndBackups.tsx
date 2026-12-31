// ============================================================================
// Masters & Backups: CRUD for brands, branches, storage locations, parties,
// count sizes; manual backup button, backup list, DB path, reconcile check.
// ============================================================================

import { useState, type ChangeEvent } from 'react'
import * as XLSX from 'xlsx'
import { call } from '../lib/api'
import {
  Badge, Button, Card, Field, Input, Modal, Select, Table, TextArea,
  useAsyncAction, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { CHANNEL_LABELS, linePieces } from '../services/ledgerService'
import type { BackupInfo, Channel, PartyImportResult, PartyImportRow, ReconcileResult } from '../types/api'
import type { StorageType, PackType } from '../types/inventory'
import { useAuth } from '../services/authStore'

type MasterTab = 'brands' | 'branches' | 'storage' | 'parties' | 'counts' | 'backups'

export default function MastersAndBackups({
  masters,
  onSaved,
}: {
  masters: MasterData
  onSaved: () => void
}) {
  const isAdmin = useAuth((s) => s.user?.role === 'ADMIN')
  const [tab, setTab] = useState<MasterTab>('brands')

  const tabs: Array<[MasterTab, string]> = [
    ['brands', 'Brands'],
    ['branches', 'Branches'],
    ['storage', 'Storage Locations'],
    ['parties', 'Parties'],
    ['counts', 'Count Sizes'],
    ...(isAdmin ? [['backups', 'Backups & Health'] as [MasterTab, string]] : []),
  ]

  return (
    <div className="w-full space-y-4">
      <h2 className="text-lg font-bold text-avocado-950">Masters & Backups</h2>
      <div className="flex flex-wrap gap-2">
        {tabs.map(([t, label]) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-full px-4 py-1.5 text-sm font-semibold ${
              tab === t ? 'bg-avocado-600 text-white' : 'border border-avocado-300 bg-white text-avocado-700 hover:bg-avocado-50'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'brands' && <BrandsTab masters={masters} onSaved={onSaved} canDelete={isAdmin} />}
      {tab === 'branches' && <BranchesTab masters={masters} onSaved={onSaved} canDelete={isAdmin} />}
      {tab === 'storage' && <StorageTab masters={masters} onSaved={onSaved} canDelete={isAdmin} />}
      {tab === 'parties' && <PartiesTab masters={masters} onSaved={onSaved} canDelete={isAdmin} />}
      {tab === 'counts' && <CountsTab masters={masters} onSaved={onSaved} canDelete={isAdmin} />}
      {tab === 'backups' && <BackupsTab />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Brands
// ---------------------------------------------------------------------------

function BrandsTab({ masters, onSaved, canDelete }: { masters: MasterData; onSaved: () => void; canDelete: boolean }) {
  const { busy, run } = useAsyncAction()
  const [editing, setEditing] = useState<{
    id?: number
    name: string
    hasOpeningStock?: boolean
    containerCode?: string
    branchId?: number | ''
    storageId?: number | ''
    openingLines?: Array<{
      key: number
      countCode: string
      packType: PackType
      packQty: string
    }>
  } | null>(null)

  async function save() {
    if (!editing?.name.trim()) return
    await run(async () => {
      const res = await call(window.api.brands.upsert({ id: editing.id, name: editing.name.trim() }))
      const brandId = res.id

      // If adding a new brand with opening stock
      if (!editing.id && editing.hasOpeningStock && editing.openingLines) {
        const cCode = editing.containerCode?.trim() || `OPENING-${editing.name.trim().toUpperCase()}`
        const branch = editing.branchId || masters.branches[0]?.id
        const storage = editing.storageId || (branch ? masters.storageLocations.find((s) => s.branch_id === branch)?.id : undefined)

        const lines = editing.openingLines
          .map((l) => {
            const qty = parseFloat(l.packQty) || 0
            const pcs = l.packType === 'LOOSE_KG' ? Math.round(qty) : linePieces(l.packType, qty, l.countCode)
            return {
              count_code: l.countCode,
              pack_type: l.packType,
              pack_qty: qty,
              loose_kg: l.packType === 'LOOSE_KG' ? qty : null,
              pcs,
            }
          })
          .filter((l) => l.pcs > 0)

        if (branch && storage && lines.length > 0) {
          await call(
            window.api.stock.import({
              brand_id: brandId,
              container_code: cCode,
              arrival_date: new Date().toISOString().slice(0, 10),
              notes: 'Initial opening stock',
              branch_id: branch,
              storage_location_id: storage,
              lines,
            })
          )
        }
      }

      setEditing(null)
      onSaved()
    }, 'Brand saved.')
  }

  async function remove(id: number, name: string) {
    if (!confirm(`Delete brand "${name}"?`)) return
    await run(async () => {
      await call(window.api.brands.remove(id))
      onSaved()
    }, 'Brand deleted.')
  }

  return (
    <Card
      title="Brands"
      actions={<Button variant="secondary" onClick={() => setEditing({ name: '' })}>＋ New brand</Button>}
    >
      <Table headers={['Brand', 'Containers', 'Created', '']}>
        {masters.brands.map((b) => (
          <tr key={b.id} className="hover:bg-slate-50">
            <td className="px-3 py-2 font-semibold">{b.name}</td>
            <td className="px-3 py-2">{b.container_count ?? 0}</td>
            <td className="px-3 py-2 text-xs text-slate-500">{b.created_at?.slice(0, 10)}</td>
            <td className="px-3 py-2 text-right whitespace-nowrap">
              <Button variant="ghost" onClick={() => setEditing({ id: b.id, name: b.name })}>Edit</Button>
              {canDelete && <Button variant="ghost" onClick={() => remove(b.id, b.name)} disabled={busy}>Delete</Button>}
            </td>
          </tr>
        ))}
      </Table>
      <Modal open={!!editing} title={editing?.id ? 'Edit brand' : 'New brand'} onClose={() => setEditing(null)}>
        {editing && (
          <div className="space-y-4">
            <Field label="Brand name" required>
              <Input autoFocus value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. importer / supplier brand name" />
            </Field>

            {!editing.id && (
              <div className="rounded-fluent-lg border border-fluent-stroke bg-fluent-bgSubtle p-3 space-y-3">
                <label className="flex items-center gap-2 cursor-pointer text-sm font-semibold text-fluent-text">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-fluent-strokeStrong text-avocado-600 focus:ring-avocado-500"
                    checked={editing.hasOpeningStock ?? false}
                    onChange={(e) =>
                      setEditing({
                        ...editing,
                        hasOpeningStock: e.target.checked,
                        branchId: editing.branchId || masters.branches[0]?.id || '',
                        storageId:
                          editing.storageId ||
                          (masters.branches[0]
                            ? masters.storageLocations.find((s) => s.branch_id === masters.branches[0].id)?.id
                            : ''),
                        openingLines:
                          editing.openingLines && editing.openingLines.length > 0
                            ? editing.openingLines
                            : [{ key: Date.now(), countCode: '20', packType: 'BOX_4KG', packQty: '' }],
                      })
                    }
                  />
                  <span>Do you have existing stock to record as opening stock?</span>
                </label>

                {editing.hasOpeningStock && (
                  <div className="space-y-3 pt-2 border-t border-fluent-stroke text-xs">
                    <Field label="Opening Container / Batch ID (optional)" hint="Defaults to OPENING-[BRAND]">
                      <Input
                        placeholder={`OPENING-${editing.name ? editing.name.toUpperCase() : 'STOCK'}`}
                        value={editing.containerCode ?? ''}
                        onChange={(e) => setEditing({ ...editing, containerCode: e.target.value })}
                      />
                    </Field>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Branch" required>
                        <Select
                          value={editing.branchId ?? ''}
                          onChange={(e) => {
                            const bId = Number(e.target.value)
                            const sId = masters.storageLocations.find((s) => s.branch_id === bId)?.id ?? ''
                            setEditing({ ...editing, branchId: bId, storageId: sId })
                          }}
                        >
                          {masters.branches.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name} ({b.code})
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field label="Storage Location" required>
                        <Select
                          value={editing.storageId ?? ''}
                          onChange={(e) => setEditing({ ...editing, storageId: Number(e.target.value) })}
                        >
                          {masters.storageLocations
                            .filter((s) => !editing.branchId || s.branch_id === editing.branchId)
                            .map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                        </Select>
                      </Field>
                    </div>
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wide text-fluent-textSecondary">Opening Stock Items</span>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            setEditing({
                              ...editing,
                              openingLines: [
                                ...(editing.openingLines ?? []),
                                { key: Date.now(), countCode: '20', packType: 'BOX_4KG', packQty: '' },
                              ],
                            })
                          }
                        >
                          ＋ Add line
                        </Button>
                      </div>
                      {(editing.openingLines ?? []).length === 0 && (
                        <p className="text-xs text-fluent-textTertiary">Add at least one item line.</p>
                      )}
                      {(editing.openingLines ?? []).map((line, idx) => (
                        <div key={line.key} className="grid grid-cols-12 items-center gap-1.5">
                          <div className="col-span-3">
                            <Select
                              value={line.countCode}
                              onChange={(e) =>
                                setEditing({
                                  ...editing,
                                  openingLines: editing.openingLines?.map((l) =>
                                    l.key === line.key ? { ...l, countCode: e.target.value } : l
                                  ),
                                })
                              }
                            >
                              {masters.counts.map((c) => (
                                <option key={c.code} value={c.code}>
                                  {c.code}
                                </option>
                              ))}
                            </Select>
                          </div>
                          <div className="col-span-5">
                            <Select
                              value={line.packType}
                              onChange={(e) =>
                                setEditing({
                                  ...editing,
                                  openingLines: editing.openingLines?.map((l) =>
                                    l.key === line.key ? { ...l, packType: e.target.value as PackType } : l
                                  ),
                                })
                              }
                            >
                              <option value="BOX_4KG">4 kg Box</option>
                              <option value="CRATE_10KG">10 kg Crate</option>
                              <option value="LOOSE_KG">Loose (pcs)</option>
                            </Select>
                          </div>
                          <div className="col-span-3">
                            <Input
                              type="number"
                              min="1"
                              placeholder="Qty"
                              value={line.packQty}
                              onChange={(e) =>
                                setEditing({
                                  ...editing,
                                  openingLines: editing.openingLines?.map((l) =>
                                    l.key === line.key ? { ...l, packQty: e.target.value } : l
                                  ),
                                })
                              }
                            />
                          </div>
                          <div className="col-span-1 text-right">
                            {(editing.openingLines ?? []).length > 1 && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  setEditing({
                                    ...editing,
                                    openingLines: (editing.openingLines ?? []).filter((l) => l.key !== line.key),
                                  })
                                }
                              >
                                ✕
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
              <Button onClick={save} disabled={busy}>Save</Button>
            </div>
          </div>
        )}
      </Modal>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

function BranchesTab({ masters, onSaved, canDelete }: { masters: MasterData; onSaved: () => void; canDelete: boolean }) {
  const { busy, run } = useAsyncAction()
  const [editing, setEditing] = useState<{ id?: number; name: string; code: string } | null>(null)

  async function save() {
    if (!editing?.name.trim() || !editing.code.trim()) return
    await run(async () => {
      await call(window.api.branches.upsert({ id: editing.id, name: editing.name.trim(), code: editing.code.trim().toUpperCase() }))
      setEditing(null)
      onSaved()
    }, 'Branch saved.')
  }

  async function remove(id: number, name: string) {
    if (!confirm(`Delete branch "${name}"?`)) return
    await run(async () => {
      await call(window.api.branches.remove(id))
      onSaved()
    }, 'Branch deleted.')
  }

  return (
    <Card title="Branches" actions={<Button variant="secondary" onClick={() => setEditing({ name: '', code: '' })}>＋ New branch</Button>}>
      <Table headers={['Code', 'Name', '']}>
        {masters.branches.map((b) => (
          <tr key={b.id} className="hover:bg-slate-50">
            <td className="px-3 py-2 font-mono text-xs font-bold">{b.code}</td>
            <td className="px-3 py-2 font-semibold">{b.name}</td>
            <td className="px-3 py-2 text-right whitespace-nowrap">
              <Button variant="ghost" onClick={() => setEditing({ id: b.id, name: b.name, code: b.code })}>Edit</Button>
              {canDelete && <Button variant="ghost" onClick={() => remove(b.id, b.name)} disabled={busy}>Delete</Button>}
            </td>
          </tr>
        ))}
      </Table>
      <Modal open={!!editing} title={editing?.id ? 'Edit branch' : 'New branch'} onClose={() => setEditing(null)}>
        {editing && (
          <div className="space-y-4">
            <Field label="Name" required>
              <Input autoFocus value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. Pune" />
            </Field>
            <Field label="Code" required>
              <Input value={editing.code} onChange={(e) => setEditing({ ...editing, code: e.target.value })} placeholder="e.g. PNQ" maxLength={6} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
              <Button onClick={save} disabled={busy}>Save</Button>
            </div>
          </div>
        )}
      </Modal>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Storage locations
// ---------------------------------------------------------------------------

function StorageTab({ masters, onSaved, canDelete }: { masters: MasterData; onSaved: () => void; canDelete: boolean }) {
  const { busy, run } = useAsyncAction()
  const [editing, setEditing] = useState<{ id?: number; branch_id: number; name: string; type: StorageType } | null>(null)

  async function save() {
    if (!editing?.name.trim()) return
    await run(async () => {
      await call(window.api.storage.upsert({ id: editing.id, name: editing.name.trim(), type: editing.type, branch_id: editing.branch_id }))
      setEditing(null)
      onSaved()
    }, 'Storage location saved.')
  }

  async function remove(id: number) {
    if (!confirm('Delete this storage location?')) return
    await run(async () => {
      await call(window.api.storage.remove(id))
      onSaved()
    }, 'Storage location deleted.')
  }

  return (
    <Card
      title="Storage locations (cold storage / warehouse)"
      actions={
        <Button
          variant="secondary"
          disabled={!masters.branches.length}
          onClick={() => setEditing({ branch_id: masters.branches[0]?.id ?? 0, name: '', type: 'COLD_STORAGE' })}
        >
          ＋ New location
        </Button>
      }
    >
      <Table headers={['Branch', 'Location', 'Type', '']}>
        {masters.storageLocations.map((s) => {
          const b = masters.branches.find((x) => x.id === s.branch_id)
          return (
            <tr key={s.id} className="hover:bg-slate-50">
              <td className="px-3 py-2">{b ? `${b.name} (${b.code})` : '—'}</td>
              <td className="px-3 py-2 font-semibold">{s.name}</td>
              <td className="px-3 py-2">
                <Badge tone={s.type === 'COLD_STORAGE' ? 'blue' : 'neutral'}>
                  {s.type === 'COLD_STORAGE' ? '❄ Cold Storage' : '🏬 Warehouse'}
                </Badge>
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                <Button variant="ghost" onClick={() => setEditing({ id: s.id, branch_id: s.branch_id, name: s.name, type: s.type })}>Edit</Button>
                {canDelete && <Button variant="ghost" onClick={() => remove(s.id)} disabled={busy}>Delete</Button>}
              </td>
            </tr>
          )
        })}
      </Table>
      <Modal open={!!editing} title={editing?.id ? 'Edit storage location' : 'New storage location'} onClose={() => setEditing(null)}>
        {editing && (
          <div className="space-y-4">
            <Field label="Branch" required>
              <Select value={editing.branch_id} onChange={(e) => setEditing({ ...editing, branch_id: Number(e.target.value) })}>
                {masters.branches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
              </Select>
            </Field>
            <Field label="Name" required>
              <Input autoFocus value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. Mumbai BKC Cold Store" />
            </Field>
            <Field label="Type" required>
              <Select value={editing.type} onChange={(e) => setEditing({ ...editing, type: e.target.value as StorageType })}>
                <option value="COLD_STORAGE">Cold Storage</option>
                <option value="WAREHOUSE">Warehouse</option>
              </Select>
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
              <Button onClick={save} disabled={busy}>Save</Button>
            </div>
          </div>
        )}
      </Modal>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Parties
// ---------------------------------------------------------------------------

function PartiesTab({ masters, onSaved, canDelete }: { masters: MasterData; onSaved: () => void; canDelete: boolean }) {
  const { busy, run } = useAsyncAction()
  const [importRows, setImportRows] = useState<PartyImportRow[]>([])
  const [importFileName, setImportFileName] = useState('')
  const [importError, setImportError] = useState('')
  const [importResult, setImportResult] = useState<PartyImportResult | null>(null)
  const [readingImport, setReadingImport] = useState(false)
  const [editing, setEditing] = useState<{
    id?: number
    name: string
    channel: Channel
    default_branch_id: number | ''
    branch_ids: number[]
  } | null>(null)

  async function save() {
    if (!editing?.name.trim()) return
    await run(async () => {
      await call(
        window.api.parties.upsert({
          id: editing.id,
          name: editing.name.trim(),
          channel: editing.channel,
          default_branch_id: editing.default_branch_id || null,
          branch_ids: editing.branch_ids,
        }),
      )
      setEditing(null)
      onSaved()
    }, 'Party saved.')
  }

  async function remove(id: number, name: string) {
    if (!confirm(`Delete party "${name}"?`)) return
    await run(async () => {
      await call(window.api.parties.remove(id))
      onSaved()
    }, 'Party deleted.')
  }

  const channelTone = { MT: 'blue', GT: 'green', TWO_NO: 'amber' } as const

  function downloadTemplate() {
    const sheet = XLSX.utils.aoa_to_sheet([['Party Name', 'Channel', 'Branch']])
    sheet['!cols'] = [{ wch: 36 }, { wch: 16 }, { wch: 20 }]
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, sheet, 'Parties')
    XLSX.writeFile(workbook, 'party-import-template.xlsx')
  }

  async function readImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return

    setReadingImport(true)
    setImportFileName(file.name)
    setImportRows([])
    setImportError('')
    setImportResult(null)
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' })
      const firstSheet = workbook.SheetNames[0]
      if (!firstSheet) throw new Error('The selected file does not contain a worksheet.')
      const matrix = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[firstSheet], {
        header: 1,
        defval: '',
        raw: false,
      })
      const headers = (matrix[0] ?? []).map((cell) =>
        String(cell ?? '').replace(/^\uFEFF/, '').trim().toLowerCase(),
      )
      const columns = {
        name: headers.indexOf('party name'),
        channel: headers.indexOf('channel'),
        branch: headers.indexOf('branch'),
      }
      const missingHeaders = [
        columns.name < 0 ? 'Party Name' : '',
        columns.channel < 0 ? 'Channel' : '',
        columns.branch < 0 ? 'Branch' : '',
      ].filter(Boolean)
      if (missingHeaders.length) {
        throw new Error(`Missing required column(s): ${missingHeaders.join(', ')}.`)
      }

      const branchCodes = new Map(masters.branches.map((branch) => [branch.code.trim().toUpperCase(), branch.code]))
      const channelAliases: Record<string, Channel> = {
        GT: 'GT',
        MT: 'MT',
        '2NO': 'TWO_NO',
        TWO_NO: 'TWO_NO',
      }
      const rows: PartyImportRow[] = []
      const errors: string[] = []
      for (let index = 1; index < matrix.length; index++) {
        const cells = matrix[index] ?? []
        if (!cells.some((cell) => String(cell ?? '').trim())) continue
        const rowNumber = index + 1
        const name = String(cells[columns.name] ?? '').trim()
        const rawChannel = String(cells[columns.channel] ?? '').trim().toUpperCase()
        const channel = channelAliases[rawChannel]
        const enteredBranch = String(cells[columns.branch] ?? '').trim().toUpperCase()
        const branchCode = enteredBranch ? branchCodes.get(enteredBranch) : ''

        if (!name) errors.push(`Row ${rowNumber}: Party Name is required.`)
        if (name.length > 200) errors.push(`Row ${rowNumber}: Party Name must be 200 characters or fewer.`)
        if (!channel) errors.push(`Row ${rowNumber}: Channel must be GT, MT, or 2NO.`)
        if (enteredBranch && !branchCode) errors.push(`Row ${rowNumber}: Branch code "${enteredBranch}" was not found.`)
        if (name && name.length <= 200 && channel && (!enteredBranch || branchCode)) {
          rows.push({ row_number: rowNumber, name, channel, branch_code: branchCode ?? '' })
        }
      }

      if (errors.length) {
        setImportError(`${errors.slice(0, 12).join(' ')}${errors.length > 12 ? ` (+${errors.length - 12} more)` : ''}`)
      } else if (!rows.length) {
        setImportError('No party rows found. Add data below the template header and try again.')
      } else {
        setImportRows(rows)
      }
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error))
    } finally {
      setReadingImport(false)
    }
  }

  async function importParties() {
    const rows = importRows
    await run(async () => {
      const result = await call(window.api.parties.import(rows))
      setImportResult(result)
      setImportRows([])
      onSaved()
    }, 'Party import complete. Review the summary below.')
  }

  return (
    <Card
      title="Parties"
      actions={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={downloadTemplate}>Download template</Button>
          <label className={`cursor-pointer rounded-lg border border-avocado-300 bg-white px-3 py-2 text-sm font-semibold text-avocado-700 hover:bg-avocado-50 ${readingImport || busy ? 'pointer-events-none opacity-50' : ''}`}>
            {readingImport ? 'Reading…' : 'Import file'}
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              className="sr-only"
              disabled={readingImport || busy}
              onChange={(event) => void readImportFile(event)}
            />
          </label>
          <Button variant="secondary" onClick={() => setEditing({ name: '', channel: 'GT', default_branch_id: '', branch_ids: [] })}>＋ New party</Button>
        </div>
      }
    >
      <div className="mb-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
        Import an Excel or CSV sheet with <b>Party Name</b>, <b>Channel</b>, and <b>Branch</b> columns.
        Use GT, MT, or 2NO for Channel and the Branch Code shown in Branches; leave Branch blank when no default is needed.
        Existing or repeated party names are skipped and reported.
      </div>
      {(importFileName || importResult) && (
        <div className={`mb-3 rounded-lg p-3 text-sm ${importError ? 'bg-red-50 text-red-800' : 'bg-emerald-50 text-emerald-800'}`}>
          {importFileName && <p className="font-semibold">{importFileName}</p>}
          {importError && <p>{importError}</p>}
          {importRows.length > 0 && (
            <div className="mt-2 flex items-center justify-between gap-3">
              <span>{importRows.length.toLocaleString()} valid party rows ready to import.</span>
              <Button onClick={() => void importParties()} disabled={busy}>Import {importRows.length.toLocaleString()} parties</Button>
            </div>
          )}
          {importResult && (
            <p>
              Imported {importResult.imported.toLocaleString()} parties; skipped {importResult.skipped_duplicates.toLocaleString()} duplicates
              {importResult.duplicate_names.length > 0 && ` (${importResult.duplicate_names.join(', ')}${importResult.skipped_duplicates > importResult.duplicate_names.length ? ', …' : ''})`}.
            </p>
          )}
        </div>
      )}
      <Table headers={['Party', 'Channel', 'Default branch', 'Last used branch', '']}>
        {masters.parties.map((p) => (
          <tr key={p.id} className="hover:bg-slate-50">
            <td className="px-3 py-2 font-semibold">{p.name}</td>
            <td className="px-3 py-2"><Badge tone={channelTone[p.channel]}>{CHANNEL_LABELS[p.channel]}</Badge></td>
            <td className="px-3 py-2 text-xs">{p.default_branch_name ?? '—'}</td>
            <td className="px-3 py-2 text-xs">{p.last_branch_name ?? '—'}</td>
            <td className="px-3 py-2 text-right whitespace-nowrap">
              <Button
                variant="ghost"
                onClick={() =>
                  setEditing({
                    id: p.id,
                    name: p.name,
                    channel: p.channel,
                    default_branch_id: p.default_branch_id ?? '',
                    branch_ids: p.branch_ids ?? [],
                  })
                }
              >
                Edit
              </Button>
              {canDelete && <Button variant="ghost" onClick={() => remove(p.id, p.name)} disabled={busy}>Delete</Button>}
            </td>
          </tr>
        ))}
      </Table>
      {masters.parties.length === 0 && <EmptyNote text="No parties yet. Add MT / GT / 2 No. market buyers here." />}
      <Modal open={!!editing} title={editing?.id ? 'Edit party' : 'New party'} onClose={() => setEditing(null)}>
        {editing && (
          <div className="space-y-4">
            <Field label="Party name" required>
              <Input autoFocus value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. BigBasket (MT)" />
            </Field>
            <Field label="Channel" required hint="Drives the sales type recorded for this party.">
              <Select value={editing.channel} onChange={(e) => setEditing({ ...editing, channel: e.target.value as Channel })}>
                <option value="GT">General Trade</option>
                <option value="MT">Modern Trade</option>
                <option value="TWO_NO">2 No. Market</option>
              </Select>
            </Field>
            <Field label="Default branch" hint="Used to auto-fill the branch on sales/PO screens.">
              <Select value={editing.default_branch_id} onChange={(e) => setEditing({ ...editing, default_branch_id: e.target.value ? Number(e.target.value) : '' })}>
                <option value="">— none —</option>
                {masters.branches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
              </Select>
            </Field>
            <Field label="Branches" hint="Modern Trade parties can operate at multiple branches — tick all that apply.">
              <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
                {masters.branches.map((b) => {
                  const checked = (editing.branch_ids ?? []).includes(b.id)
                  return (
                    <label key={b.id} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const next = new Set(editing.branch_ids ?? [])
                          if (e.target.checked) next.add(b.id)
                          else next.delete(b.id)
                          setEditing({ ...editing, branch_ids: [...next] })
                        }}
                        className="size-4 accent-avocado-600"
                      />
                      {b.name} ({b.code})
                    </label>
                  )
                })}
              </div>
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
              <Button onClick={save} disabled={busy}>Save</Button>
            </div>
          </div>
        )}
      </Modal>
    </Card>
  )
}

function EmptyNote({ text }: { text: string }) {
  return <p className="mt-2 text-xs text-slate-500">{text}</p>
}

// ---------------------------------------------------------------------------
// Count sizes
// ---------------------------------------------------------------------------

function CountsTab({ masters, onSaved, canDelete }: { masters: MasterData; onSaved: () => void; canDelete: boolean }) {
  const toast = useToast()
  const { busy, run } = useAsyncAction()
  const [code, setCode] = useState('')

  async function add() {
    if (!code.trim()) return
    await run(async () => {
      await call(window.api.counts.add(code.trim()))
      setCode('')
      onSaved()
    }, `Count ${code.trim()} added.`)
  }

  async function remove(code: string) {
    if (!confirm(`Remove count size "${code}"?`)) return
    await run(async () => {
      await call(window.api.counts.remove(code))
      onSaved()
    }, `Count ${code} removed.`)
  }

  return (
    <Card title="Count sizes (10–38 + MIX, fully configurable)">
      <div className="flex flex-wrap gap-2">
        {masters.counts.map((c) => (
          <span
            key={c.code}
            className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm font-semibold ${
              c.is_mix
                ? 'border-amber-300 bg-amber-50 text-amber-800'
                : 'border-avocado-300 bg-avocado-50 text-avocado-900'
            }`}
          >
            {c.is_mix ? 'MIX — unlabelled returns' : `Count ${c.code}`}
            {!c.is_mix && canDelete && (
              <button className="text-slate-400 hover:text-red-600" onClick={() => remove(c.code)} disabled={busy} title="Remove">
                ✕
              </button>
            )}
          </span>
        ))}
      </div>
      <div className="mt-4 flex items-end gap-2">
        <Field label="Add custom count" className="w-40">
          <Input
            type="number" min="1" max="999" placeholder="e.g. 40"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && add()}
          />
        </Field>
        <Button onClick={() => (code.trim() ? add() : toast('error', 'Enter a count number.'))} disabled={busy}>
          Add
        </Button>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Piece math: 4 kg box = count pcs · 10 kg crate = count × 2.5 pcs. Custom counts (1–999) supported;
        counts already used in stock/history cannot be removed.
      </p>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Backups & health
// ---------------------------------------------------------------------------

function BackupsTab() {
  const toast = useToast()
  const { busy, run } = useAsyncAction()
  const { data: backups, refresh } = useReload<BackupInfo[]>(() => call(window.api.backups.list()), [])
  const { data: info } = useReload<{ db_path: string }>(() => call(window.api.app.info()), [])
  const [reconcile, setReconcile] = useState<ReconcileResult | null>(null)

  async function backupNow() {
    await run(async () => {
      await call(window.api.backups.create('manual'))
      refresh()
    }, 'Backup created.')
  }

  async function checkReconcile() {
    const r = await call(window.api.reconcile.run())
    setReconcile(r)
    toast(r.ok ? 'success' : 'error', r.ok ? 'Ledger and balances are fully reconciled ✔' : `Mismatch on ${r.mismatches.length} container/count keys!`)
  }

  return (
    <div className="space-y-4">
      <Card
        title="Automatic & manual backups"
        actions={<Button onClick={backupNow} disabled={busy}>{busy ? 'Backing up…' : '⬇ Backup now'}</Button>}
      >
        <p className="text-xs text-slate-600">
          A timestamped snapshot is taken automatically before every import, transfer, PO, sale and wastage;
          the latest {Math.min(backups?.length ?? 0, 30)} are kept in the backups folder next to the database.
        </p>
        <div className="mt-2 rounded-lg bg-slate-50 px-3 py-2 font-mono text-xs text-slate-600">
          DB: {info?.db_path ?? '…'}
        </div>
        <div className="mt-3">
          <Table headers={['Backup', 'Size', 'Created']}>
            {(backups ?? []).slice(0, 15).map((b) => (
              <tr key={b.name} className="hover:bg-slate-50">
                <td className="px-3 py-2 font-mono text-xs">{b.name}</td>
                <td className="px-3 py-2 text-xs">{(b.size_bytes / 1024).toFixed(0)} KB</td>
                <td className="px-3 py-2 text-xs text-slate-500">{new Date(b.created_at).toLocaleString()}</td>
              </tr>
            ))}
          </Table>
          {!backups?.length && <EmptyNote text="No backups yet — one is created automatically with your first transaction." />}
        </div>
      </Card>

      <Card title="Integrity check" actions={<Button variant="secondary" onClick={checkReconcile}>Run reconciliation</Button>}>
        <p className="text-xs text-slate-600">
          Verifies that the append-only movement ledger exactly matches the materialized inventory balances.
        </p>
        {reconcile && (
          <div className={`mt-3 rounded-lg px-4 py-3 text-sm font-semibold ${reconcile.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>
            {reconcile.ok
              ? '✔ All container/count keys reconcile: Σ movements = inventory pcs.'
              : `✖ ${reconcile.mismatches.length} mismatches found.`}
          </div>
        )}
        {reconcile && !reconcile.ok && (
          <Table headers={['Container', 'Count', 'Ledger Σ', 'Inventory']}>
            {reconcile.mismatches.map((m, i) => (
              <tr key={i}>
                <td className="px-3 py-2 font-mono text-xs">{m.container_code}</td>
                <td className="px-3 py-2">{m.count_code}</td>
                <td className="px-3 py-2">{m.movement_sum}</td>
                <td className="px-3 py-2">{m.inventory_pcs}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  )
}
