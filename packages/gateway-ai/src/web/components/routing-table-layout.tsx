import type { ReactNode } from "react"
import { Table, TableBody, TableCell, TableColumns, TableRow } from "@rawroute/ui/table"
import { Skeleton } from "@rawroute/ui/skeleton"

export function ModelsToolbar({ children }: { children: ReactNode }) {
  return <div className="mb-4 flex flex-wrap items-center gap-2 [&_input]:w-full sm:[&_input]:max-w-sm">{children}</div>
}

export function ModelsTable({ children }: { children: ReactNode }) {
  return <Table aria-label="Models" scrollable={false} className="table-fixed"><TableColumns columns={[
    { id: "select", label: <span className="sr-only">Select</span>, className: "w-8" },
    { id: "model", label: "Model" }, { id: "id", label: "Gateway ID", className: "hidden sm:table-cell" },
    { id: "price", label: <>Input / Output<span className="block text-xs font-normal text-muted-foreground">per 1M tokens</span></>, className: "hidden sm:table-cell" },
    { id: "actions", label: "Actions", className: "w-16 text-right" },
  ]} />{children}</Table>
}

export function ModelsTableSkeleton() {
  return <ModelsTable><TableBody><TableRow variant="group"><TableCell colSpan={5}><Skeleton className="h-5 w-32" /></TableCell></TableRow>{[0, 1].map(i => <TableRow key={i}><TableCell><Skeleton className="size-4" /></TableCell><TableCell><Skeleton className="h-4 w-2/3" /><Skeleton className="mt-1 h-3 w-1/2" /><Skeleton className="mt-1 h-3 w-full sm:hidden" /></TableCell><TableCell className="hidden sm:table-cell"><Skeleton className="h-4 w-2/3" /></TableCell><TableCell className="hidden sm:table-cell"><Skeleton className="h-4 w-1/2" /></TableCell><TableCell><Skeleton className="ml-auto size-7" /></TableCell></TableRow>)}</TableBody></ModelsTable>
}
