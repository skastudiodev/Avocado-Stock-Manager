import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  Badge, Button, Card, EmptyState, Field, PagerFooter, SearchInput, Select, StatCard, Table, useToast,
} from './ui'
import { httpClient } from '../services/httpClient'
import {
  PACK_TYPE_LABELS, baseUnitLabel, fmtDec, fmtPcs, parseCount, piecesToBaseUnit,
} from '../services/conversions'
import { buildBranchStockReport } from '../services/branchStock'
import { exportBranchStockWorkbook } from '../services/excelExport'
import type { MasterData } from '../services/ledgerService'
import type { InventoryRow } from '../types/inventory'

/** Brands shown per branch before the operator has to open the list. */
const BRAND_PAGE = 8

export default function BranchStockReport({ masters }: { masters: MasterData }) {
  const toast = useToast()
  const [inventory, setInventory] = useState<InventoryRow[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [branchId, setBranchId] = useState<number | ''>('')
  const [brandId, setBrandId] = useState<number | ''>('')
  const [search, setSearch] = useState('')
  const [expandedBranches, setExpandedBranches] = useState<Set<number>>(new Set())
  const [expandedBrands, setExpandedBrands] = useState<Set<string>>(new Set())
  const [showZeroBrands, setShowZeroBrands] = useState(false)
  const [showFilters, setShowFilters] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    httpClient.stock.inventory({ include_zero: false, limit: 100000 })
      .then((response) => {
        if (active) setInventory(response.data)
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [reload])

  const filteredInventory = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    return (inventory ?? []).filter((row) => {
      if (branchId && row.branch_id !== branchId) return false
      if (brandId && row.brand_id !== brandId) return false
      if (!query) return true
      return [
        row.brand_name,
        row.container_code,
        row.branch_name,
        row.branch_code,
        row.storage_name,
        row.count_code,
        row.pack_type,
      ].some((value) => String(value ?? '').toLocaleLowerCase().includes(query))
    })
  }, [inventory, branchId, brandId, search])

  const visibleBranches = useMemo(
    () => (branchId ? masters.branches.filter((branch) => branch.id === branchId) : masters.branches)
      // Branches with no stock stay visible unless the user is searching.
      .filter((branch) => showZeroBrands || !search || branchId || filteredInventory.some((row) => row.branch_id === branch.id)),
    [masters.branches, branchId, filteredInventory, search, showZeroBrands],
  )
  const branchGroups = useMemo(
    () => buildBranchStockReport(filteredInventory, visibleBranches),
    [filteredInventory, visibleBranches],
  )
  const totalPcs = filteredInventory.reduce((sum, row) => sum + row.qty_pcs, 0)
  const totalBoxes = branchGroups.reduce((sum, group) => sum + group.boxBaseQty, 0)
  const totalCrates = branchGroups.reduce((sum, group) => sum + group.crateBaseQty, 0)
  const totalMixPcs = filteredInventory
    .filter((row) => row.count_code === 'MIX')
    .reduce((sum, row) => sum + row.qty_pcs, 0)
  const totalMixPacks = filteredInventory
    .filter((row) => row.pack_type === 'MIX_BOX' || row.pack_type === 'MIX_CRATE')
    .reduce((sum, row) => sum + (row.qty_packs ?? 0), 0)
  const totalBrands = new Set(filteredInventory.map((row) => row.brand_id)).size
  const totalContainers = new Set(filteredInventory.map((row) => row.container_id)).size

  function toggleBranch(id: number) {
    setExpandedBranches((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleBrand(branchId: number, selectedBrandId: number) {
    const key = `${branchId}:${selectedBrandId}`
    setExpandedBrands((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function exportReport() {
    try {
      const title = branchId
        ? `branch-stock-${visibleBranches[0]?.code ?? branchId}`
        : 'branch-stock-all-branches'
      exportBranchStockWorkbook(title, branchGroups)
      toast('success', 'Branch stock workbook written to your Downloads folder.')
    } catch (cause) {
      toast('error', cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <div className="w-full space-y-4">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div>
          <h2 className="text-lg font-bold text-avocado-950">Branch Stock</h2>
          <p className="text-xs text-slate-500">Live on-hand inventory grouped by branch and brand.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="Container, count, branch, storage…"
            className="w-full min-w-[15rem] xl:w-80"
          />
          <Button variant="ghost" onClick={() => setShowFilters((v) => !v)}>
            {showFilters ? '▲ Hide filters' : '▼ Filters'}
          </Button>
          <Button variant="ghost" onClick={() => setReload((value) => value + 1)} disabled={loading}>
            {loading ? 'Refreshing…' : '↻ Refresh'}
          </Button>
          <Button variant="secondary" onClick={exportReport} disabled={loading || !inventory}>
            ⬇ Export stock
          </Button>
        </div>
      </div>

      {showFilters && (
        <Card title="Report filters">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
            <Field label="Branch">
              <Select value={branchId} onChange={(event) => setBranchId(event.target.value ? Number(event.target.value) : '')}>
                <option value="">All branches</option>
                {masters.branches.map((branch) => (
                  <option key={branch.id} value={branch.id}>{branch.name} ({branch.code})</option>
                ))}
              </Select>
            </Field>
            <Field label="Brand">
              <Select value={brandId} onChange={(event) => setBrandId(event.target.value ? Number(event.target.value) : '')}>
                <option value="">All brands</option>
                {masters.brands.map((brand) => (
                  <option key={brand.id} value={brand.id}>{brand.name}</option>
                ))}
              </Select>
            </Field>
            <Field label="Search stock">
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder="Container, count, branch, storage…"
              />
            </Field>
            <Field label="Branches with no stock" hint="Show every branch even when nothing is in stock.">
              <Select value={showZeroBrands ? 'all' : 'stocked'} onChange={(event) => setShowZeroBrands(event.target.value === 'all')}>
                <option value="stocked">Only branches with stock</option>
                <option value="all">All configured branches</option>
              </Select>
            </Field>
          </div>
          <p className="mt-3 text-xs text-slate-500">
            Boxes and crates are the base units the stock is physically held in (MIX box / MIX crate lots count as packs). Pieces remain the combined total.
          </p>
        </Card>
      )}

      {error && (
        <div role="alert" className="rounded-fluent-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          Could not load branch stock: {error}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Boxes" value={fmtDec(totalBoxes)} sub="4kg boxes on hand" />
        <StatCard label="Crates" value={fmtDec(totalCrates)} sub="10kg crates on hand" />
        <StatCard label="On-hand stock" value={`${fmtPcs(totalPcs)} pcs`} />
        <StatCard
          label="MIX stock"
          value={`${fmtPcs(totalMixPcs)} pcs`}
          sub={totalMixPacks ? `${totalMixPacks} boxes/crates` : 'unlabelled MT returns'}
          tone={totalMixPcs > 0 ? 'warn' : 'default'}
        />
        <StatCard label="Brands with stock" value={totalBrands} />
        <StatCard label="Containers with stock" value={totalContainers} />
      </div>

      {loading && <p className="py-8 text-center text-sm text-slate-500">Loading current stock…</p>}

      {!loading && !error && branchGroups.map((group) => {
        const allBrands = expandedBranches.has(group.branch.id)
        const visibleBrands = allBrands ? group.brands : group.brands.slice(0, BRAND_PAGE)
        return (
          <Card
            key={group.branch.id}
            title={`${group.branch.name} (${group.branch.code}) — ${fmtDec(group.boxBaseQty)} boxes · ${fmtDec(group.crateBaseQty)} crates`}
            collapsible
            actions={
              <>
                <Badge tone={group.stockPcs > 0 ? 'green' : 'slate'}>{fmtPcs(group.stockPcs)} pcs</Badge>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setExpandedBranches((current) => {
                    const next = new Set(current)
                    if (next.has(group.branch.id)) next.delete(group.branch.id)
                    else next.add(group.branch.id)
                    return next
                  })}
                >
                  {allBrands ? '▲ Show fewer brands' : `▼ Show all ${group.brands.length} brands`}
                </Button>
              </>
            }
          >
            {group.brands.length ? (
              <>
                <Table headers={['Brand', 'Containers', '4kg boxes (base)', '10kg crates (base)', 'Stock (pcs)', 'Storage']}>
                  {visibleBrands.map((brand) => {
                    const key = `${group.branch.id}:${brand.brandId}`
                    const expanded = expandedBrands.has(key)
                    const storages = [...new Set(brand.rows.map((row) => row.storage_name).filter(Boolean))]
                    return (
                      <Fragment key={key}>
                        <tr className="hover:bg-slate-50">
                          <td className="px-3 py-2">
                            <button
                              type="button"
                              onClick={() => toggleBrand(group.branch.id, brand.brandId)}
                              aria-expanded={expanded}
                              className="font-semibold text-avocado-800 hover:underline"
                            >
                              {expanded ? '▾' : '▸'} {brand.brandName}
                            </button>
                          </td>
                          <td className="px-3 py-2">{brand.containerCount}</td>
                          <td className="px-3 py-2">
                            {brand.boxBaseQty > 0 ? fmtDec(brand.boxBaseQty) : '—'}
                          </td>
                          <td className="px-3 py-2">
                            {brand.crateBaseQty > 0 ? fmtDec(brand.crateBaseQty) : '—'}
                          </td>
                          <td className="px-3 py-2 font-semibold">{fmtPcs(brand.stockPcs)}</td>
                          <td className="cell-wrap px-3 py-2 text-xs text-slate-500">
                            {storages.length ? storages.join(' · ') : '—'}
                          </td>
                        </tr>
                        {expanded && (
                          <tr key={`${key}:details`} className="bg-slate-50">
                            <td colSpan={6} className="p-3">
                              <Table headers={['Container', 'Count', 'Storage', 'Pack type', 'Base balance', 'Balance (pcs)']}>
                                {brand.rows.map((row) => {
                                  const convertiblePack = row.pack_type === 'BOX_4KG' || row.pack_type === 'CRATE_10KG'
                                  const hasCount = parseCount(row.count_code) !== null
                                  const isMixPack = row.pack_type === 'MIX_BOX' || row.pack_type === 'MIX_CRATE'
                                  const baseQty = isMixPack
                                    ? row.qty_packs
                                    : convertiblePack && !hasCount
                                      ? null
                                      : piecesToBaseUnit(row.qty_pcs, row.count_code, row.pack_type)
                                  return (
                                    <tr key={row.id}>
                                      <td className="px-3 py-2 font-mono text-xs">{row.container_code}</td>
                                      <td className="px-3 py-2">
                                        {row.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : row.count_code}
                                      </td>
                                      <td className="px-3 py-2 text-xs">{row.storage_name}</td>
                                      <td className="px-3 py-2 text-xs">{PACK_TYPE_LABELS[row.pack_type] ?? row.pack_type}</td>
                                      <td className="px-3 py-2 text-xs">
                                        {baseQty === null ? '—' : `${fmtDec(baseQty)} ${baseUnitLabel(row.pack_type)}`}
                                      </td>
                                      <td className="px-3 py-2 font-semibold">{fmtPcs(row.qty_pcs)}</td>
                                    </tr>
                                  )
                                })}
                              </Table>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </Table>
                <PagerFooter
                  total={group.brands.length}
                  shown={visibleBrands.length}
                  expanded={allBrands}
                  onToggle={() => setExpandedBranches((current) => {
                    const next = new Set(current)
                    if (next.has(group.branch.id)) next.delete(group.branch.id)
                    else next.add(group.branch.id)
                    return next
                  })}
                />
              </>
            ) : (
              <EmptyState message="No on-hand stock matches these filters in this branch." />
            )}
          </Card>
        )
      })}

      {!loading && !error && branchGroups.length === 0 && <EmptyState message="No branches are configured." />}
    </div>
  )
}
