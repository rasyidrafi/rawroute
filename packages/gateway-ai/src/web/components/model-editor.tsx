import { useEffect, useRef, useState, type FormEvent } from "react"
import useSWR from "swr"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button } from "@rawroute/ui/button"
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
  if (model && error) return <><DialogHeader><DialogTitle>Configure model</DialogTitle><DialogDescription>Could not load this model.</DialogDescription></DialogHeader><Button onClick={() => void mutate()}>Retry</Button><Button variant="outline" onClick={onCancel}>Cancel</Button></>
  if (model && !data) return <><DialogHeader><DialogTitle>Configure model</DialogTitle><DialogDescription>Loading model…</DialogDescription></DialogHeader><Button variant="outline" onClick={onCancel}>Cancel</Button></>
  return <EditorDraft provider={provider} detail={data} onCancel={onCancel} onSaved={async () => { await mutate(); await onSaved() }} />
}

function EditorDraft({ provider, detail, onCancel, onSaved }: { provider: Provider; detail?: ModelEditorDetail; onCancel: () => void; onSaved: () => Promise<void> }) {
  const { apiPost, apiFetch, fetcher } = useDashboardApi()
  const model = detail?.model
  const discovered = model?.source === "discovered"
  const [name, setName] = useState(model?.name || "")
  const [gateway, setGateway] = useState(() => (model?.gatewayModelId || model?.id || "").replace(`${provider.prefix}/`, ""))
  const [upstream, setUpstream] = useState(model?.upstreamModel || "")
  const [capability, setCapability] = useState(model?.reasoningCapability?.mode || "auto")
  const [efforts, setEfforts] = useState(() => model?.reasoningCapability?.supportedEfforts?.join(", ") || "")
  const [reference, setReference] = useState(model?.catalogReference || null)
  const [search, setSearch] = useState("")
  const [searching, setSearching] = useState(false)
  const [catalog, setCatalog] = useState<CanonicalModelSummary[]>([])
  const [catalogError, setCatalogError] = useState("")
  const [reasoning, setReasoning] = useState<"none" | "inherit" | "provider-default" | "override">(model?.requestDefaults?.reasoning?.mode || "none")
  const [effort, setEffort] = useState(model?.requestDefaults?.reasoning?.effort || "")
  const [payload, setPayload] = useState(model?.requestDefaults?.payload ? JSON.stringify(model.requestDefaults.payload, null, 2) : "")
  const [pricing, setPricing] = useState(() => initialPricing(detail))
  const pricingOrigin = useRef<"none" | "prefill" | "edited">("none")
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [selectedCatalog, setSelectedCatalog] = useState<CanonicalModelSummary>()
  const { data: linkedCatalog } = useSWR<{ models: CanonicalModelSummary[] }>(reference?.source === "models.dev" ? `/api/admin/model-pricing?${new URLSearchParams({ catalog: "models.dev", modelId: reference.id })}` : null, fetcher)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    if (!searching) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ catalog: "models.dev", q: search, limit: "100" })
      void apiFetch<{ models: CanonicalModelSummary[] }>(`/api/admin/model-pricing?${query}`, { signal: controller.signal }).then(result => { setCatalog(result.models); setCatalogError(""); setCatalogLoading(false) }).catch(cause => { if (!controller.signal.aborted) { setCatalogError(cause instanceof Error ? cause.message : "Catalog unavailable"); setCatalogLoading(false) } })
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [apiFetch, search, searching])
  return <form onSubmit={event => void submitModelEditor(event, { provider, model, discovered, name, gateway, upstream, capability, efforts, reference, reasoning, effort, payload, pricing, ratesChanged: pricingOrigin.current === "edited" || pricingOrigin.current === "prefill" && isCompletePricing(pricing), apiPost, onSaved, setError, setPending })}><DialogHeader><DialogTitle>{model ? "Configure model" : "Add model"}</DialogTitle><DialogDescription>Changes apply to future requests.</DialogDescription></DialogHeader><Tabs defaultValue="catalog" className="my-4"><TabsList><TabsTrigger value="catalog">Catalog</TabsTrigger><TabsTrigger value="pricing">Pricing</TabsTrigger><TabsTrigger value="defaults">Request defaults</TabsTrigger></TabsList><TabsContent value="catalog" spacing="stack">
    <CatalogFields {...{ discovered, name, setName, gateway, setGateway, upstream, setUpstream, capability, setCapability, efforts, setEfforts, reference, setReference: (value: NonNullable<Model["catalogReference"]> | null) => { setReference(value); if (!value && pricingOrigin.current === "prefill") { setPricing(initialPricing(detail)); pricingOrigin.current = "none" } }, searching, setSearching, search, setSearch, catalog, catalogError, catalogLoading, onSelect: (item: CanonicalModelSummary) => { setReference({ id: item.id, source: "models.dev", name: item.name, provider: item.provider }); setSelectedCatalog(item); setSearching(false); if (!detail?.currentVersion && pricingOrigin.current !== "edited") { setPricing(item.pricingInput ? importCatalog(item.pricingInput, initialPricing(detail)) : initialPricing(detail)); pricingOrigin.current = item.pricingInput ? "prefill" : "none" } }, onSearch: (value: string) => { setSearch(value); setCatalogLoading(true) }, onSearching: (value: boolean) => { setSearching(value); if (value) setCatalogLoading(true) } }} />
    </TabsContent><TabsContent value="pricing" spacing="stack"><PricingEditor draft={pricing} onChange={value => { setPricing(value); pricingOrigin.current = "edited" }} catalog={selectedCatalog?.id === reference?.id ? selectedCatalog : linkedCatalog?.models[0]} detail={detail} /></TabsContent><TabsContent value="defaults" spacing="stack"><FormField label="Default reasoning"><Select value={reasoning} onValueChange={value => value && setReasoning(value as typeof reasoning)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="none">Not set</SelectItem><SelectItem value="provider-default">Provider default</SelectItem><SelectItem value="inherit">Inherit</SelectItem><SelectItem value="override">Set level</SelectItem></SelectContent></Select></FormField>{reasoning === "override" && <FormField label="Default reasoning level"><Input value={effort} onChange={event => setEffort(event.target.value)} /></FormField>}<FormField label="Additional request defaults (JSON)"><Textarea aria-label="Additional request defaults (JSON)" value={payload} onChange={event => setPayload(event.target.value)} placeholder="{}" /></FormField></TabsContent></Tabs>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<DialogFooter><Button type="button" variant="outline" disabled={pending} onClick={onCancel}>Cancel</Button><Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save"}</Button></DialogFooter></form>
}

type SubmitProps = { provider: Provider; model?: Model; discovered: boolean; name: string; gateway: string; upstream: string; capability: NonNullable<Model["reasoningCapability"]>["mode"]; efforts: string; reference: Model["catalogReference"] | null; reasoning: "none" | "inherit" | "provider-default" | "override"; effort: string; payload: string; pricing: PricingDraft; ratesChanged: boolean; apiPost: ReturnType<typeof useDashboardApi>["apiPost"]; onSaved: () => Promise<void>; setError: (value: string) => void; setPending: (value: boolean) => void }
async function submitModelEditor(event: FormEvent, { provider, model, discovered, name, gateway, upstream, capability, efforts, reference, reasoning, effort, payload, pricing, ratesChanged, apiPost, onSaved, setError, setPending }: SubmitProps) {
    event.preventDefault(); setError("")
    try {
      let parsed: unknown = null
      if (payload.trim()) { try { parsed = JSON.parse(payload) } catch { throw new Error("Enter valid JSON for request defaults.") } }
      if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("Request defaults must be a JSON object.")
      const patch: ModelEditorSave & { providerId: string } = { providerId: provider.id, ...(model ? { modelId: model.id } : {}), identity: discovered ? {} : { name, gatewayModelId: `${provider.prefix}/${gateway}`, upstreamModel: upstream, reasoningCapability: { mode: capability, supportedEfforts: capability === "disabled" ? [] : efforts.split(",").map(value => value.trim().toLowerCase()).filter(Boolean) } }, patch: { catalogReference: reference, requestDefaults: { reasoning: reasoning === "none" ? null : { mode: reasoning, ...(reasoning === "override" ? { effort } : {}) }, payload: parsed as Record<string, unknown> | null } } }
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

function CatalogFields({ discovered, name, setName, gateway, setGateway, upstream, setUpstream, capability, setCapability, efforts, setEfforts, reference, setReference, searching, search, catalog, catalogError, catalogLoading, onSelect, onSearch, onSearching }: CatalogProps) { return <>
    {!discovered && <><FormField label="Model name"><Input value={name} onChange={event => setName(event.target.value)} required /></FormField><FormField label="Gateway model ID"><Input value={gateway} onChange={event => setGateway(event.target.value)} required /></FormField><FormField label="Provider model ID"><Input value={upstream} onChange={event => setUpstream(event.target.value)} required /></FormField><FormField label="Reasoning capability"><Select value={capability} onValueChange={value => value && setCapability(value as typeof capability)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="auto">Auto detect</SelectItem><SelectItem value="enabled">Enabled</SelectItem><SelectItem value="disabled">Disabled</SelectItem></SelectContent></Select></FormField><FormField label="Reasoning levels"><Input value={efforts} onChange={event => setEfforts(event.target.value)} disabled={capability === "disabled"} /></FormField></>}
    <div className="text-sm">Catalog: {reference?.id || "Not linked"}</div><div className="flex gap-2"><Button type="button" variant="outline" onClick={() => onSearching(!searching)}>Choose catalog model</Button>{reference && <Button type="button" variant="outline" onClick={() => setReference(null)}>Unlink</Button>}</div>{searching && <div className="space-y-2"><Input aria-label="Search catalog" value={search} onChange={event => onSearch(event.target.value)} placeholder="Search models.dev" /><div className="max-h-40 overflow-auto">{catalogLoading ? "Loading catalog…" : catalogError || (!catalog.length ? "No models found" : catalog.map(item => <Button key={item.id} type="button" variant="ghost" className="w-full justify-start" onClick={() => onSelect(item)}>{item.id}</Button>))}</div></div>}
</> }

type CatalogProps = { discovered: boolean; name: string; setName: (value: string) => void; gateway: string; setGateway: (value: string) => void; upstream: string; setUpstream: (value: string) => void; capability: NonNullable<Model["reasoningCapability"]>["mode"]; setCapability: (value: NonNullable<Model["reasoningCapability"]>["mode"]) => void; efforts: string; setEfforts: (value: string) => void; reference: Model["catalogReference"] | null; setReference: (value: NonNullable<Model["catalogReference"]> | null) => void; searching: boolean; setSearching: (value: boolean) => void; search: string; setSearch: (value: string) => void; catalog: CanonicalModelSummary[]; catalogError: string; catalogLoading: boolean; onSelect: (item: CanonicalModelSummary) => void; onSearch: (value: string) => void; onSearching: (value: boolean) => void }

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
    for (const context of tier.contextTiers) check(context, `Service ${tier.serviceTier} context ${context.thresholdTokens}`)
  }
}

function isCompletePricing(pricing: PricingDraft) {
  const complete = (rates: PricingDraft["rates"]) => rateFields.every(([key]) => Number.isFinite(rates[key]))
  return complete(pricing.rates) && pricing.contextTiers.every(complete) && pricing.serviceTiers.every(tier => tier.multiplier !== undefined || complete(tier) && tier.contextTiers.every(complete))
}
