import { HistoryIcon, RefreshCwIcon } from "lucide-react"
import useSWR from "swr"
import { formatAppDateTime } from "@rawroute/observability/contracts/timezone"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import { EmptyTableRow } from "@rawroute/ui/resource-feedback"
import { Skeleton } from "@rawroute/ui/skeleton"
import { Table, TableBody, TableCell, TableColumns, TableRow } from "@rawroute/ui/table"
import type { Model, PricingJob } from "../../contracts/domain"

export const providerHistoryKey = (providerId: string) => `/api/admin/model-pricing/jobs?${new URLSearchParams({ providerId })}`

export function repricingHistoryRefreshInterval(jobs?: PricingJob[]) {
  return jobs?.some(job => job.status === "queued" || job.status === "running") ? 2000 : 0
}

export function ProviderRepricingHistory({ providerId, models }: { providerId: string; models: Model[] }) {
  const { fetcher } = useDashboardApi()
  const { data, error, mutate } = useSWR<{ jobs: PricingJob[] }>(providerHistoryKey(providerId), fetcher, { refreshInterval: result => repricingHistoryRefreshInterval(result?.jobs) })
  return <HistoryCard jobs={data?.jobs} names={new Map(models.map(model => [model.id, model.name]))} retry={error ? () => void mutate() : undefined} />
}

const statuses = { queued: "Queued", running: "Running", completed: "Completed", failed: "Failed", superseded: "Superseded" }
export function HistoryCard({ jobs, names, retry }: { jobs?: PricingJob[]; names?: Map<string, string>; retry?: () => void }) {
  return <Card><CardHeader><CardTitle variant="icon"><HistoryIcon />Repricing history</CardTitle></CardHeader><CardContent><Table aria-label="Repricing history"><TableColumns columns={[{ id: "model", label: "Model" }, { id: "status", label: "Status" }, { id: "events", label: "Events processed" }, { id: "updated", label: "Last updated" }]} /><TableBody>
    {retry && <TableRow><TableCell colSpan={4}><div role="alert" className="flex items-center gap-2">Unable to load repricing history. <Button size="sm" variant="outline" onClick={retry}><RefreshCwIcon />Retry</Button></div></TableCell></TableRow>}
    {!retry && !jobs && [0, 1].map(i => <TableRow key={i}><TableCell><Skeleton className="h-4 w-28" /></TableCell><TableCell><Skeleton className="h-4 w-16" /></TableCell><TableCell><Skeleton className="h-4 w-12" /></TableCell><TableCell><Skeleton className="h-4 w-32" /></TableCell></TableRow>)}
    {jobs?.map(job => <TableRow key={job.id}><TableCell text="label">{names?.get(job.modelId ?? "") ?? "Model unavailable"}</TableCell><TableCell><Badge variant={job.status === "failed" ? "destructive" : "secondary"}>{statuses[job.status]}</Badge>{job.status === "superseded" && <p className="mt-1 max-w-64 whitespace-normal text-xs">Replaced by a newer repricing request.</p>}{job.status === "failed" && job.error && <p className="mt-1 max-w-64 whitespace-normal text-xs">{job.error}</p>}</TableCell><TableCell text="numeric">{job.processedEvents.toLocaleString()} / {job.totalEvents.toLocaleString()}</TableCell><TableCell text="small" tone="muted">{formatAppDateTime(job.updatedAt)}</TableCell></TableRow>)}
    {!retry && jobs?.length === 0 && <EmptyTableRow icon={HistoryIcon} title="No repricing history" description="Jobs appear here when you reprice historical usage for a model." colSpan={4} />}
  </TableBody></Table></CardContent></Card>
}
