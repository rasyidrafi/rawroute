import { useState } from "react"
import { BoxesIcon, CopyIcon } from "lucide-react"
import { toast } from "sonner"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { useDashboardClipboard } from "@rawroute/platform/web/use-dashboard-clipboard"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Table, TableBody, TableCell, TableColumns, TableRow } from "@rawroute/ui/table"
import type { Model, Provider, ProviderApiKey } from "../../contracts/domain"

type CallingModel = { id: string; model: string; name: string; kind: "live" | "screen" | "realtime" | "speech" | "transcription"; status: "verified" | "unverified" | "unavailable"; reason: string }
export type CallingProviderData = { provider: Provider; apiKeys: ProviderApiKey[]; models: (Model & { removalBlockers?: string[] })[]; realtimeModels?: CallingModel[] }

const services: Record<CallingModel["kind"], string> = { live: "Realtime Voice", screen: "Skydive", realtime: "Realtime Voice", transcription: "Dictation", speech: "Speech" }

export function CallingModels({ data, refresh }: { data: CallingProviderData; refresh: () => void }) {
  const { apiPost } = useDashboardApi()
  const copy = useDashboardClipboard()
  const [pending, setPending] = useState<string | null>(null)
  async function enable(model: Model) {
    setPending(model.id)
    try {
      await apiPost(`/api/admin/providers/${encodeURIComponent(data.provider.id)}/models`, { model: { originalId: model.id, enabled: true } })
      refresh()
    } catch (error) { toast.error(error instanceof Error ? error.message : "Model update failed") }
    finally { setPending(null) }
  }
  return <Card>
    <CardHeader><CardTitle variant="icon"><BoxesIcon className="size-5" />Built-in models</CardTitle><CardDescription>Copy the gateway ID into your app. Availability reflects recent requests.</CardDescription></CardHeader>
    <CardContent><Table>
      <TableColumns columns={[{ id: "service", label: "Service" }, { id: "gateway", label: "Gateway ID" }, { id: "provider", label: "Provider ID" }, { id: "status", label: "Status" }, { id: "actions" }]} />
      <TableBody>{data.realtimeModels?.map(model => {
        const disabled = data.models.find(item => !item.enabled && ((item.gatewayModelId || item.id) === model.id || item.upstreamModel === model.model))
        return <TableRow key={model.id}>
          <TableCell text="label">{services[model.kind]}<span className="block text-xs font-normal text-muted-foreground">{model.name}</span></TableCell>
          {[{ value: model.id, label: "gateway" }, { value: model.model, label: "provider" }].map(({ value, label }) => <TableCell key={label}><div className="flex items-center justify-between gap-2"><span className="break-all font-mono text-xs">{value}</span><Button aria-label={`Copy ${label} ID ${value}`} size="icon-sm" variant="outline" className="shrink-0" onClick={() => { void copy(value, `${label === "gateway" ? "Gateway" : "Provider"} ID copied`) }}><CopyIcon /></Button></div></TableCell>)}
          <TableCell><Badge variant={model.status === "verified" ? "secondary" : "outline"}>{model.status === "verified" ? "Available" : model.status === "unverified" ? "Unverified" : "Unavailable"}</Badge>{model.reason && <span className="mt-1 block max-w-60 whitespace-normal text-xs text-muted-foreground">{model.reason}</span>}</TableCell>
          <TableCell>{disabled && <Button size="sm" variant="outline" disabled={pending !== null} onClick={() => void enable(disabled)}>Enable</Button>}</TableCell>
        </TableRow>
      })}</TableBody>
    </Table></CardContent>
  </Card>
}
