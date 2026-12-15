import { useState } from "react"
import { AudioLinesIcon, LogInIcon, RefreshCwIcon, SquareIcon } from "lucide-react"
import { Link } from "react-router"
import useSWR from "swr"
import { toast } from "sonner"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import { EmptyState } from "@rawroute/ui/empty-state"
import { LoadingSpinner } from "@rawroute/ui/loading-spinner"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { ConfirmAction, EmptyTableRow, LoadError } from "@rawroute/ui/resource-feedback"
import { Table, TableBody, TableCell, TableColumns, TableRow } from "@rawroute/ui/table"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { aiPagePaths } from "../../contracts/pages"
import { formatDuration } from "../../contracts/usage-display"
import { AiContentSkeleton } from "../skeletons"
import { AccountVoiceCard } from "./account-voice"
import { CallingModels, type CallingProviderData } from "./calling-models"
import { CallingEndpointsCard, ConnectAppCard, SessionOptionsCard } from "./calling-guide"

export type RealtimeCall = { model?: string; id: string; apiKeyId: string; apiKeyName: string; accountName: string; startedAt: number; status: "connecting" | "active" | "stopping" | "stop_failed" }
type RealtimeResponse = { calls: RealtimeCall[]; now: number }

export function RealtimeView() {
  const { data, error, isLoading, isValidating, mutate: mutateProvider } = useSWR<CallingProviderData>("/api/admin/providers/codex")
  const [scope, setScope] = useState("all")
  const [voiceWrites, setVoiceWrites] = useState(0)
  const [voiceAttempted, setVoiceAttempted] = useState(false)
  if (error && !data) return <LoadError title="Voice & Calling unavailable" error={error} retrying={isValidating} onRetry={() => void mutateProvider()} />
  if (isLoading || !data) return <AiContentSkeleton variant="realtime" />
  const selectedScope = scope
  const options = [{ value: "all", label: "All accounts" }, ...data.apiKeys.map(account => ({ value: account.id, label: `${account.email || account.name || "Unnamed account"}${account.enabled ? "" : " (disabled)"}` })), ...(scope !== "all" && !data.apiKeys.some(account => account.id === scope) ? [{ value: scope, label: "Unavailable account" }] : [])]

  return <DashboardPage>
    <div className="flex flex-wrap items-center justify-between gap-4"><h1 className="text-2xl font-semibold tracking-tight">Voice &amp; Calling</h1>
      {!!data.apiKeys.length && <div className="flex flex-wrap items-center gap-2"><span className="text-sm text-muted-foreground">Applying settings for</span><Select disabled={voiceWrites > 0} items={options} value={selectedScope} onValueChange={value => { if (value) setScope(value) }}><SelectTrigger size="sm" aria-label="Account scope"><SelectValue /></SelectTrigger><SelectContent><SelectGroup>{options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectGroup></SelectContent></Select></div>}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">Unable to refresh account settings. Try again.</p>}
    {!data.apiKeys.length && <EmptyState icon={AudioLinesIcon} title="Connect a Codex account" description="Add your first account to choose a voice, view available models and connect a calling app." action={<Button nativeButton={false} render={<Link to={aiPagePaths.codex} />}><LogInIcon />Add Codex Account</Button>} />}
    {(!!data.apiKeys.length || voiceAttempted) && <>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2"><AccountVoiceCard accounts={data.apiKeys} scope={selectedScope} onSavingChange={saving => { if (saving) setVoiceAttempted(true); setVoiceWrites(count => count + (saving ? 1 : -1)) }} /><ConnectAppCard /></div>
      <CallingModels data={data} refresh={() => void mutateProvider()} />
      <SessionOptionsCard />
      <CallingEndpointsCard />
    </>}
    <RealtimeCalls />
  </DashboardPage>
}

function RealtimeCalls() {
  const { apiDelete } = useDashboardApi()
  const { data, error, isLoading, isValidating, mutate } = useSWR<RealtimeResponse>("/api/admin/realtime", { refreshInterval: 10000 })
  const [pending, setPending] = useState<string | null>(null)
  if (error && !data) return <LoadError title="Realtime calls unavailable" error={error} retrying={isValidating} onRetry={() => void mutate()} />
  if (isLoading || !data) return <Card><CardHeader><CardTitle variant="icon"><AudioLinesIcon className="size-5" />Active calls</CardTitle></CardHeader><CardContent><LoadingSpinner /></CardContent></Card>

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

  return <Card><CardHeader><CardTitle variant="icon"><AudioLinesIcon className="size-5" />Active calls</CardTitle><CardAction><Button variant="outline" aria-busy={isValidating} disabled={isValidating} onClick={() => void mutate()}>{isValidating ? <LoadingSpinner /> : <RefreshCwIcon />}Refresh</Button></CardAction></CardHeader><CardContent>
    {error && <p role="alert" className="mb-3 text-sm text-destructive">Unable to refresh calls. Try again.</p>}
    <RealtimeCallsTable calls={data.calls} now={data.now} pending={pending} onStop={stop} />
  </CardContent></Card>
}


export function RealtimeCallsTable({ calls, now, pending, onStop }: { calls: RealtimeCall[]; now: number; pending: string | null; onStop: (call: RealtimeCall) => Promise<boolean> }) {
  return <Table><TableColumns columns={[{ id: "key", label: "API key" }, { id: "account", label: "Account" }, { id: "status", label: "Status" }, { id: "duration", label: "Duration" }, { id: "actions" }]} /><TableBody>
    {!calls.length && <EmptyTableRow title="No realtime calls" description="Active calls in this workspace will appear here." icon={AudioLinesIcon} colSpan={5} />}
    {calls.map(call => <TableRow key={call.id}><TableCell><div>{call.apiKeyName || "Unnamed key"}</div><div className="text-xs text-muted-foreground">{call.apiKeyId}</div></TableCell><TableCell>{call.accountName}{call.model && <div className="text-xs text-muted-foreground">{call.model}</div>}</TableCell><TableCell><Badge variant={call.status === "stop_failed" ? "destructive" : "secondary"}>{call.status === "connecting" ? "Connecting" : call.status === "stopping" ? "Stopping" : call.status === "stop_failed" ? "Stop failed" : "Active"}</Badge>{call.status === "stop_failed" && <p className="mt-1 whitespace-normal text-xs text-muted-foreground">The call could not be stopped. Try again.</p>}</TableCell><TableCell>{formatDuration(Math.max(0, now - call.startedAt))}</TableCell><TableCell className="text-right"><ConfirmAction title={`Stop call for ${call.apiKeyName || "Unnamed key"}?`} description={call.model === "skydive" ? "The gateway will close the connection. The app must stop sharing its screen." : `This will disconnect the realtime call using ${call.accountName}.`} buttonLabel={call.status === "stop_failed" ? "Retry stop" : "Force stop"} pending={pending === call.id} disabled={pending !== null || call.status === "stopping"} onConfirm={() => onStop(call)}><SquareIcon /></ConfirmAction></TableCell></TableRow>)}
  </TableBody></Table>
}
