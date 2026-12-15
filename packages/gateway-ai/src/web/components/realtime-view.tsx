import { useState } from "react"
import { AudioLinesIcon, RefreshCwIcon, SquareIcon } from "lucide-react"
import useSWR from "swr"
import { toast } from "sonner"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import { LoadingSpinner } from "@rawroute/ui/loading-spinner"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { ConfirmAction, EmptyTableRow, LoadError } from "@rawroute/ui/resource-feedback"
import { Table, TableBody, TableCell, TableColumns, TableRow } from "@rawroute/ui/table"
import { formatDuration } from "../../contracts/usage-display"
import { AiContentSkeleton } from "../skeletons"

export type RealtimeCall = { model?: string; id: string; apiKeyId: string; apiKeyName: string; accountName: string; startedAt: number; status: "connecting" | "active" | "stopping" | "stop_failed" }
type RealtimeResponse = { calls: RealtimeCall[]; now: number }

export function RealtimeView() {
  const { apiDelete } = useDashboardApi()
  const { data, error, isLoading, isValidating, mutate } = useSWR<RealtimeResponse>("/api/admin/realtime", { refreshInterval: 10000 })
  const [pending, setPending] = useState<string | null>(null)
  if (error && !data) return <LoadError title="Realtime calls unavailable" error={error} retrying={isValidating} onRetry={() => void mutate()} />
  if (isLoading || !data) return <AiContentSkeleton variant="realtime" />

  async function stop(call: RealtimeCall) {
    setPending(call.id)
    try {
      await apiDelete(`/api/admin/realtime/${encodeURIComponent(call.id)}`)
      await mutate()
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to stop realtime call")
      void mutate()
      return false
    } finally { setPending(null) }
  }

  return <DashboardPage><Card><CardHeader><CardTitle variant="icon"><AudioLinesIcon className="size-5" />Realtime calls</CardTitle><CardAction><Button variant="outline" aria-busy={isValidating} disabled={isValidating} onClick={() => void mutate()}>{isValidating ? <LoadingSpinner /> : <RefreshCwIcon />}Refresh</Button></CardAction></CardHeader><CardContent>
    {error && <p role="alert" className="mb-3 text-sm text-destructive">Unable to refresh calls. Try again.</p>}
    <RealtimeCallsTable calls={data.calls} now={data.now} pending={pending} onStop={stop} />
  </CardContent></Card></DashboardPage>
}


export function RealtimeCallsTable({ calls, now, pending, onStop }: { calls: RealtimeCall[]; now: number; pending: string | null; onStop: (call: RealtimeCall) => Promise<boolean> }) {
  return <Table><TableColumns columns={[{ id: "key", label: "API key" }, { id: "account", label: "Account" }, { id: "status", label: "Status" }, { id: "duration", label: "Duration" }, { id: "actions" }]} /><TableBody>
    {!calls.length && <EmptyTableRow title="No realtime calls" description="Active calls in this workspace will appear here." icon={AudioLinesIcon} colSpan={5} />}
    {calls.map(call => <TableRow key={call.id}><TableCell><div>{call.apiKeyName || "Unnamed key"}</div><div className="text-xs text-muted-foreground">{call.apiKeyId}</div></TableCell><TableCell>{call.accountName}{call.model && <div className="text-xs text-muted-foreground">{call.model}</div>}</TableCell><TableCell><Badge variant={call.status === "stop_failed" ? "destructive" : "secondary"}>{call.status === "connecting" ? "Connecting" : call.status === "stopping" ? "Stopping" : call.status === "stop_failed" ? "Stop failed" : "Active"}</Badge>{call.status === "stop_failed" && <p className="mt-1 whitespace-normal text-xs text-muted-foreground">The call could not be stopped. Try again.</p>}</TableCell><TableCell>{formatDuration(Math.max(0, now - call.startedAt))}</TableCell><TableCell className="text-right"><ConfirmAction title={`Stop call for ${call.apiKeyName || "Unnamed key"}?`} description={call.model === "skydive" ? "The gateway will close the connection. The app must stop sharing its screen." : `This will disconnect the realtime call using ${call.accountName}.`} buttonLabel={call.status === "stop_failed" ? "Retry stop" : "Force stop"} pending={pending === call.id} disabled={pending !== null || call.status === "stopping"} onConfirm={() => onStop(call)}><SquareIcon /></ConfirmAction></TableCell></TableRow>)}
  </TableBody></Table>
}
