import { TestTube2Icon, HistoryIcon, RefreshCwIcon, SaveIcon, XIcon } from "lucide-react"
import { useRef, useState } from "react"
import { RequestPolicyFields } from "./request-policy-fields"
import { CanonicalModelPicker, CanonicalPreviewSkeleton } from "./canonical-model-picker"
import { toast } from "sonner"
import useSWR from "swr"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button } from "@rawroute/ui/button"
import { Skeleton } from "@rawroute/ui/skeleton"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import { FormField } from "@rawroute/ui/resource-feedback"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rawroute/ui/tabs"
import { Textarea } from "@rawroute/ui/textarea"
import {protocolLabels,protocolPaths,type Protocol} from "../../contracts/domain"
import type { CanonicalModelSummary, Model, Provider } from "../../contracts/domain"
import type { ModelEditorDetail, ModelEditorSave } from "../../contracts/model-editor"
import { scheduleValues, initialPricing, importCatalog, PricingEditor, rateFields, type PricingDraft } from "./model-editor-pricing"


/** Reusable dialog content: caller supplies a local provider/model and closes or refreshes after save. */
export function ModelEditor({ provider, model, onCancel, onSaved }: { provider: Provider; model: Model | null; onCancel: () => void; onSaved: () => Promise<void> }) {
  const { fetcher } = useDashboardApi()
  const query = model ? `/api/admin/model-editor?${new URLSearchParams({ providerId: provider.id, modelId: model.id })}` : null
  const { data, error, mutate } = useSWR<ModelEditorDetail>(query, fetcher)
  if (model && error) return <><DialogHeader><DialogTitle>Configure model</DialogTitle><DialogDescription>Could not load this model.</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" onClick={onCancel}><XIcon />Cancel</Button><Button onClick={() => void mutate()}><RefreshCwIcon />Retry</Button></DialogFooter></>
  if (model && !data) return <ModelEditorSkeleton lockedProtocol={provider.prefix === "codex"} model={model} onCancel={onCancel} />
  return <EditorDraft provider={provider} detail={data} onCancel={onCancel} onSaved={async () => { await mutate(); await onSaved() }} />
}

function ModelEditorSkeleton({ model, onCancel, lockedProtocol }: { lockedProtocol:boolean; model: Model; onCancel: () => void }) {
  const field = (label: string) => <div className="grid gap-2"><span className="text-sm font-medium">{label}</span><Skeleton className="h-9 w-full" /></div>
  return <div className="grid gap-4" aria-busy="true" aria-label="Loading model settings">
    <DialogHeader><DialogTitle>Configure model</DialogTitle><DialogDescription>Changes apply to future requests.</DialogDescription></DialogHeader>
    <Tabs defaultValue="catalog" spacing="comfortable">
      <TabsList><TabsTrigger disabled value="catalog">Catalog</TabsTrigger><TabsTrigger disabled value="pricing">Pricing</TabsTrigger><TabsTrigger disabled value="defaults">Request defaults</TabsTrigger></TabsList>
      <TabsContent value="catalog" spacing="stack">
        {model.source !== "discovered" && <><div className="grid gap-4 sm:grid-cols-2">{field("Model name")}{field("Gateway model ID")}</div>{field("Upstream model ID")}</>}
        {!lockedProtocol && <div className="grid gap-2"><span className="text-sm font-medium">Upstream protocol</span><Skeleton className="h-9 w-full" /></div>}
        <div className="space-y-2"><div className="text-sm font-medium">Canonical upstream</div><div className="text-xs text-muted-foreground">Select a models.dev reference. Edit local rates in Pricing.</div><Skeleton className="h-12 w-full" /></div>
        {model.catalogReference?.source === "models.dev" && <CanonicalPreviewSkeleton />}
      </TabsContent>
    </Tabs>
    <DialogFooter><Button variant="outline" className="sm:mr-auto" disabled><HistoryIcon />Save &amp; reprice…</Button><Button variant="outline" onClick={onCancel}><XIcon />Cancel</Button><Button disabled><SaveIcon />Save</Button></DialogFooter>
  </div>
}

function linkedCatalogQuery(reference: Model["catalogReference"] | null, selected?: CanonicalModelSummary) {
  return reference?.source === "models.dev" && reference.id !== selected?.id ? `/api/admin/model-pricing?${new URLSearchParams({ catalog: "models.dev", modelId: reference.id })}` : null
}

function EditorDraft({ provider, detail, onCancel, onSaved }: { provider: Provider; detail?: ModelEditorDetail; onCancel: () => void; onSaved: () => Promise<void> }) {
  const { apiPost } = useDashboardApi()
  const model = detail?.model
  const [protocol,setProtocol] = useState<Protocol | "inherit">(model?.protocolOverride ?? "inherit")
  const effective = protocol === "inherit" ? provider.protocol : protocol
  const discovered = model?.source === "discovered"
  const [name, setName] = useState(model?.name || "")
  const [gateway, setGateway] = useState(() => (model?.gatewayModelId || model?.id || "").replace(`${provider.prefix}/`, ""))
  const [upstream, setUpstream] = useState(model?.upstreamModel || "")
  const [reference, setReference] = useState(model?.catalogReference || null)
  const [reasoning, setReasoning] = useState(model?.requestDefaults?.reasoning ?? null)
  const [tier,setTier]=useState(model?.requestDefaults?.serviceTier||"inherit")
  const [payload, setPayload] = useState(model?.requestDefaults?.payload ? JSON.stringify(model.requestDefaults.payload, null, 2) : "")
  const {pricing,setDraft,selectCatalog,pricingOrigin,catalog,loadingPreview} = usePricingSelection(detail,reference,setReference)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [original] = useState(()=>initialPricing(detail))
  const changed = pricesDiffer(original,pricing)
  const submit = (reprice:boolean) => submitModelEditor({provider,model,discovered,name,gateway,upstream,protocol,reference,reasoning,tier,payload,pricing,ratesChanged: changed && (pricingOrigin.current === 'edited' || isCompletePricing(pricing)), ...(reprice ? {repriceFromVersion:detail?.currentVersion?.id ?? null}:{}),apiPost,onSaved,setError,setPending})
  return <form className="grid gap-4" onSubmit={event=>{event.preventDefault();void submit(false)}}><DialogHeader><DialogTitle>{model ? "Configure model" : "Add model"}</DialogTitle><DialogDescription>Changes apply to future requests.</DialogDescription></DialogHeader><Tabs defaultValue="catalog" spacing="comfortable"><TabsList><TabsTrigger value="catalog">Catalog</TabsTrigger><TabsTrigger value="pricing">Pricing</TabsTrigger><TabsTrigger value="defaults">Request defaults</TabsTrigger></TabsList><TabsContent value="catalog" spacing="stack">
    <IdentityFields {...{ discovered, name, setName, gateway, setGateway, upstream, setUpstream, prefix: provider.prefix }} />
    {provider.prefix !== 'codex' && <ProtocolField value={protocol} inherited={provider.protocol} onChange={setProtocol}/>}
    <CanonicalModelPicker linkedName={reference?.name} loadingPreview={loadingPreview} canonicalModel={catalog ?? null} canonicalModelId={reference?.id || ""} setCanonicalModel={selectCatalog} />
    </TabsContent><TabsContent value="pricing" spacing="stack"><PricingEditor effective={effective} reference={reference ? `${reference.source} · ${reference.id}` : undefined} loading={loadingPreview} draft={pricing} onChange={setDraft} catalog={catalog} /></TabsContent><TabsContent value="defaults" spacing="stack"><div className="grid gap-3 rounded-lg border bg-muted/10 p-3"><RequestPolicyFields reasoning={reasoning} tier={tier} tiers={pricing.serviceTiers.map(t=>t.serviceTier)} onReasoning={setReasoning} onTier={setTier}/><details className="rounded-md border bg-background"><summary className="cursor-pointer px-3 py-2 text-sm font-medium">Additional payload</summary><div className="p-3"><Textarea aria-label="Additional request defaults (JSON)" value={payload} onChange={event=>setPayload(event.target.value)} placeholder='{"temperature": 0.3}'/></div></details><ModelTest model={model} reasoning={reasoning} tier={tier} payload={payload}/></div></TabsContent></Tabs>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<EditorActions existing={Boolean(model)} changed={changed} pricing={pricing} pending={pending} onCancel={onCancel} reprice={()=>void submit(true)}/></form>
}

function ModelTest({model,reasoning,tier,payload}:{model?:Model;reasoning:NonNullable<Model['requestDefaults']>['reasoning']|null;tier:string;payload:string}) {
  const [testing,setTesting]=useState(false)
  const {apiPost}=useDashboardApi()
  return <div className="flex justify-end"><Button type="button" variant="outline" title={!model?"Save the model before testing it.":undefined} disabled={!model||testing} onClick={async()=>{setTesting(true);try{const {result}=await apiPost<{result:{status:string;message:string}}>("/api/admin/combos/test",{modelDraft:true,member:{modelId:model?.gatewayModelId||model?.id,reasoning,serviceTier:tier,customPayload:payload.trim()?JSON.parse(payload):undefined}});if(result.status==='verified')toast.success('Model accepted the test request');else toast.error(result.message)}catch(cause){toast.error(cause instanceof Error?cause.message:'Test failed')}finally{setTesting(false)}}}><TestTube2Icon/>{testing?'Testing…':'Test model'}</Button></div>
}

function EditorActions({existing,changed,pricing,pending,onCancel,reprice}:{existing:boolean;changed:boolean;pricing:PricingDraft;pending:boolean;onCancel:()=>void;reprice:()=>void}){
  const [confirm,setConfirm] = useState(false)
  return <><DialogFooter>{existing && <Button type="button" variant="outline" className="sm:mr-auto" disabled={!changed||!validPricing(pricing)||pending} onClick={()=>setConfirm(true)}><HistoryIcon />Save &amp; reprice…</Button>}<Button type="button" variant="outline" disabled={pending} onClick={onCancel}><XIcon />Cancel</Button><Button type="submit" disabled={pending}><SaveIcon />{pending ? "Saving…" : "Save"}</Button></DialogFooter><Dialog open={confirm} onOpenChange={setConfirm}><DialogContent><DialogHeader><DialogTitle>Save and reprice history?</DialogTitle><DialogDescription>Save all changes to this model, then recalculate its historical usage costs in the background using the newly saved rates. You can close the editor while this runs.</DialogDescription></DialogHeader><DialogFooter><Button type="button" variant="outline" onClick={()=>setConfirm(false)}><XIcon />Cancel</Button><Button type="button" disabled={pending} onClick={()=>{setConfirm(false);reprice()}}><HistoryIcon />Save &amp; start repricing</Button></DialogFooter></DialogContent></Dialog></>
}
function usePricingSelection(detail:ModelEditorDetail|undefined,reference:Model['catalogReference']|null,setReference:(v:NonNullable<Model['catalogReference']>|null)=>void){
  const {fetcher}=useDashboardApi()
  const [pricing, setPricing] = useState(() => initialPricing(detail))
  const pricingOrigin = useRef<"none" | "prefill" | "edited">("none")
  const [selectedCatalog, setSelectedCatalog] = useState<CanonicalModelSummary>()
  const { data: linkedCatalog, isLoading: loadingPreview } = useSWR<{ models: CanonicalModelSummary[] }>(linkedCatalogQuery(reference, selectedCatalog), fetcher)
  const selectCatalog=(item:CanonicalModelSummary|null)=>{ setReference(item ? { id: item.id, source: "models.dev", name: item.name, provider: item.provider } : null); setSelectedCatalog(item ?? undefined); if (!item && pricingOrigin.current === "prefill") { setPricing(initialPricing(detail)); pricingOrigin.current = "none" } else if (item && !detail?.currentVersion && pricingOrigin.current !== "edited") { setPricing(item.pricingInput ? importCatalog(item.pricingInput, initialPricing(detail)) : initialPricing(detail)); pricingOrigin.current = item.pricingInput ? "prefill" : "none" } }
  return {pricing,pricingOrigin,loadingPreview,selectCatalog,setDraft:(value:PricingDraft)=>{setPricing(value);pricingOrigin.current='edited'},catalog: reference ? selectedCatalog?.id===reference.id ? selectedCatalog : linkedCatalog?.models.find(item=>item.id===reference.id) : undefined}
}
function ProtocolField({value,inherited,onChange}:{value:Protocol|'inherit';inherited:Protocol;onChange:(v:Protocol|'inherit')=>void}) {
  const items={inherit:`Use provider default · ${protocolLabels[inherited]}`,...protocolLabels}
  return <FormField label="Upstream protocol"><Select value={value} items={items} onValueChange={v=>v&&onChange(v)}><SelectTrigger className="w-full" aria-label="Upstream protocol"><SelectValue /></SelectTrigger><SelectContent>{Object.entries(items).map(([id,label])=><SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectContent></Select><span className="text-xs font-normal text-muted-foreground">{value==='inherit'?'Follows provider changes.':'Override for this model only.'} Upstream endpoint: <code>{protocolPaths[value==='inherit'?inherited:value]}</code></span></FormField>
}
function pricesDiffer(original:PricingDraft,current:PricingDraft){const before=scheduleValues(original),after=scheduleValues(current);return before.size!==after.size||[...before].some(([k,v])=>after.get(k)!==v)}
function validPricing(draft:PricingDraft){try{validatePricingDraft(draft);return true}catch{return false}}
function IdentityFields({ discovered, name, setName, gateway, setGateway, upstream, setUpstream, prefix }: { discovered: boolean; name: string; setName: (value: string) => void; gateway: string; setGateway: (value: string) => void; upstream: string; setUpstream: (value: string) => void; prefix: string }) {
    return <>{!discovered && <><div className="grid gap-4 sm:grid-cols-2"><FormField label="Model name"><Input aria-label="Model name" value={name} placeholder="GPT-4.1 mini" onChange={event => setName(event.target.value)} required /></FormField><FormField label="Gateway model ID"><div className="flex h-9 overflow-hidden rounded-lg border border-input focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"><span className="flex shrink-0 items-center border-r bg-muted px-3 font-mono text-sm text-muted-foreground">{prefix}/</span><Input variant="code" className="h-full" value={gateway} placeholder="fast" onChange={event => setGateway(event.target.value)} required /></div></FormField></div><FormField label="Upstream model ID"><Input value={upstream} placeholder="gpt-4.1-mini" onChange={event => setUpstream(event.target.value)} required /></FormField></>}</>
}

type SubmitProps = { tier:string; protocol:Protocol|"inherit"; repriceFromVersion?:string|null; provider: Provider; model?: Model; discovered: boolean; name: string; gateway: string; upstream: string; reference: Model["catalogReference"] | null; reasoning: NonNullable<NonNullable<Model["requestDefaults"]>["reasoning"]> | null; payload: string; pricing: PricingDraft; ratesChanged: boolean; apiPost: ReturnType<typeof useDashboardApi>["apiPost"]; onSaved: () => Promise<void>; setError: (value: string) => void; setPending: (value: boolean) => void }
async function submitModelEditor({ protocol, repriceFromVersion, provider, model, discovered, name, gateway, upstream, reference, reasoning, tier, payload, pricing, ratesChanged, apiPost, onSaved, setError, setPending }: SubmitProps) {
    setError("")
    try {
      let parsed: unknown = null
      if (payload.trim()) { try { parsed = JSON.parse(payload) } catch { throw new Error("Enter valid JSON for request defaults.") } }
      if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("Request defaults must be a JSON object.")
      const patch: ModelEditorSave & { providerId: string } = { providerId: provider.id, repriceFromVersion, ...(model ? { modelId: model.id } : {}), identity: discovered ? {} : { name, gatewayModelId: `${provider.prefix}/${gateway}`, upstreamModel: upstream }, patch: {protocolOverride:protocol==="inherit"?null:protocol, catalogReference: reference, requestDefaults: { reasoning, serviceTier:tier==="inherit"?null:tier, payload: parsed as Record<string, unknown> | null } } }
      if (ratesChanged) {
        validatePricingDraft(pricing)
        patch.patch.pricing = pricing
      }
      setPending(true)
      await apiPost("/api/admin/model-editor", patch)
      if (repriceFromVersion !== undefined) toast.success("Model saved. Historical repricing queued.")
      await onSaved()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to save model.") }
    finally { setPending(false) }
  }

export function validatePricingDraft(pricing: PricingDraft) {
  const check = (rates: PricingDraft["rates"], label: string) => {
    const missing = rateFields.find(([key]) => !Number.isFinite(rates[key]) || rates[key] < 0)
    if (missing) throw new Error(`${label}: enter a non-negative ${missing[1].toLowerCase()} rate. Use 0 for a free rate.`)
  }
  for (const rows of [pricing.contextTiers,...pricing.serviceTiers.filter(t=>t.multiplier===undefined).map(t=>t.contextTiers)]) if (new Set(rows.map(row=>row.thresholdTokens)).size!==rows.length) throw new Error("Context thresholds must be unique.")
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
