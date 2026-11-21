import { useRef, useState, type FormEvent } from "react"
import { standardReasoningEfforts } from "../../contracts/combo-reasoning"
import { CanonicalModelPicker, CanonicalPreviewSkeleton } from "./canonical-model-picker"
import useSWR from "swr"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button } from "@rawroute/ui/button"
import { Skeleton } from "@rawroute/ui/skeleton"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import { FormField } from "@rawroute/ui/resource-feedback"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rawroute/ui/tabs"
import { Textarea } from "@rawroute/ui/textarea"
import type { CanonicalModelSummary, Model, Provider } from "../../contracts/domain"
import type { ModelEditorDetail, ModelEditorSave } from "../../contracts/model-editor"
import { initialPricing, importCatalog, PricingEditor, rateFields, type PricingDraft } from "./model-editor-pricing"


/** Reusable dialog content: caller supplies a local provider/model and closes or refreshes after save. */
export function ModelEditor({ provider, model, onCancel, onSaved }: { provider: Provider; model: Model | null; onCancel: () => void; onSaved: () => Promise<void> }) {
  const { fetcher } = useDashboardApi()
  const query = model ? `/api/admin/model-editor?${new URLSearchParams({ providerId: provider.id, modelId: model.id })}` : null
  const { data, error, mutate } = useSWR<ModelEditorDetail>(query, fetcher)
  if (model && error) return <><DialogHeader><DialogTitle>Configure model</DialogTitle><DialogDescription>Could not load this model.</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" onClick={onCancel}>Cancel</Button><Button onClick={() => void mutate()}>Retry</Button></DialogFooter></>
  if (model && !data) return <ModelEditorSkeleton model={model} onCancel={onCancel} />
  return <EditorDraft provider={provider} detail={data} onCancel={onCancel} onSaved={async () => { await mutate(); await onSaved() }} />
}

function ModelEditorSkeleton({ model, onCancel }: { model: Model; onCancel: () => void }) {
  const field = (label: string) => <div className="grid gap-2"><span className="text-sm font-medium">{label}</span><Skeleton className="h-9 w-full" /></div>
  return <div className="grid gap-4" aria-busy="true" aria-label="Loading model settings">
    <DialogHeader><DialogTitle>Configure model</DialogTitle><DialogDescription>Changes apply to future requests.</DialogDescription></DialogHeader>
    <Tabs defaultValue="catalog" spacing="comfortable">
      <TabsList><TabsTrigger disabled value="catalog">Catalog</TabsTrigger><TabsTrigger disabled value="pricing">Pricing</TabsTrigger><TabsTrigger disabled value="defaults">Request defaults</TabsTrigger></TabsList>
      <TabsContent value="catalog" spacing="stack">
        {model.source !== "discovered" && <><div className="grid gap-4 sm:grid-cols-2">{field("Model name")}{field("Gateway model ID")}</div>{field("Upstream model ID")}</>}
        <div className="space-y-2"><div className="text-sm font-medium">Canonical upstream</div><div className="text-xs text-muted-foreground">Select a models.dev reference. Edit local rates in Pricing.</div><Skeleton className="h-12 w-full" /></div>
        {model.catalogReference?.source === "models.dev" && <CanonicalPreviewSkeleton />}
      </TabsContent>
    </Tabs>
    <DialogFooter><Button variant="outline" onClick={onCancel}>Cancel</Button><Button disabled>Save</Button></DialogFooter>
  </div>
}

function linkedCatalogQuery(reference: Model["catalogReference"] | null, selected?: CanonicalModelSummary) {
  return reference?.source === "models.dev" && reference.id !== selected?.id ? `/api/admin/model-pricing?${new URLSearchParams({ catalog: "models.dev", modelId: reference.id })}` : null
}

function EditorDraft({ provider, detail, onCancel, onSaved }: { provider: Provider; detail?: ModelEditorDetail; onCancel: () => void; onSaved: () => Promise<void> }) {
  const { apiPost, fetcher } = useDashboardApi()
  const model = detail?.model
  const discovered = model?.source === "discovered"
  const [name, setName] = useState(model?.name || "")
  const [gateway, setGateway] = useState(() => (model?.gatewayModelId || model?.id || "").replace(`${provider.prefix}/`, ""))
  const [upstream, setUpstream] = useState(model?.upstreamModel || "")
  const [reference, setReference] = useState(model?.catalogReference || null)
  const [reasoning, setReasoning] = useState(model?.requestDefaults?.reasoning ?? null)
  const [payload, setPayload] = useState(model?.requestDefaults?.payload ? JSON.stringify(model.requestDefaults.payload, null, 2) : "")
  const [pricing, setPricing] = useState(() => initialPricing(detail))
  const pricingOrigin = useRef<"none" | "prefill" | "edited">("none")
  const [selectedCatalog, setSelectedCatalog] = useState<CanonicalModelSummary>()
  const { data: linkedCatalog, isLoading: loadingPreview } = useSWR<{ models: CanonicalModelSummary[] }>(linkedCatalogQuery(reference, selectedCatalog), fetcher)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  return <form className="grid gap-4" onSubmit={event => void submitModelEditor(event, { provider, model, discovered, name, gateway, upstream, reference, reasoning, payload, pricing, ratesChanged: pricingOrigin.current === "edited" || pricingOrigin.current === "prefill" && isCompletePricing(pricing), apiPost, onSaved, setError, setPending })}><DialogHeader><DialogTitle>{model ? "Configure model" : "Add model"}</DialogTitle><DialogDescription>Changes apply to future requests.</DialogDescription></DialogHeader><Tabs defaultValue="catalog" spacing="comfortable"><TabsList><TabsTrigger value="catalog">Catalog</TabsTrigger><TabsTrigger value="pricing">Pricing</TabsTrigger><TabsTrigger value="defaults">Request defaults</TabsTrigger></TabsList><TabsContent value="catalog" spacing="stack">
    <IdentityFields {...{ discovered, name, setName, gateway, setGateway, upstream, setUpstream, prefix: provider.prefix }} />
    <CanonicalModelPicker linkedName={reference?.name} loadingPreview={loadingPreview} canonicalModel={reference ? (selectedCatalog?.id === reference.id ? selectedCatalog : linkedCatalog?.models[0]) ?? null : null} canonicalModelId={reference?.id || ""} setCanonicalModel={item => { setReference(item ? { id: item.id, source: "models.dev", name: item.name, provider: item.provider } : null); setSelectedCatalog(item ?? undefined); if (!item && pricingOrigin.current === "prefill") { setPricing(initialPricing(detail)); pricingOrigin.current = "none" } else if (item && !detail?.currentVersion && pricingOrigin.current !== "edited") { setPricing(item.pricingInput ? importCatalog(item.pricingInput, initialPricing(detail)) : initialPricing(detail)); pricingOrigin.current = item.pricingInput ? "prefill" : "none" } }} />
    </TabsContent><TabsContent value="pricing" spacing="stack"><PricingEditor draft={pricing} onChange={value => { setPricing(value); pricingOrigin.current = "edited" }} catalog={selectedCatalog?.id === reference?.id ? selectedCatalog : linkedCatalog?.models[0]} detail={detail} /></TabsContent><TabsContent value="defaults" spacing="stack"><ReasoningDefault reasoning={reasoning} setReasoning={setReasoning} /><FormField label="Additional request defaults (JSON)"><Textarea aria-label="Additional request defaults (JSON)" value={payload} onChange={event => setPayload(event.target.value)} placeholder='{"temperature": 0.3}' /></FormField></TabsContent></Tabs>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<DialogFooter><Button type="button" variant="outline" disabled={pending} onClick={onCancel}>Cancel</Button><Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save"}</Button></DialogFooter></form>
}

function ReasoningDefault({ reasoning, setReasoning }: { reasoning: NonNullable<NonNullable<Model["requestDefaults"]>["reasoning"]> | null; setReasoning: (value: NonNullable<NonNullable<Model["requestDefaults"]>["reasoning"]> | null) => void }) {
  return <FormField label="Default reasoning effort"><Select value={reasoning?.mode === "override" ? reasoning.effort : "not-set"} items={Object.fromEntries(["not-set", ...standardReasoningEfforts, ...(reasoning?.mode === "override" && reasoning.effort ? [reasoning.effort] : [])].map(value => [value, value === "not-set" ? "Not set" : value === "none" ? "None (explicit effort)" : value]))} onValueChange={value => setReasoning(!value || value === "not-set" ? null : { mode: "override", effort: value })}><SelectTrigger className="w-full" aria-label="Default reasoning effort"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="not-set">Not set</SelectItem>{[...new Set([...standardReasoningEfforts, ...(reasoning?.mode === "override" && reasoning.effort ? [reasoning.effort] : [])])].map(value => <SelectItem key={value} value={value}>{value === "none" ? "None (explicit effort)" : value}</SelectItem>)}</SelectContent></Select><span className="text-xs font-normal text-muted-foreground">Used only when the client omits an effort. Not set leaves the choice to the provider.</span></FormField>
}

function IdentityFields({ discovered, name, setName, gateway, setGateway, upstream, setUpstream, prefix }: { discovered: boolean; name: string; setName: (value: string) => void; gateway: string; setGateway: (value: string) => void; upstream: string; setUpstream: (value: string) => void; prefix: string }) {
    return <>{!discovered && <><div className="grid gap-4 sm:grid-cols-2"><FormField label="Model name"><Input value={name} placeholder="GPT-4.1 mini" onChange={event => setName(event.target.value)} required /></FormField><FormField label="Gateway model ID"><div className="flex h-9 overflow-hidden rounded-lg border border-input focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"><span className="flex shrink-0 items-center border-r bg-muted px-3 font-mono text-sm text-muted-foreground">{prefix}/</span><Input variant="code" className="h-full" value={gateway} placeholder="fast" onChange={event => setGateway(event.target.value)} required /></div></FormField></div><FormField label="Upstream model ID"><Input value={upstream} placeholder="gpt-4.1-mini" onChange={event => setUpstream(event.target.value)} required /></FormField></>}</>
}

type SubmitProps = { provider: Provider; model?: Model; discovered: boolean; name: string; gateway: string; upstream: string; reference: Model["catalogReference"] | null; reasoning: NonNullable<NonNullable<Model["requestDefaults"]>["reasoning"]> | null; payload: string; pricing: PricingDraft; ratesChanged: boolean; apiPost: ReturnType<typeof useDashboardApi>["apiPost"]; onSaved: () => Promise<void>; setError: (value: string) => void; setPending: (value: boolean) => void }
async function submitModelEditor(event: FormEvent, { provider, model, discovered, name, gateway, upstream, reference, reasoning, payload, pricing, ratesChanged, apiPost, onSaved, setError, setPending }: SubmitProps) {
    event.preventDefault(); setError("")
    try {
      let parsed: unknown = null
      if (payload.trim()) { try { parsed = JSON.parse(payload) } catch { throw new Error("Enter valid JSON for request defaults.") } }
      if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("Request defaults must be a JSON object.")
      const patch: ModelEditorSave & { providerId: string } = { providerId: provider.id, ...(model ? { modelId: model.id } : {}), identity: discovered ? {} : { name, gatewayModelId: `${provider.prefix}/${gateway}`, upstreamModel: upstream }, patch: { catalogReference: reference, requestDefaults: { reasoning, payload: parsed as Record<string, unknown> | null } } }
      if (ratesChanged) {
        validatePricingDraft(pricing)
        patch.patch.pricing = pricing
      }
      setPending(true)
      await apiPost("/api/admin/model-editor", patch)
      await onSaved()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to save model.") }
    finally { setPending(false) }
  }

export function validatePricingDraft(pricing: PricingDraft) {
  const check = (rates: PricingDraft["rates"], label: string) => {
    const missing = rateFields.find(([key]) => !Number.isFinite(rates[key]) || rates[key] < 0)
    if (missing) throw new Error(`${label}: enter a non-negative ${missing[1].toLowerCase()} rate. Use 0 for a free rate.`)
  }
  check(pricing.rates, "Standard")
  for (const tier of pricing.contextTiers) {
    if (!Number.isSafeInteger(tier.thresholdTokens) || tier.thresholdTokens < 1) throw new Error("Context threshold must be a positive whole number.")
    check(tier, `Context ${tier.thresholdTokens}`)
  }
  for (const tier of pricing.serviceTiers) {
    if (tier.multiplier !== undefined) { if (!Number.isFinite(tier.multiplier) || tier.multiplier < 0) throw new Error(`${tier.serviceTier}: enter a non-negative multiplier.`); continue }
    check(tier, `Service ${tier.serviceTier}`)
    for (const context of tier.contextTiers) {
      if (!Number.isSafeInteger(context.thresholdTokens) || context.thresholdTokens < 1) throw new Error("Context threshold must be a positive whole number.")
      check(context, `Service ${tier.serviceTier} context ${context.thresholdTokens}`)
    }
  }
}

function isCompletePricing(pricing: PricingDraft) {
  const complete = (rates: PricingDraft["rates"]) => rateFields.every(([key]) => Number.isFinite(rates[key]))
  return complete(pricing.rates) && pricing.contextTiers.every(complete) && pricing.serviceTiers.every(tier => tier.multiplier !== undefined || complete(tier) && tier.contextTiers.every(complete))
}
