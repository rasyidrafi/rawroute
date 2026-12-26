import { useAccountAdapters } from "./use-account-adapters"
import { useState, type FormEvent } from "react"
import { toast } from "sonner"

import { BracesIcon, ChevronDownIcon } from "lucide-react"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Switch } from "@rawroute/ui/switch"
import { Input } from "@rawroute/ui/input"
import { Badge } from "@rawroute/ui/badge"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { Textarea } from "@rawroute/ui/textarea"
import { supportedProviderAuthTypes } from "../../contracts/provider-capabilities"
import { detectKnownProvider } from "../../contracts/provider-detection"
import type { AuthType, Protocol, Provider } from "../../contracts/domain"
import { protocolLabels } from "../../contracts/domain"

import { FormField, FormSubmitButton } from "@rawroute/ui/resource-feedback"

const protocols: Protocol[] = ["openai-chat", "openai-responses", "anthropic-messages"]
const authLabels: Record<AuthType, string> = {
  bearer: "Bearer token",
  "x-api-key": "x-api-key",
  none: "None",
}

function initialAuthType(provider: Provider | null): AuthType {
  const configured = provider?.authType || "bearer"
  return supportedProviderAuthTypes().includes(configured) ? configured : "bearer"
}

function ProviderHeaders({ provider }: { provider: Provider | null }) {
  if (provider?.prefix === "codex") return null
  const headers = provider?.headers ?? {}
  return <details className="rounded-md border bg-background">
    <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium"><BracesIcon className="size-4" />Static headers (JSON){Object.keys(headers).length > 0 && <span className="text-xs font-normal text-muted-foreground">Configured</span>}<ChevronDownIcon className="ml-auto size-4" /></summary>
    <div className="border-t p-3"><Textarea name="headers" placeholder='{"X-Client-Name": "rawroute"}' defaultValue={JSON.stringify(headers, null, 2)} variant="code" /></div>
  </details>
}

export function ProviderForm({ provider, onSave }: { provider: Provider | null; onSave: (provider: Partial<Provider> & { originalId?: string }) => Promise<boolean> }) {
  const [pending, setPending] = useState(false)
  const codex = provider?.prefix === "codex"
  const [protocol, setProtocol] = useState<Protocol>(provider?.protocol || "openai-chat")
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl || "")
  const [authType, setAuthType] = useState<AuthType>(() => initialAuthType(provider))
  const [supportPromptCacheKey, setSupportPromptCacheKey] = useState(provider?.supportPromptCacheKey === true)
  const [stripPromptCacheOptions, setStripPromptCacheOptions] = useState(provider?.stripPromptCacheOptions === true)
  const [reasoningSummaries, setReasoningSummaries] = useState(provider?.reasoningSummaries === true)
  const authOptions = supportedProviderAuthTypes()
  const detectedProvider = detectKnownProvider(baseUrl, useAccountAdapters(), provider?.catalogLink?.providerId)

  function setProtocolAndAuth(nextProtocol: Protocol) {
    setProtocol(nextProtocol)
    if (nextProtocol === "anthropic-messages") setSupportPromptCacheKey(false)
    if (nextProtocol !== "openai-responses") setReasoningSummaries(false)
    const nextOptions = supportedProviderAuthTypes()
    setAuthType((current) => nextOptions.includes(current) ? current : nextOptions[0] || "bearer")
  }

  function setBaseUrlAndAuth(nextBaseUrl: string) {
    setBaseUrl(nextBaseUrl)
    const nextOptions = supportedProviderAuthTypes()
    setAuthType((current) => nextOptions.includes(current) ? current : nextOptions[0] || "bearer")
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPending(true)
    const formData = new FormData(event.currentTarget)
    let headers: Record<string, string> = {}
    try {
      headers = JSON.parse(String(formData.get("headers") || "{}"))
    } catch {
      toast.error("Headers must be valid JSON")
      setPending(false)
      return
    }
    try {
      const behavior = { originalId: provider?.id, supportPromptCacheKey, stripPromptCacheOptions, reasoningSummaries }
      await onSave(codex ? behavior : {
        ...behavior,
        name: String(formData.get("name")),
        prefix: String(formData.get("prefix")),
        baseUrl,
        protocol,
        authType,
        headers,
      })
    } finally {
      setPending(false)
    }
  }

  return (
    <form onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{provider ? "Edit provider" : "Add provider"}</DialogTitle>
        <DialogDescription>{codex ? "Choose how RawRoute sends requests to Codex." : "Connection settings for this provider. API keys are managed on the provider page."}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-4 py-4">
        {!codex && <>
        <FormField label="Name"><Input name="name" defaultValue={provider?.name} placeholder="OpenAI" required /></FormField>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Prefix"><Input name="prefix" defaultValue={provider?.prefix} placeholder="oa" required /></FormField>
          <FormField label="Default protocol">
            <Select value={protocol} onValueChange={(value) => { if (value) setProtocolAndAuth(value as Protocol) }} itemToStringLabel={(value) => protocolLabels[value as Protocol] || String(value)}>
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>{protocols.map((item) => <SelectItem key={item} value={item}>{protocolLabels[item]}</SelectItem>)}</SelectContent>
            </Select>
          </FormField>
        </div>
        <FormField label="Base URL"><div className="flex min-w-0 items-center rounded-lg border border-input focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"><Input variant="inline" name="baseUrl" value={baseUrl} onChange={(event) => setBaseUrlAndAuth(event.target.value)} type="url" placeholder={protocol === "anthropic-messages" ? "https://api.anthropic.com" : "https://api.openai.com/v1"} required /><span aria-live="polite" className="mr-2 shrink-0">{detectedProvider && <Badge variant="secondary">{detectedProvider.name} detected</Badge>}</span></div></FormField>
        <FormField label="Authentication">
          <Select value={authType} onValueChange={(value) => { if (value) setAuthType(value as AuthType) }} itemToStringLabel={(value) => authLabels[value as AuthType] || String(value)}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>{authOptions.map((item) => <SelectItem key={item} value={item}>{authLabels[item]}</SelectItem>)}</SelectContent>
          </Select>
        </FormField>
        {protocol === "anthropic-messages" && <p className="-mt-2 text-xs text-muted-foreground">RawRoute appends /v1/messages. Enter the base URL with or without a trailing /v1.</p>}
        {protocol !== "anthropic-messages" && <p className="-mt-2 text-xs text-muted-foreground">Credentials use the selected authentication method. Static headers below are forwarded separately.</p>}
        </>}
        {protocol !== "anthropic-messages" && <div className="grid gap-2">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Request behavior</div>
          <div className="flex items-start justify-between gap-3">
            <span className="grid gap-0.5"><span className="text-sm font-medium">Session prompt cache keys</span><span className="text-xs text-muted-foreground">Preserves supplied cache keys and derives a stable key from session headers.</span></span>
            <Switch checked={supportPromptCacheKey} onCheckedChange={(checked) => setSupportPromptCacheKey(checked)} disabled={pending} aria-label="Session prompt cache keys" />
          </div>
          <div className="flex items-start justify-between gap-3 border-t pt-2">
            <span className="grid gap-0.5"><span className="text-sm font-medium">Remove prompt cache options</span><span className="text-xs text-muted-foreground">Removes prompt_cache_options for providers that reject it. Cache keys are unaffected.</span></span>
            <Switch checked={stripPromptCacheOptions} onCheckedChange={setStripPromptCacheOptions} disabled={pending} aria-label="Remove prompt cache options" />
          </div>
          {protocol === "openai-responses" && <div className="flex items-start justify-between gap-3 border-t pt-2">
            <span className="grid gap-0.5"><span className="text-sm font-medium">Reasoning summaries</span><span className="text-xs text-muted-foreground">Asks the upstream for thinking summaries. Request and model settings take priority.</span></span>
            <Switch checked={reasoningSummaries} onCheckedChange={(checked) => setReasoningSummaries(checked)} disabled={pending} aria-label="Reasoning summaries" />
          </div>}
        </div>}
        <ProviderHeaders provider={provider} />
      </div>
      <DialogFooter><FormSubmitButton pending={pending} idleLabel={provider ? "Update provider" : "Save provider"} pendingLabel={provider ? "Updating provider..." : "Saving provider..."} /></DialogFooter>
    </form>
  )
}
