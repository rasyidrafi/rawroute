import { useState } from "react"
import { Code2Icon, Link2Icon, Settings2Icon } from "lucide-react"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { liveModel } from "../../contracts/catalog"
import { IntegrationCopyButton, useIntegrationBaseUrl } from "./integrations/shared"

const services = [
  { name: "Codex Live", model: liveModel, description: "Voice conversations with agent delegation", path: "/realtime/calls" },
  { name: "Skydive", model: "skydive", description: "Share a screen and request annotations", path: "/realtime/calls" },
  { name: "Realtime", model: "gpt-realtime", description: "Real-time audio with per-session voice settings", path: "/realtime/calls" },
  { name: "Dictation", model: "codex-transcribe", description: "Convert recorded speech to text", path: "/audio/transcriptions" },
  { name: "Speech", model: "codex-speech", description: "Convert text to MP3 using the default voice", path: "/audio/speech" },
] as const

function CopyValue({ value, label }: { value: string; label: string }) {
  return <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2"><code className="min-w-0 break-all text-xs">{value}</code><IntegrationCopyButton compact value={value} label={`Copy ${label}`} /></div>
}

export function ConnectAppCard() {
  const base = useIntegrationBaseUrl()
  const [name, setName] = useState<string>(services[0].name)
  const service = services.find(item => item.name === name) ?? services[0]
  return <Card className="h-full"><CardHeader><CardTitle variant="icon"><Link2Icon className="size-5" />Connect an app</CardTitle><CardDescription>{service.description}</CardDescription><CardAction><Select value={name} onValueChange={value => { if (value) setName(value) }}><SelectTrigger size="sm" aria-label="Service"><SelectValue>{name}</SelectValue></SelectTrigger><SelectContent><SelectGroup>{services.map(item => <SelectItem key={item.name} value={item.name}>{item.name}</SelectItem>)}</SelectGroup></SelectContent></Select></CardAction></CardHeader><CardContent><div className="space-y-3">
    <div className="space-y-1"><div className="text-sm font-medium">Base URL</div><CopyValue value={base} label="base URL" /></div>
    <div className="space-y-1"><div className="text-sm font-medium">{service.name} model ID</div><CopyValue value={`codex/${service.model}`} label="model ID" /></div>
    <div className="space-y-1"><div className="text-sm font-medium">POST endpoint</div><CopyValue value={`${base}${service.path}`} label="endpoint" /></div>
    <div className="space-y-1"><div className="text-sm font-medium">Authorization · Uncapped workspace key</div><CopyValue value="Bearer <workspace-key>" label="authorization placeholder" /></div>
  </div></CardContent></Card>
}

const options = [
  ["Codex Live", "Instructions · initial items · client delegation · acknowledgement filler · voice hint"],
  ["Skydive", "H.264 screen track · drawing · prompt · instructions · reasoning effort · macOS"],
  ["Realtime", "Voice · audio format · turn detection · tools · reasoning · output limits"],
  ["Dictation", "Audio file · optional language · JSON or text"],
  ["Speech", "Input · required language · default voice · MP3 · speed 0.25–4×"],
  ["App controls", "Microphone · mute · speaker · screen source · tool callbacks · transcript history"],
  ["Credentials", "Client secret lifetime · 60 seconds by default · 600 seconds maximum"],
] as const

export function SessionOptionsCard() {
  return <Card><CardHeader><CardTitle variant="icon"><Settings2Icon className="size-5" />Session options</CardTitle><CardDescription>Set these in the calling app. The account voice is saved in RawRoute.</CardDescription></CardHeader><CardContent><div className="divide-y">{options.map(([name, detail]) => <div key={name} className="flex flex-col gap-1 py-2 text-sm sm:flex-row sm:gap-4"><span className="font-medium sm:w-36 sm:shrink-0">{name}</span><span className="text-muted-foreground">{detail}</span></div>)}</div></CardContent></Card>
}

const endpoints = [
  ["GET", "/models"], ["GET", "/realtime/capabilities"], ["GET", "/audio/voices?language=en-US"],
  ["POST", "/realtime/client_secrets"], ["POST", "/realtime/calls"], ["POST", "/realtime/calls/{call_id}/hangup"],
  ["WS", "/realtime?call_id={call_id}&format=openai"], ["WS", "/realtime?model=codex%2Fgpt-realtime"],
  ["POST", "/audio/transcriptions"], ["POST", "/audio/speech"],
] as const

const accountVoicePath = "/api/admin/oauth-providers/{accountId}/voice"

export function CallingEndpointsCard() {
  const base = useIntegrationBaseUrl()
  const wsBase = base.replace(/^http/, "ws")
  return <Card><CardHeader><CardTitle variant="icon"><Code2Icon className="size-5" />API endpoints</CardTitle><CardDescription>Use a workspace key on your backend. Issue short-lived credentials for browser calls.</CardDescription></CardHeader><CardContent><div className="divide-y">{endpoints.map(([method, path]) => <div key={`${method} ${path}`} className="flex min-w-0 items-center gap-3 py-2"><span className="w-12 shrink-0 text-xs font-semibold">{method}</span><div className="min-w-0 flex-1"><CopyValue value={`${method === "WS" ? wsBase : base}${path}`} label={`${method} ${path}`} /></div></div>)}<p className="pt-3 text-xs text-muted-foreground">Account voice endpoints use a dashboard session and workspace scope.</p>{(["GET", "PATCH"] as const).map(method => <div key={method} className="flex min-w-0 items-center gap-3 py-2"><span className="w-12 shrink-0 text-xs font-semibold">{method}</span><div className="min-w-0 flex-1"><CopyValue value={`${base.slice(0, -3)}${accountVoicePath}`} label={`${method} account voice endpoint`} /></div></div>)}</div></CardContent></Card>
}
