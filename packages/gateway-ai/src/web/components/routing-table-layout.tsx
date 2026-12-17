import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react"
import { Button } from "@rawroute/ui/button"
import type { ReactNode } from "react"
import { Table, TableBody, TableCell, TableColumns, TableRow } from "@rawroute/ui/table"
import { Skeleton } from "@rawroute/ui/skeleton"

export const modelsPerPage = 25
export function ModelPagination({ page = 0, total, onPage }: { page?: number; total?: number; onPage?: (page: number) => void }) {
  const range = total ? `${page * modelsPerPage + 1}–${Math.min(total, (page + 1) * modelsPerPage)} of ${total} models` : "0 models"
  return <TablePagination label="Model pagination" summary={total === undefined ? undefined : range}
    previous={page ? () => onPage?.(page - 1) : undefined}
    next={total && (page + 1) * modelsPerPage < total ? () => onPage?.(page + 1) : undefined} />
}

export function TablePagination({ label, summary, previous, next }: {
  label: string
  summary?: string
  previous?: () => void
  next?: () => void
}) {
  return <nav aria-label={label} className="mt-4 flex flex-wrap items-center justify-between gap-2">
    <div className="text-xs text-muted-foreground" aria-live="polite">{summary ?? <Skeleton className="h-4 w-24" />}</div>
    <div className="flex gap-2">
      <Button size="sm" variant="outline" disabled={!previous} onClick={previous}><ChevronLeftIcon />Previous</Button>
      <Button size="sm" variant="outline" disabled={!next} onClick={next}>Next<ChevronRightIcon /></Button>
    </div>
  </nav>
}

function GatewayIdSkeleton() {
  return <div className="flex items-center justify-between gap-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="size-7 shrink-0" /></div>
}

export function CombosTable({ children }: { children: ReactNode }) {
  return <Table aria-label="Combos" className="min-w-lg table-fixed"><TableColumns columns={[
    { id: "model", label: "Model", className: "w-[30%]" },
    { id: "gateway", label: "Gateway ID", className: "w-[22%]" }, { id: "members", label: "Models / fallback order", className: "whitespace-normal" },
    { id: "actions", label: "Actions", className: "w-20 text-right" },
  ]} />{children}</Table>
}

export function CombosTableSkeleton() {
  return <CombosTable><TableBody>{[0, 1].map(i => <TableRow key={i}><TableCell><Skeleton className="h-4 w-2/3" /></TableCell><TableCell><GatewayIdSkeleton /></TableCell><TableCell><Skeleton className="h-3 w-3/4" /><Skeleton className="mt-1 h-3 w-1/2" /></TableCell><TableCell><div className="flex justify-end gap-1"><Skeleton className="size-7" /><Skeleton className="size-7" /></div></TableCell></TableRow>)}</TableBody></CombosTable>
}
