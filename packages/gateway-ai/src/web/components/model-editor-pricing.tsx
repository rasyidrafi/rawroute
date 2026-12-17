import { formatModelRate } from "../../contracts/usage-display"
import { CheckIcon, ClipboardListIcon, XIcon } from "lucide-react"
import { useState } from "react"
import { Skeleton } from "@rawroute/ui/skeleton"
import { Button } from "@rawroute/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { RateInputs, rateFields } from "./model-rate-inputs"
export { rateFields } from "./model-rate-inputs"
import type { CanonicalModelSummary, CatalogPricingInput, ModelEditorDetail, PricingContextTier, Protocol, PricingRates, PricingServiceTier } from "../../contracts"
import { TierPanels } from "./model-pricing-panels"

export type PricingDraft = { rates: PricingRates; contextTiers: PricingContextTier[]; serviceTiers: PricingServiceTier[] }
const emptyRates = () => Object.fromEntries(rateFields.map(([key]) => [key, NaN])) as unknown as PricingRates
export function initialPricing(detail?: ModelEditorDetail): PricingDraft {
  const version = detail?.currentVersion
  return { rates: version ? Object.fromEntries(rateFields.map(([key]) => [key, version[key]])) as unknown as PricingRates : emptyRates(), contextTiers: structuredClone(version?.contextTiers || []), serviceTiers: structuredClone(version?.serviceTiers || []) }
}
function mergeRates(input: Partial<PricingRates>, existing?: PricingRates): PricingRates {
  return Object.fromEntries(rateFields.map(([key]) => [key, input[key] ?? (Number.isFinite(existing?.[key]) ? existing![key] : 0)])) as unknown as PricingRates
}
export function importCatalog(input: CatalogPricingInput, current: PricingDraft): PricingDraft {
  const contextTiers = input.contextTiers.map(tier => ({ id: tier.id, thresholdTokens: tier.thresholdTokens, ...mergeRates(tier, current.contextTiers.find(item => item.thresholdTokens === tier.thresholdTokens)) }))
  const serviceTiers = input.serviceTiers.map(tier => {
    const previous = current.serviceTiers.find(item => item.serviceTier === tier.serviceTier)
    return { serviceTier: tier.serviceTier, source: "catalog" as const, ...mergeRates(tier, previous), ...(tier.multiplier === undefined ? {} : { multiplier: tier.multiplier }), contextTiers: tier.contextTiers.map(context => ({ id: context.id, thresholdTokens: context.thresholdTokens, ...mergeRates(context, previous?.contextTiers.find(item => item.thresholdTokens === context.thresholdTokens)) })) }
  })
  return { rates: mergeRates(input.pricing, current.rates), contextTiers, serviceTiers }
}
function rateText(value: number | string) { return typeof value === "number" ? formatModelRate(value) : value }
export function scheduleValues(draft: PricingDraft) {
  const result = new Map<string, string | number>()
  function addRates(label: string, rates: PricingRates) { for (const [key, name] of rateFields) result.set(`${label} ${name}`, Number.isFinite(rates[key]) ? rates[key] : "not set") }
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
    return oldValue === newValue ? [] : [`${key}: ${rateText(oldValue)} → ${rateText(newValue)}`]
  })
}
function comparisonStatus(hasRates:boolean,input:CatalogPricingInput|undefined,different:boolean){
  if (!hasRates) return 'No local rates set'
  if (!input) return 'Local pricing'
  if (different) return 'Custom rates'
  return rateFields.some(([key])=>input.pricing[key]==null) ? 'Published rates match' : 'Rates match catalog'
}
export function PricingEditor({ effective, draft, onChange, catalog, reference, loading, readOnly = false }: { effective:Protocol; draft: PricingDraft; onChange: (draft: PricingDraft) => void; catalog?: CanonicalModelSummary; reference?: string; loading: boolean; readOnly?: boolean }) {
  const [preview, setPreview] = useState(false)
  const input = catalog?.pricingInput
  const changes=input ? catalogChanges(draft,input) : []
  const hasRates=rateFields.some(([key])=>Number.isFinite(draft.rates[key]))
  return <div className="grid gap-4"><section className="grid gap-2 rounded-lg border bg-muted/20 p-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">{loading ? <Skeleton className="h-4 w-32" aria-label="Loading catalog comparison"/> : comparisonStatus(hasRates,input,changes.length>0)}</h3>{!readOnly && input && changes.length>0 && <Button size="sm" type="button" variant="outline" onClick={()=>setPreview(true)}><ClipboardListIcon />Review catalog rates</Button>}</div><div className="text-xs text-muted-foreground">{reference || 'No catalog reference linked'}</div><p className="text-sm">{readOnly ? 'Rates follow the linked catalog and update when the catalog changes.' : hasRates ? 'Billing uses saved local rates. Catalog updates never change them automatically.' : 'Enter local rates or import published rates from a linked catalog model.'}</p></section>
  <TierPanels draft={draft} onChange={onChange} effective={effective} catalogTiers={input?.serviceTiers.map(t=>t.serviceTier)} readOnly={readOnly} standard={<section className="grid gap-3"><p className="text-xs text-muted-foreground">USD per million tokens. Blank rates are not zero. Unpublished catalog rates default to zero when no local rate exists.</p><RateInputs rates={draft.rates} prefix="Standard" onChange={rates=>onChange({...draft,rates})} catalogRates={input?.pricing} readOnly={readOnly}/></section>} />
    <Dialog open={preview} onOpenChange={setPreview}><DialogContent><DialogHeader><DialogTitle>Review catalog rates</DialogTitle><DialogDescription>Applying changes this draft only. Missing tiers will be removed.</DialogDescription></DialogHeader><div className="grid gap-2 text-xs">{input && (changes.length ? changes.map(line => <p key={line}>{line}</p>) : <p>No rate changes.</p>)}<p>Unpublished rates keep matching local values, or default to zero if none are set. Zero rates are billed at no charge.</p>{input?.serviceTiers.some(tier => tier.multiplier !== undefined) && <p>Multiplier tiers use the standard rates, replacing existing tier rates even when the catalog does not publish them.</p>}</div><DialogFooter><Button type="button" variant="outline" onClick={() => setPreview(false)}><XIcon />Cancel</Button><Button type="button" onClick={() => { if (input) onChange(importCatalog(input, draft)); setPreview(false) }}><CheckIcon />Apply to draft</Button></DialogFooter></DialogContent></Dialog>
  </div>
}
