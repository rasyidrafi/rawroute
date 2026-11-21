import { useState } from "react"
import useSWR from "swr"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button } from "@rawroute/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import type { CanonicalModelSummary, CatalogPricingInput, ModelEditorDetail, PricingContextTier, PricingJob, PricingRates, PricingServiceTier } from "../../contracts"
import { ServiceTierEditor } from "./service-tier-editor"

export const rateFields = [["inputMicrosPerMillion", "Input"], ["outputMicrosPerMillion", "Output"], ["cacheReadMicrosPerMillion", "Cache read"], ["cacheCreationMicrosPerMillion", "Cache creation"]] as const
export type PricingDraft = { rates: PricingRates; contextTiers: PricingContextTier[]; serviceTiers: PricingServiceTier[] }
const emptyRates = () => Object.fromEntries(rateFields.map(([key]) => [key, NaN])) as unknown as PricingRates
export function initialPricing(detail?: ModelEditorDetail): PricingDraft {
  const version = detail?.currentVersion
  return { rates: version ? Object.fromEntries(rateFields.map(([key]) => [key, version[key]])) as unknown as PricingRates : emptyRates(), contextTiers: structuredClone(version?.contextTiers || []), serviceTiers: structuredClone(version?.serviceTiers || []) }
}
function mergeRates(input: Partial<PricingRates>, existing?: PricingRates): PricingRates {
  return Object.fromEntries(rateFields.map(([key]) => [key, input[key] ?? existing?.[key] ?? NaN])) as unknown as PricingRates
}
export function importCatalog(input: CatalogPricingInput, current: PricingDraft): PricingDraft {
  const contextTiers = input.contextTiers.map(tier => ({ id: tier.id, thresholdTokens: tier.thresholdTokens, ...mergeRates(tier, current.contextTiers.find(item => item.thresholdTokens === tier.thresholdTokens)) }))
  const serviceTiers = input.serviceTiers.map(tier => {
    const previous = current.serviceTiers.find(item => item.serviceTier === tier.serviceTier)
    return { serviceTier: tier.serviceTier, source: "catalog" as const, ...mergeRates(tier, previous), ...(tier.multiplier === undefined ? {} : { multiplier: tier.multiplier }), contextTiers: tier.contextTiers.map(context => ({ id: context.id, thresholdTokens: context.thresholdTokens, ...mergeRates(context, previous?.contextTiers.find(item => item.thresholdTokens === context.thresholdTokens)) })) }
  })
  return { rates: mergeRates(input.pricing, current.rates), contextTiers, serviceTiers }
}
function RateInputs({ rates, onChange, prefix }: { rates: PricingRates; onChange: (rates: PricingRates) => void; prefix: string }) {
  return <div className="grid gap-3 sm:grid-cols-2">{rateFields.map(([key, label]) => <label key={key} className="grid gap-2 text-sm font-medium"><span>{label}</span><div className="flex h-10 items-center rounded-md border bg-background"><span className="flex h-full items-center border-r px-3 text-muted-foreground">$</span><Input variant="inline" className="h-full" aria-label={`${prefix} ${label}`} type="number" min="0" step="any" placeholder="Enter rate" value={Number.isFinite(rates[key]) ? rates[key] / 1_000_000 : ""} onChange={event => onChange({ ...rates, [key]: event.target.value === "" ? NaN : Math.round(Number(event.target.value) * 1_000_000) })} /></div></label>)}</div>
}
function rateText(value: number) { return Number.isFinite(value) ? `$${value / 1_000_000}` : "not set" }
function scheduleValues(draft: PricingDraft) {
  const result = new Map<string, string>()
  function addRates(label: string, rates: PricingRates) { for (const [key, name] of rateFields) result.set(`${label} ${name}`, rateText(rates[key])) }
  addRates("Standard", draft.rates)
  for (const tier of draft.contextTiers) addRates(`Context ${tier.thresholdTokens}`, tier)
  for (const tier of draft.serviceTiers) {
    const label = `Service ${tier.serviceTier}`
    result.set(`${label} method`, tier.multiplier === undefined ? "rates" : `×${tier.multiplier}`)
    const scale = (rates: PricingRates) => Object.fromEntries(rateFields.map(([key]) => [key, Math.round(rates[key] * tier.multiplier!)])) as unknown as PricingRates
    addRates(label, tier.multiplier === undefined ? tier : scale(draft.rates))
    const contexts = tier.multiplier === undefined ? tier.contextTiers : draft.contextTiers.map(context => ({ ...context, ...scale(context) }))
    for (const context of contexts) addRates(`${label} context ${context.thresholdTokens}`, context)
  }
  return result
}
export function catalogChanges(draft: PricingDraft, input: CatalogPricingInput) {
  const before = scheduleValues(draft)
  const after = scheduleValues(importCatalog(input, draft))
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(key => {
    const oldValue = before.get(key) ?? "not configured"
    const newValue = after.get(key) ?? "removed"
    return oldValue === newValue ? [] : [`${key}: ${oldValue} → ${newValue}`]
  })
}
export function PricingEditor({ draft, onChange, catalog, detail }: { draft: PricingDraft; onChange: (draft: PricingDraft) => void; catalog?: CanonicalModelSummary; detail?: ModelEditorDetail }) {
  const [preview, setPreview] = useState(false)
  const input = catalog?.pricingInput
  return <div className="grid gap-4"><p className="text-sm">USD per million tokens. Blank rates are not zero.</p><RateInputs rates={draft.rates} prefix="Standard" onChange={rates => onChange({ ...draft, rates })} />
    {input && <Button type="button" variant="outline" onClick={() => setPreview(true)}>Use catalog rates</Button>}
    <fieldset className="grid gap-3 rounded-lg border p-3"><legend className="px-1 text-sm font-medium">Context pricing</legend>{draft.contextTiers.map(tier => <div key={tier.id} className="grid gap-2 rounded-md border p-3"><label className="grid gap-1 text-xs">From input tokens<Input aria-label="Context threshold" type="number" min="1" placeholder="e.g. 128000" value={Number.isFinite(tier.thresholdTokens) ? tier.thresholdTokens : ""} onChange={event => onChange({ ...draft, contextTiers: draft.contextTiers.map(item => item.id === tier.id ? { ...item, thresholdTokens: event.target.valueAsNumber } : item) })} /></label><RateInputs prefix={`Context ${tier.thresholdTokens}`} rates={tier} onChange={rates => onChange({ ...draft, contextTiers: draft.contextTiers.map(item => item.id === tier.id ? { ...item, ...rates } : item) })} /><Button type="button" variant="ghost" onClick={() => onChange({ ...draft, contextTiers: draft.contextTiers.filter(item => item.id !== tier.id) })}>Remove context tier</Button></div>)}<Button type="button" variant="outline" onClick={() => onChange({ ...draft, contextTiers: [...draft.contextTiers, { id: crypto.randomUUID(), thresholdTokens: 32000, ...draft.rates }] })}>Add context tier</Button></fieldset>
    <ServiceTierEditor tiers={draft.serviceTiers} standard={draft.rates} contexts={draft.contextTiers} onChange={serviceTiers => onChange({ ...draft, serviceTiers })} disabled={false} />
    {detail?.currentVersion && <Reprice modelId={detail.model.id} versionId={detail.currentVersion.id} version={detail.currentVersion.version} />}
    <Dialog open={preview} onOpenChange={setPreview}><DialogContent><DialogHeader><DialogTitle>Review catalog rates</DialogTitle><DialogDescription>Applying changes this draft only. Missing tiers will be removed.</DialogDescription></DialogHeader><div className="grid gap-2 text-xs">{input && (catalogChanges(draft, input).length ? catalogChanges(draft, input).map(line => <p key={line}>{line}</p>) : <p>No rate changes.</p>)}<p>Catalog rates not provided retain matching local values.</p></div><DialogFooter><Button type="button" variant="outline" onClick={() => setPreview(false)}>Cancel</Button><Button type="button" onClick={() => { if (input) onChange(importCatalog(input, draft)); setPreview(false) }}>Apply to draft</Button></DialogFooter></DialogContent></Dialog>
  </div>
}
function Reprice({ modelId, versionId, version }: { modelId: string; versionId: string; version: number }) {
  const { apiPost, fetcher } = useDashboardApi()
  const [open, setOpen] = useState(false)
  const [job, setJob] = useState<PricingJob>()
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const { data } = useSWR<{ job: PricingJob }>(job && (job.status === "queued" || job.status === "running") ? `/api/admin/model-pricing/jobs/${encodeURIComponent(job.id)}` : null, fetcher, { refreshInterval: 2000 })
  const status = data?.job || job
  function start() {
    setPending(true)
    void apiPost<{ job: PricingJob }>("/api/admin/model-pricing/jobs", { modelId, versionId }).then(result => { setJob(result.job); setOpen(false) }, cause => setError(cause instanceof Error ? cause.message : "Unable to start repricing.")).finally(() => setPending(false))
  }
  return <div className="grid gap-2"><Button type="button" variant="outline" onClick={() => { setError(""); setOpen(true) }}>Reprice historical usage</Button>{status && <p role="status" className="text-xs">{status.status}: {status.processedEvents} / {status.totalEvents}{status.error && ` — ${status.error}`}</p>}<Dialog open={open} onOpenChange={setOpen}><DialogContent><DialogHeader><DialogTitle>Reprice historical usage?</DialogTitle><DialogDescription>Use saved pricing version {version} for this model’s historical usage. Unsaved draft changes are not included.</DialogDescription></DialogHeader>{error && <p role="alert">{error}</p>}<DialogFooter><Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button><Button type="button" disabled={pending} onClick={() => void start()}>Reprice</Button></DialogFooter></DialogContent></Dialog></div>
}
