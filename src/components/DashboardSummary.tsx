// ============================================================================
// Summary Dashboard: multi-facet filters, brand rollups, today's summary,
// quick actions, and 1-click .xlsx export.
// ============================================================================

import { useMemo, useState, useEffect } from 'react'
import { httpClient } from '../services/httpClient'
import {
  Badge, Button, Card, EmptyState, Field, Input, Modal, Select, StatCard, Table, useReload, useToast,
} from './ui'
import type { MasterData } from '../services/ledgerService'
import { MOVEMENT_LABELS, storageForBranch } from '../services/ledgerService'
import { fmtDec, fmtPcs, piecesTo10kgCrates, piecesTo4kgBoxes } from '../services/conversions'
import {
  exportBrandCountWorkbook, exportPartyDateWorkbook, exportWorkbook,
} from '../services/excelExport'
import type {
  Brand, Channel, Container, DashboardData, InventoryRow, MtPurchaseOrder, StockFilters, StockMovement,
} from '../types/api'

export type DashboardNavTarget = 'import' | 'sales' | 'transfer' | 'po'

export default function DashboardSummary({
  masters,
  onNavigate,
}: {
  masters: MasterData
  onNavigate?: (tab: DashboardNavTarget) => void
}) {
  const toast = useToast()
  const [filters, setFilters] = useState<StockFilters>({})
  const [view, setView] = useState<'stock' | 'movements' | 'pos'>('stock')
  const [filtersCollapsed, setFiltersCollapsed] = useState(true)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportMode, setExportMode] = useState<'current' | 'brand' | 'party'>('current')
  const [exportBrandId, setExportBrandId] = useState<number | ''>('')
  const [exportPartyId, setExportPartyId] = useState<number | ''>('')
  const [exportDateFrom, setExportDateFrom] = useState('')
  const [exportDateTo, setExportDateTo] = useState('')
  const [exportBusy, setExportBusy] = useState(false)
  const [todaySummary, setTodaySummary] = useState<{
    imports: number; sales: number; wastage: number; transfers: number
  } | null>(null)

  const set = (patch: Partial<StockFilters>) => setFilters((f) => ({ ...f, ...patch }))

  const { data: containersData } = useReload<Container[]>(
    () => httpClient.containers.list().then(r => r.data),
    [],
  )
  const containers = containersData ?? []

  const { data: dash } = useReload<DashboardData>(
    () => httpClient.dashboard.get(filters).then(r => r.data),
    [JSON.stringify(filters)],
  )
  const { data: stock } = useReload<InventoryRow[]>(
    () => httpClient.stock.inventory({ ...filters, include_zero: false }).then(r => r.data),
    [JSON.stringify(filters)],
  )
  const { data: movements } = useReload<StockMovement[]>(
    () => httpClient.movements.list(filters).then(r => r.data),
    [JSON.stringify(filters)],
  )
  const { data: pos } = useReload<MtPurchaseOrder[]>(
    () => httpClient.po.list(filters).then(r => r.data),
    [JSON.stringify(filters)],
  )

  // Fetch today's summary (unfiltered)
  useEffect(() => {
    const today = new Date().toISOString().slice(0, 10)
    httpClient.movements.list({ date_from: today, date_to: today }).then(r => {
      const movs = r.data
      const imports = movs.filter((m: any) => m.movement_type === 'IMPORT').reduce((s: number, m: any) => s + m.delta_pcs, 0)
      const sales = movs.filter((m: any) => m.movement_type.startsWith('SALE_')).reduce((s: number, m: any) => s + Math.abs(m.delta_pcs), 0)
      const wastage = movs.filter((m: any) => m.movement_type === 'WASTAGE').reduce((s: number, m: any) => s + Math.abs(m.delta_pcs), 0)
      const transfers = movs.filter((m: any) => m.movement_type === 'TRANSFER_OUT').reduce((s: number, m: any) => s + Math.abs(m.delta_pcs), 0)
      setTodaySummary({ imports, sales, wastage, transfers })
    })
  }, [])

  const storages = useMemo(
    () => storageForBranch(masters, filters.branch_id ?? null),
    [masters, filters.branch_id],
  )

  const brandRows: Array<Brand & { containers?: number }> = masters.brands

  async function exportCurrentView() {
    exportWorkbook({
      title: view === 'movements' ? 'stock-movements' : view === 'pos' ? 'mt-pos' : 'stock-summary',
      inventory: view === 'stock' ? stock ?? [] : undefined,
      movements: view === 'movements' ? movements ?? [] : undefined,
      pos: view === 'pos' ? pos ?? [] : undefined,
    })
    toast('success', 'Excel export written to your Downloads folder.')
  }

  async function doExport() {
    if (filters.container_id) {
      try {
        const container = containers.find((item) => item.id === filters.container_id)
        if (!container) throw new Error('The selected container could not be found.')
        const [inventoryResponse, movementResponse] = await Promise.all([
          httpClient.stock.inventory({ container_id: container.id, include_zero: true }),
          httpClient.movements.list({ container_id: container.id, limit: -1 }),
        ])
        exportWorkbook({
          title: `container-report-${container.container_code}`,
          containerReport: {
            containerCode: container.container_code,
            brandName: container.brand_name ?? '',
            arrivalDate: container.arrival_date,
            notes: container.notes,
            inventory: inventoryResponse.data,
            movements: movementResponse.data,
          },
        })
        toast('success', `Full container report for "${container.container_code}" written to your Downloads folder.`)
      } catch (err) {
        toast('error', err instanceof Error ? err.message : String(err))
      }
      return
    }
    setExportOpen(true)
  }

  async function runExport() {
    if (exportMode === 'brand' && !exportBrandId) {
      toast('error', 'Select a brand for the count-wise report.')
      return
    }
    if (exportMode === 'party' && !exportPartyId) {
      toast('error', 'Select a party for the date-wise report.')
      return
    }
    if (exportDateFrom && exportDateTo && exportDateFrom > exportDateTo) {
      toast('error', 'The from date must be on or before the to date.')
      return
    }

    setExportBusy(true)
    try {
      if (exportMode === 'current') {
        await exportCurrentView()
        setExportOpen(false)
        return
      }
      const dates = {
        ...(exportDateFrom ? { date_from: exportDateFrom } : {}),
        ...(exportDateTo ? { date_to: exportDateTo } : {}),
        limit: -1,
      }
      if (exportMode === 'brand') {
        const brand = masters.brands.find((item) => item.id === exportBrandId)
        if (!brand) throw new Error('The selected brand could not be found.')
        const [movementResponse, inventoryResponse] = await Promise.all([
          httpClient.movements.list({ ...dates, brand_id: brand.id }),
          httpClient.stock.inventory({ brand_id: brand.id, include_zero: true }),
        ])
        exportBrandCountWorkbook(`brand-report-${brand.name}`, brand, movementResponse.data, inventoryResponse.data)
        toast('success', `Count-wise report for "${brand.name}" written to your Downloads folder.`)
      } else {
        const party = masters.parties.find((item) => item.id === exportPartyId)
        if (!party) throw new Error('The selected party could not be found.')
        const movementResponse = await httpClient.movements.list({ ...dates, party_id: party.id })
        exportPartyDateWorkbook(`party-report-${party.name}`, party, movementResponse.data)
        toast('success', `Date-wise report for "${party.name}" written to your Downloads folder.`)
      }
      setExportOpen(false)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err))
    } finally {
      setExportBusy(false)
    }
  }

  const t = dash?.totals

  return (
    <div className="space-y-4">
      {/* Header with quick actions */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-avocado-950">Summary Dashboard</h2>
          <p className="text-xs text-slate-500">Multi-facet filter + live stock view</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={doExport}>
            ⬇ {filters.container_id ? 'Export container report' : 'Export .xlsx'}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onNavigate?.('import')} disabled={!onNavigate}>🚢 New Import</Button>
          <Button variant="ghost" size="sm" onClick={() => onNavigate?.('sales')} disabled={!onNavigate}>💵 New Sale</Button>
          <Button variant="ghost" size="sm" onClick={() => onNavigate?.('transfer')} disabled={!onNavigate}>🔄 New Transfer</Button>
          <Button variant="ghost" size="sm" onClick={() => onNavigate?.('po')} disabled={!onNavigate}>🛒 New PO</Button>
        </div>
      </div>

      {/* Today's Summary Strip */}
      {todaySummary && (
        <Card className="bg-avocado-50 border-avocado-200" tone="subtle">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-center">
            <div className="p-3">
              <div className="text-2xl font-bold text-emerald-700">{fmtPcs(todaySummary.imports)}</div>
              <div className="text-xs text-slate-500">Imported Today</div>
            </div>
            <div className="p-3">
              <div className="text-2xl font-bold text-blue-700">{fmtPcs(todaySummary.sales)}</div>
              <div className="text-xs text-slate-500">Sold Today</div>
            </div>
            <div className="p-3">
              <div className="text-2xl font-bold text-red-700">{fmtPcs(todaySummary.wastage)}</div>
              <div className="text-xs text-slate-500">Wastage Today</div>
            </div>
            <div className="p-3">
              <div className="text-2xl font-bold text-amber-700">{fmtPcs(todaySummary.transfers)}</div>
              <div className="text-xs text-slate-500">Transferred Today</div>
            </div>
          </div>
        </Card>
      )}

      {/* Collapsible Filter Bar */}
      <Card>
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-semibold text-avocado-950">Filters</h3>
          <Button variant="ghost" size="sm" onClick={() => setFiltersCollapsed(!filtersCollapsed)}>
            {filtersCollapsed ? '▼ Show Filters' : '▲ Hide Filters'}
          </Button>
        </div>

        {!filtersCollapsed && (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
            <Field label="Brand">
              <Select value={filters.brand_id ?? ''} onChange={(e) => set({ brand_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">All</option>
                {brandRows.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </Select>
            </Field>
            <Field label="Container">
              <Select value={filters.container_id ?? ''} onChange={(e) => set({ container_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">All</option>
                {containers.map((c) => (
                  <option key={c.id} value={c.id}>{c.container_code} · {c.brand_name ?? ''}</option>
                ))}
              </Select>
            </Field>
            <Field label="Branch">
              <Select value={filters.branch_id ?? ''} onChange={(e) => set({ branch_id: e.target.value ? Number(e.target.value) : null, storage_location_id: null })}>
                <option value="">All</option>
                {masters.branches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
              </Select>
            </Field>
            <Field label="Storage">
              <Select value={filters.storage_location_id ?? ''} onChange={(e) => set({ storage_location_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">All</option>
                {storages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label="Count code">
              <Select value={filters.count_code ?? ''} onChange={(e) => set({ count_code: e.target.value || null })}>
                <option value="">All</option>
                {masters.counts.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
              </Select>
            </Field>
            <Field label="Party">
              <Select value={filters.party_id ?? ''} onChange={(e) => set({ party_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">All</option>
                {masters.parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </Field>
            <Field label="Channel">
              <Select value={filters.channel ?? ''} onChange={(e) => set({ channel: (e.target.value || null) as Channel | null })}>
                <option value="">All</option>
                <option value="MT">Modern Trade</option>
                <option value="GT">General Trade</option>
                <option value="TWO_NO">2 No. Market</option>
              </Select>
            </Field>
            <Field label="Movement type">
              <Select
                value={filters.movement_type ?? ''}
                onChange={(e) => set({ movement_type: (e.target.value || '') as StockFilters['movement_type'] })}
              >
                <option value="">All</option>
                {Object.entries(MOVEMENT_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
            <Field label="From date">
              <Input type="date" value={filters.date_from ?? ''} onChange={(e) => set({ date_from: e.target.value || null })} />
            </Field>
            <Field label="To date">
              <Input type="date" value={filters.date_to ?? ''} onChange={(e) => set({ date_to: e.target.value || null })} />
            </Field>
            <Field label="Search" className="col-span-2">
              <Input placeholder="Container / brand / party…" value={filters.search ?? ''} onChange={(e) => set({ search: e.target.value || null })} />
            </Field>
          </div>
        )}

        <div className="mt-3 flex justify-end">
          <Button variant="ghost" onClick={() => setFilters({})}>Clear filters</Button>
        </div>
      </Card>

      <Modal open={exportOpen} title="Export Excel report" onClose={() => setExportOpen(false)}>
        <div className="space-y-4">
          <Field label="Report type">
            <Select value={exportMode} onChange={(e) => setExportMode(e.target.value as typeof exportMode)}>
              <option value="current">Current filtered dashboard view</option>
              <option value="brand">Brand report — count-wise stock & movements</option>
              <option value="party">Party report — date-wise boxes & crates</option>
            </Select>
          </Field>
          {exportMode === 'brand' && (
            <>
              <Field label="Brand" required>
                <Select value={exportBrandId} onChange={(e) => setExportBrandId(e.target.value ? Number(e.target.value) : '')}>
                  <option value="">— select brand —</option>
                  {masters.brands.map((brand) => <option key={brand.id} value={brand.id}>{brand.name}</option>)}
                </Select>
              </Field>
              <p className="text-xs text-slate-500">Includes imports, count-wise movement totals, a dated movement ledger and current stock.</p>
            </>
          )}
          {exportMode === 'party' && (
            <>
              <Field label="Party" required>
                <Select value={exportPartyId} onChange={(e) => setExportPartyId(e.target.value ? Number(e.target.value) : '')}>
                  <option value="">— select party —</option>
                  {masters.parties.map((party) => <option key={party.id} value={party.id}>{party.name}</option>)}
                </Select>
              </Field>
              <p className="text-xs text-slate-500">Summarizes outbound quantities by date in boxes, crates and pcs, with a transaction detail sheet.</p>
            </>
          )}
          {exportMode !== 'current' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="From date">
                <Input type="date" value={exportDateFrom} onChange={(e) => setExportDateFrom(e.target.value)} />
              </Field>
              <Field label="To date">
                <Input type="date" value={exportDateTo} onChange={(e) => setExportDateTo(e.target.value)} />
              </Field>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setExportOpen(false)} disabled={exportBusy}>Cancel</Button>
            <Button onClick={() => void runExport()} disabled={exportBusy}>
              {exportBusy ? 'Preparing…' : 'Export workbook'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Totals */}
      {t && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8">
          <StatCard label="Boxes" value={fmtDec(t.total_boxes)} sub="4kg boxes on hand" />
          <StatCard label="Crates" value={fmtDec(t.total_crates)} sub="10kg crates on hand" />
          <StatCard label="MIX stock" value={`${fmtPcs(t.mix_stock_pcs)} pcs`} sub="unlabelled MT returns" tone={t.mix_stock_pcs > 0 ? 'warn' : 'default'} />
          <StatCard label="Received (all imports)" value={fmtPcs(t.total_received_pcs)} />
          <StatCard label="Sold" value={fmtPcs(t.total_sold_pcs)} tone="good" />
          <StatCard label="Wastage" value={fmtPcs(t.total_wastage_pcs)} tone="bad" />
          <StatCard label="QC loss (GRN)" value={fmtPcs(t.total_qc_loss_pcs)} tone="bad" />
          <StatCard label="Open MT POs" value={t.open_pos} sub="awaiting GRN" tone={t.open_pos > 0 ? 'warn' : 'default'} />
        </div>
      )}

      {/* Brand rollup */}
      {dash && dash.by_brand.length > 0 && (
        <Card title="Brand — containers & throughput">
          <Table headers={['Brand', 'Containers received', 'Incoming pcs', 'Sold pcs', 'Waste/QC pcs', 'Balance pcs']}>
            {dash.by_brand.map((b) => (
              <tr key={b.brand} className="hover:bg-slate-50">
                <td className="px-3 py-2 font-semibold">{b.brand}</td>
                <td className="px-3 py-2">{b.containers}</td>
                <td className="px-3 py-2">{fmtPcs(b.received_pcs)}</td>
                <td className="px-3 py-2">{fmtPcs(b.sold_pcs)}</td>
                <td className="px-3 py-2 text-red-700">{fmtPcs(b.wasted_pcs)}</td>
                <td className="px-3 py-2 font-semibold">{fmtPcs(b.stock_pcs)}</td>
              </tr>
            ))}
          </Table>
        </Card>
      )}

      {/* View tabs */}
      <div className="flex items-center gap-2">
        {([
          ['stock', `Stock (${stock?.length ?? 0})`],
          ['movements', `Movements (${movements?.length ?? 0})`],
          ['pos', `POs (${pos?.length ?? 0})`],
        ] as const).map(([v, label]) => (
          <button
            key={v}
            onClick={() => setView(v)}
            className={`rounded-full px-4 py-1.5 text-sm font-semibold ${
              view === v ? 'bg-avocado-600 text-white' : 'bg-white text-avocado-700 border border-avocado-300 hover:bg-avocado-50'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {view === 'stock' && (
        <Card title="Stock summary by location">
          {stock?.length ? (
            <Table headers={['Brand', 'Container', 'Branch', 'Storage', 'Count', 'Pack', 'pcs', '≈ 4kg boxes', '≈ 10kg crates']}>
              {stock.map((r) => (
                <tr key={r.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2">{r.brand_name}</td>
                  <td className="px-3 py-2 font-mono text-xs">{r.container_code}</td>
                  <td className="px-3 py-2">{r.branch_code}</td>
                  <td className="px-3 py-2 text-xs">{r.storage_name}</td>
                  <td className="px-3 py-2">{r.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : r.count_code}</td>
                  <td className="px-3 py-2 text-xs">{r.pack_type}</td>
                  <td className="px-3 py-2 font-semibold">{fmtPcs(r.qty_pcs)}</td>
                  <td className="px-3 py-2 text-slate-500">
                    {r.pack_type === 'BOX_4KG' ? fmtDec(piecesTo4kgBoxes(r.qty_pcs, r.count_code)) : '—'}
                  </td>
                  <td className="px-3 py-2 text-slate-500">
                    {r.pack_type === 'CRATE_10KG' ? fmtDec(piecesTo10kgCrates(r.qty_pcs, r.count_code)) : '—'}
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <EmptyState message="No stock rows match the current filters." />
          )}
        </Card>
      )}

      {view === 'movements' && (
        <Card title="Stock movements (ledger)">
          {movements?.length ? (
            <Table headers={['Date', 'Type', 'Brand', 'Container', 'Party', 'From', 'To', 'Count', 'Δ pcs']}>
              {movements.map((m) => (
                <tr key={m.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2 text-xs">{m.movement_date}</td>
                  <td className="px-3 py-2 text-xs font-medium">{MOVEMENT_LABELS[m.movement_type]}</td>
                  <td className="px-3 py-2">{m.brand_name}</td>
                  <td className="px-3 py-2 font-mono text-xs">{m.container_code}</td>
                  <td className="px-3 py-2 text-xs">{m.party_name ?? '—'}</td>
                  <td className="px-3 py-2 text-xs">{m.from_branch_name ?? '—'}</td>
                  <td className="px-3 py-2 text-xs">{m.to_branch_name ?? '—'}</td>
                  <td className="px-3 py-2">{m.count_code}</td>
                  <td className={`px-3 py-2 font-semibold ${m.delta_pcs > 0 ? 'text-emerald-700' : m.delta_pcs < 0 ? 'text-red-600' : 'text-slate-400'}`}>
                    {m.delta_pcs > 0 ? '+' : ''}{fmtPcs(m.delta_pcs)}
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <EmptyState message="No movements match the current filters." />
          )}
        </Card>
      )}

      {view === 'pos' && (
        <Card title="Modern Trade POs">
          {pos?.length ? (
            <Table headers={['PO #', 'Party', 'Container', 'Count', 'Dispatched', 'Received', 'QC', 'Returned→MIX', 'Status']}>
              {pos.map((po) => (
                <tr key={po.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2 font-mono text-xs">{po.po_number}</td>
                  <td className="px-3 py-2">{po.party_name}</td>
                  <td className="px-3 py-2 font-mono text-xs">{po.container_code}</td>
                  <td className="px-3 py-2">{po.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : po.count_code}</td>
                  <td className="px-3 py-2">{fmtPcs(po.dispatched_pcs)}</td>
                  <td className="px-3 py-2">{fmtPcs(po.received_pcs)}</td>
                  <td className="px-3 py-2 text-red-700">{fmtPcs(po.qc_loss_pcs)}</td>
                  <td className="px-3 py-2 text-amber-700">{fmtPcs(po.returned_pcs)}</td>
                  <td className="px-3 py-2">
                    <Badge tone={po.status === 'DISPATCHED' ? 'blue' : 'green'}>{po.status}</Badge>
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <EmptyState message="No purchase orders recorded yet." />
          )}
        </Card>
      )}

      {/* Branch + count distribution */}
      {dash && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card title="Stock by branch">
            {dash.by_branch.length ? (
              <Table headers={['Branch', 'Stock (pcs)']}>
                {dash.by_branch.map((b) => (
                  <tr key={b.branch}>
                    <td className="px-3 py-2 font-semibold">{b.branch}</td>
                    <td className="px-3 py-2">{fmtPcs(b.stock_pcs)}</td>
                  </tr>
                ))}
              </Table>
            ) : <EmptyState message="No stock." />}
          </Card>
          <Card title="Stock by count size">
            {dash.by_count.length ? (
              <Table headers={['Count', 'pcs']}>
                {dash.by_count.map((c) => (
                  <tr key={c.count_code}>
                    <td className="px-3 py-2">{c.count_code === 'MIX' ? <Badge tone="amber">MIX (unlabelled)</Badge> : c.count_code}</td>
                    <td className="px-3 py-2 font-semibold">{fmtPcs(c.stock_pcs)}</td>
                  </tr>
                ))}
              </Table>
            ) : <EmptyState message="No stock." />}
          </Card>
        </div>
      )}
    </div>
  )
}
