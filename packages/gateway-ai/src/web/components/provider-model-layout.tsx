import { ModelPagination } from "./routing-table-layout"
import type { ReactNode } from "react"
import { Link2Icon, PlusIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@rawroute/ui/button"
import { Input } from "@rawroute/ui/input"
import { Checkbox } from "@rawroute/ui/checkbox"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { Skeleton } from "@rawroute/ui/skeleton"
import { Table, TableBody, TableCell, TableColumns, TableRow } from "@rawroute/ui/table"

const statusOptions = [
  { value: "all", label: "All statuses" },
  { value: "enabled", label: "Enabled" },
  { value: "disabled", label: "Disabled" },
]
const sourceOptions = [
  { value: "all", label: "All sources" },
  { value: "linked", label: "Linked" },
  { value: "custom", label: "Custom" },
]

export function ProviderModelsToolbar({
  loading = false, query = "", setQuery, statusFilter = "all", setStatusFilter,
  sourceFilter = "all", setSourceFilter, selectedCount = 0, bulkPending, bulkEnable,
}: {
  loading?: boolean
  query?: string
  setQuery?: (query: string) => void
  statusFilter?: string
  setStatusFilter?: (status: string) => void
  sourceFilter?: string
  setSourceFilter?: (source: string) => void
  selectedCount?: number
  bulkPending?: boolean
  bulkEnable?: (enabled: boolean) => Promise<void>
}) {
  return <div className="mb-4 flex flex-wrap items-center gap-2">
    <Input disabled={loading} className="w-full sm:w-64" aria-label="Search provider models" placeholder="Search models" value={query} onChange={event => setQuery?.(event.target.value)} />
    <Select disabled={loading} items={statusOptions} value={statusFilter} onValueChange={value => setStatusFilter?.(value ?? "all")}>
      <SelectTrigger aria-label="Filter by status"><SelectValue /></SelectTrigger>
      <SelectContent>{statusOptions.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
    </Select>
    <Select disabled={loading} items={sourceOptions} value={sourceFilter} onValueChange={value => setSourceFilter?.(value ?? "all")}>
      <SelectTrigger aria-label="Filter by source"><SelectValue /></SelectTrigger>
      <SelectContent>{sourceOptions.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
    </Select>
    <Button variant="outline" disabled={!selectedCount || bulkPending} onClick={() => void bulkEnable?.(true)}>Enable selected ({selectedCount})</Button>
    <Button variant="outline" disabled={!selectedCount || bulkPending} onClick={() => void bulkEnable?.(false)}>Disable selected</Button>
  </div>
}

export function ProviderModelColumns({ selectAll }: { selectAll?: ReactNode }) {
  return <TableColumns columns={[
    ...(selectAll ? [{ id: "select", className: "w-10", label: selectAll }] : []),
    { id: "Model", label: "Model" },
    { id: "Gateway ID", label: "Gateway ID" },
    { id: "Provider model ID", label: "Provider model ID" },
    ...(selectAll ? [{ id: "Provider protocol", label: "Provider protocol" }] : []),
    { id: "price", label: <>Input / Output<span className="block text-xs font-normal text-muted-foreground">per 1M tokens</span></> },
    { id: "Status", label: "Status" },
    { id: "actions" },
  ]} />
}

export function ProviderModelLoadingActions({ codex }: { codex: boolean }) {
  return <div className="flex flex-wrap gap-2">
    <Button variant="outline" disabled><Link2Icon />Link catalog</Button>
    {codex && <Button variant="outline" disabled><RotateCcwIcon />Refresh models</Button>}
    <Button disabled><PlusIcon />Add model</Button>
  </div>
}

export function ProviderModelsSkeleton({ codex }: { codex: boolean }) {
  return <div aria-busy="true" aria-label="Loading provider models">
    {!codex && <ProviderModelsToolbar loading />}
    <Table>
      <ProviderModelColumns selectAll={!codex && <Checkbox className="mx-auto" aria-label="Select all visible models" disabled />} />
      <TableBody>
        {Array.from({ length: 6 }, (_, index) => <TableRow key={index} aria-hidden="true">
          {!codex && <TableCell className="w-10"><Checkbox className="mx-auto" disabled /></TableCell>}
          <TableCell><Skeleton className="h-4 w-24" /></TableCell>
          <TableCell><div className="flex items-center justify-between gap-2"><Skeleton className="h-4 w-28" /><Skeleton className="size-7" /></div></TableCell>
          <TableCell><Skeleton className="h-4 w-28" /></TableCell>
          {!codex && <TableCell><Skeleton className="h-4 w-32" /></TableCell>}
          <TableCell><Skeleton className="h-4 w-24" /></TableCell>
          <TableCell><Skeleton className="h-5 w-16" /></TableCell>
          <TableCell><div className="flex items-center justify-end gap-1"><Skeleton className="h-7 w-20" /><Skeleton className="size-7" /><Skeleton className="size-7" /></div></TableCell>
        </TableRow>)}
      </TableBody>
    </Table>
    <ModelPagination />
  </div>
}
