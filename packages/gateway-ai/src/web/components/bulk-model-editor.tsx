import { useState } from "react"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button } from "@rawroute/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import type { CanonicalModelSummary, CatalogPricingInput, Model, Provider } from "../../contracts/domain"
import type { ModelEditorDetail, ReviewedModelConfiguration } from "../../contracts/model-editor"
import { catalogChanges, importCatalog, initialPricing, rateFields } from "./model-editor-pricing"
import { validatePricingDraft } from "./model-editor"

type Review = { detail: ModelEditorDetail; target: ReviewedModelConfiguration; changes: string[] }
type Action = "link" | "unlink" | "import"

function completeCatalog(input: CatalogPricingInput) {
  const complete = (rates: Partial<CatalogPricingInput["pricing"]>) => rateFields.every(([key]) => typeof rates[key] === "number" && Number.isFinite(rates[key]))
  return complete(input.pricing) && input.contextTiers.every(complete) && input.serviceTiers.every(tier => tier.multiplier !== undefined ? Number.isFinite(tier.multiplier) : complete(tier) && tier.contextTiers.every(complete))
}

export function BulkModelEditor({ models, providers, onCancel, onSaved }: { models: Model[]; providers: Provider[]; onCancel: () => void; onSaved: () => Promise<void> }) {
  const { apiFetch, apiPost } = useDashboardApi()
  const [action, setAction] = useState<Action>("import")
  const [search, setSearch] = useState("")
  const [catalog, setCatalog] = useState<CanonicalModelSummary[]>([])
  const [link, setLink] = useState<CanonicalModelSummary>()
  const [review, setReview] = useState<Review[]>()
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const [stale, setStale] = useState(false)
  const providerNames = new Map(providers.map(provider => [provider.id, provider.name]))
  async function findCatalog() {
    setPending(true); setError("")
    try { const result = await apiFetch<{ models: CanonicalModelSummary[] }>(`/api/admin/model-pricing?${new URLSearchParams({ catalog: "models.dev", q: search, limit: "100" })}`); setCatalog(result.models) }
    catch { setError("Unable to load catalog. Try again.") }
    finally { setPending(false) }
  }
  async function prepare() {
    setPending(true); setError(""); setReview(undefined); setStale(false)
    try {
      if (action === "link" && !link) throw new Error("Choose a catalog model.")
      const entries = await Promise.all(models.map(async model => {
        const detail = await apiFetch<ModelEditorDetail>(`/api/admin/model-editor?${new URLSearchParams({ providerId: model.providerId, modelId: model.id })}`)
        const reference = detail.model.catalogReference
        const target: ReviewedModelConfiguration = { providerId: model.providerId, modelId: model.id, expected: { catalogReference: reference ? { source: reference.source, id: reference.id } : null, pricingVersionId: detail.currentVersion?.id ?? null }, patch: {} }
        let changes: string[]
        if (action === "import") {
          if (reference?.source !== "models.dev") throw new Error(`${model.name}: link a models.dev catalog model before importing rates.`)
          const result = await apiFetch<{ models: CanonicalModelSummary[] }>(`/api/admin/model-pricing?${new URLSearchParams({ catalog: "models.dev", modelId: reference.id })}`)
          const input = result.models.find(item => item.id === reference.id)?.pricingInput
          if (!input || !completeCatalog(input)) throw new Error(`${model.name}: catalog rates are missing or partial. Import individually instead.`)
          const before = initialPricing(detail)
          const pricing = importCatalog(input, before)
          validatePricingDraft(pricing)
          target.patch.pricing = pricing
          changes = catalogChanges(before, input)
        } else {
          target.patch.catalogReference = action === "unlink" ? null : { source: "models.dev", id: link!.id, name: link!.name, provider: link!.provider }
          changes = [`Catalog: ${reference?.id || "Not linked"} → ${action === "unlink" ? "Not linked" : link!.id}`, "Pricing unchanged."]
        }
        return { detail, target, changes }
      }))
      setReview(entries)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to review models.") }
    finally { setPending(false) }
  }
  async function apply() {
    if (!review) return
    setPending(true); setError("")
    try { await apiPost("/api/admin/model-editor", { reviewedTargets: review.map(entry => entry.target) }) }
    catch { setStale(true); setError("Unable to apply changes. Models may have changed; reload the review before applying again."); return }
    finally { setPending(false) }
    // A refresh failure must not be reported as a failed write or invite a retry.
    await onSaved()
  }
  return <><DialogHeader><DialogTitle>Edit selected models</DialogTitle><DialogDescription>Only the selected local models are affected. Changes apply to future requests.</DialogDescription></DialogHeader>
    <div className="max-h-[65vh] space-y-4 overflow-auto">
      <div className="space-y-1">{models.map(model => <p className="text-sm" key={model.id}>{providerNames.get(model.providerId)} · {model.name} · {model.id}</p>)}</div>
      {!review && <><fieldset className="grid gap-2 text-sm"><legend>Action</legend>{([["import", "Use each model's linked catalog rates"], ["link", "Choose a catalog link"], ["unlink", "Unlink catalog"]] as const).map(([value, label]) => <label key={value} className="flex items-center gap-2"><input type="radio" name="bulk-action" checked={action === value} onChange={() => { setAction(value); setError("") }} />{label}</label>)}</fieldset>
      {action === "link" && <div className="space-y-2"><div className="flex gap-2"><Input aria-label="Search catalog" value={search} onChange={event => setSearch(event.target.value)} /><Button variant="outline" disabled={pending} onClick={() => void findCatalog()}>Search catalog</Button></div>{link && <p>Selected: {link.id}</p>}<div className="max-h-32 overflow-auto">{catalog.map(item => <Button key={item.id} variant="ghost" className="w-full justify-start" onClick={() => setLink(item)}>{item.id}</Button>)}</div></div>}</>}
      {review?.map(entry => <section key={entry.detail.model.id} className="space-y-1 rounded border p-3 text-sm"><h3 className="font-medium">{providerNames.get(entry.detail.model.providerId)} · {entry.detail.model.name} · {entry.detail.model.id}</h3><p>Catalog: {entry.detail.model.catalogReference?.id || "Not linked"}</p>{entry.changes.length ? entry.changes.map(line => <p key={line}>{line}</p>) : <p>No rate changes.</p>}</section>)}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div><DialogFooter><Button variant="outline" disabled={pending} onClick={onCancel}>Cancel</Button>{review && !stale && <Button variant="outline" disabled={pending} onClick={() => setReview(undefined)}>Back</Button>}{!review || stale ? <Button disabled={pending} onClick={() => void prepare()}>{stale ? "Reload review" : "Review changes"}</Button> : <Button disabled={pending} onClick={() => void apply()}>Apply {models.length} models</Button>}</DialogFooter></>
}
