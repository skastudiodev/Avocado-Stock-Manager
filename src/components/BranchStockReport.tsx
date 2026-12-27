import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  Badge, Button, Card, EmptyState, Field, Input, Select, StatCard, Table, useToast,
} from './ui'
import { httpClient } from '../services/httpClient'
import { baseUnitLabel, fmtDec, fmtPcs, parseCount, piecesToBaseUnit } from '../services/conversions'
import { buildBranchStockReport } from '../services/branchStock'
import { exportBranchStockWorkbook } from '../services/excelExport'
import type { MasterData } from '../services/ledgerService'
import type { InventoryRow } from '../types/inventory'

export default function BranchStockReport({ masters }: { masters: MasterData }) {
  const toast = useToast()
  const [inventory, setInventory] = useState<InventoryRow[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [branchId, setBranchId] = useState<number | ''>('')
  const [brandId, setBrandId] = useState<number | ''>('')
  const [search, setSearch] = useState('')
  const [expandedBrands, setExpandedBrands] = useState<Set<string>>(new Set())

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
    () => branchId ? masters.branches.filter((branch) => branch.id === branchId) : masters.branches,
    [masters.branches, branchId],
  )
  const branchGroups = useMemo(
    () => buildBranchStockReport(filteredInventory, visibleBranches),
    [filteredInventory, visibleBranches],
  )
  const totalPcs = filteredInventory.reduce((sum, row) => sum + row.qty_pcs, 0)
  const totalBrands = new Set(filteredInventory.map((row) => row.brand_id)).size
  const totalContainers = new Set(filteredInventory.map((row) => row.container_id)).size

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
    <div className="mx-auto max-w-7xl space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-bold text-avocado-950">Branch Stock</h2>
          <p className="text-xs text-slate-500">Live on-hand inventory grouped by branch and brand.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={() => setReload((value) => value + 1)} disabled={loading}>
            {loading ? 'Refreshing…' : '↻ Refresh'}
          </Button>
          <Button variant="secondary" onClick={exportReport} disabled={loading || !inventory}>
            ⬇ Export stock
          </Button>
        </div>
      </div>

      <Card title="Report filters">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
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
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Container, count, branch, storage…"
            />
          </Field>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          Pieces are the combined stock total. Box and crate subtotals only include rows imported in that same pack type; MIX-count lots remain pcs-only.
        </p>
      </Card>

      {error && (
        <div role="alert" className="rounded-fluent-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          Could not load branch stock: {error}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="On-hand stock" value={`${fmtPcs(totalPcs)} pcs`} />
        <StatCard label="Branches" value={visibleBranches.length} />
        <StatCard label="Brands with stock" value={totalBrands} />
        <StatCard label="Containers with stock" value={totalContainers} />
      </div>

      {loading && <p className="py-8 text-center text-sm text-slate-500">Loading current stock…</p>}

      {!loading && !error && branchGroups.map((group) => (
        <Card
          key={group.branch.id}
          title={`${group.branch.name} (${group.branch.code})`}
          actions={<Badge tone={group.stockPcs > 0 ? 'green' : 'slate'}>{fmtPcs(group.stockPcs)} pcs</Badge>}
        >
          {group.brands.length ? (
            <Table headers={['Brand', 'Containers', '4kg boxes (base)', '10kg crates (base)', 'Stock (pcs)']}>
              {group.brands.map((brand) => {
                const key = `${group.branch.id}:${brand.brandId}`
                const expanded = expandedBrands.has(key)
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
                    </tr>
                    {expanded && (
                      <tr key={`${key}:details`} className="bg-slate-50">
                        <td colSpan={5} className="p-3">
                          <Table headers={['Container', 'Count', 'Storage', 'Pack type', 'Base balance', 'Balance (pcs)']}>
                            {brand.rows.map((row) => {
                              const convertiblePack = row.pack_type === 'BOX_4KG' || row.pack_type === 'CRATE_10KG'
                              const hasCount = parseCount(row.count_code) !== null
                              const baseQty = convertiblePack && !hasCount
                                ? null
                                : piecesToBaseUnit(row.qty_pcs, row.count_code, row.pack_type)
                              return (
                                <tr key={row.id}>
                                  <td className="px-3 py-2 font-mono text-xs">{row.container_code}</td>
                                  <td className="px-3 py-2">
                                    {row.count_code === 'MIX' ? <Badge tone="amber">MIX</Badge> : row.count_code}
                                  </td>
                                  <td className="px-3 py-2 text-xs">{row.storage_name}</td>
                                  <td className="px-3 py-2 text-xs">{row.pack_type}</td>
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
          ) : (
            <EmptyState message="No on-hand stock matches these filters in this branch." />
          )}
        </Card>
      ))}

      {!loading && !error && branchGroups.length === 0 && <EmptyState message="No branches are configured." />}
    </div>
  )
}
