import type { CatalogReview } from "../contracts/catalog"
import { builtInCodexModels, isLiveTarget, modelUnavailable } from "../contracts/catalog"
import type { CanonicalModelSummary, Model, PricingRates, Provider } from "../contracts/domain"
import { gatewayModelId } from "./model-identifiers"
import type { ModelPricingInput } from "./model-pricing"

export type CatalogAction =
  | { action: "preview" | "link" | "sync"; providerId: string; autoEnable: boolean; autoDelete?: boolean }
  | { action: "settings"; autoEnable: boolean; autoDelete: boolean }
  | { action: "prune" }
  | { action: "toggle"; ids: string[]; enabled: boolean }
  | { action: "unlink" }
  | { action: "reset"; modelId: string }
export type CatalogCounts = { added: number; matched: number; custom: number; conflicts: number }

type Change = { model: Model; pricing?: ModelPricingInput }
const reservedCodexModels = new Set(builtInCodexModels)

function upstream(entry: CanonicalModelSummary) {
  const prefix = `${entry.provider}/`
  return entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id
}

function rates(value: Partial<PricingRates>): PricingRates {
  return { inputMicrosPerMillion: value.inputMicrosPerMillion ?? 0, outputMicrosPerMillion: value.outputMicrosPerMillion ?? 0, cacheReadMicrosPerMillion: value.cacheReadMicrosPerMillion ?? 0, cacheCreationMicrosPerMillion: value.cacheCreationMicrosPerMillion ?? 0 }
}

export function pricing(entry: CanonicalModelSummary): ModelPricingInput | undefined {
  const input = entry.pricingInput
  if (!input || !Object.keys(input.pricing).length) return undefined
  return {
    modelId: "", promotion: entry.promotion, rates: rates(input.pricing),
    contextTiers: input.contextTiers.map(tier => ({ id: tier.id, thresholdTokens: tier.thresholdTokens, ...rates(tier) })),
    serviceTiers: input.serviceTiers.map(tier => ({ serviceTier: tier.serviceTier, source: "catalog" as const, ...rates(tier), ...(tier.multiplier === undefined ? {} : { multiplier: tier.multiplier }), contextTiers: tier.contextTiers.map(context => ({ id: context.id, thresholdTokens: context.thresholdTokens, ...rates(context) })) })),
  }
}

export function planCatalog(provider: Provider, models: Model[], reserved: Set<string>, action: CatalogAction, entries: CanonicalModelSummary[]): { counts: CatalogCounts; link: Provider["catalogLink"]; changes: Change[]; review?: CatalogReview } {
  const counts: CatalogCounts = { added: 0, matched: 0, custom: 0, conflicts: 0 }
  const changes: Change[] = []
  let link = provider.catalogLink
  const detached = (model: Model): Model => {
    const rest = { ...model }
    delete rest.linked
    return { ...rest, source: "custom" }
  }
  if (action.action === "settings") {
    if (!link) throw new Error("Provider has no linked catalog.")
    return { counts, link: { ...link, autoEnable: action.autoEnable, autoDelete: action.autoDelete }, changes }
  }
  if (action.action === "prune" || (action.action === "sync" && action.autoDelete)) {
    if (!link) throw new Error("Provider has no linked catalog.")
    if (!entries.length) throw new Error("Catalog provider not found.")
    const linkedProviderId = link.providerId
    if (entries.some(entry => entry.provider !== linkedProviderId)) throw new Error("Catalog link changed. Refresh and retry.")
  }
  if (action.action === "prune") {
    const listed = new Set(entries.map(entry => entry.id))
    for (const model of models) {
      if (model.source !== "linked" || !model.linked || listed.has(model.linked.catalogId)) continue
      changes.push({ model: model.linked.listed === false ? model : { ...model, linked: { ...model.linked, listed: false } } })
    }
    return { counts, link, changes }
  }
  if (action.action === "toggle") {
    const ids = new Set(action.ids)
    for (const model of models) if (ids.has(model.id)) changes.push({ model: { ...model, enabled: action.enabled } })
    if (ids.size !== changes.length) throw new Error("Some selected models no longer exist.")
    return { counts, link, changes }
  }
  if (action.action === "unlink") {
    for (const model of models) if (model.source === "linked") changes.push({ model: detached(model) })
    return { counts, link: undefined, changes }
  }
  if (action.action === "reset") {
    const model = models.find(item => item.id === action.modelId && item.source === "linked")
    const entry = model && entries.find(item => item.id === model.linked?.catalogId)
    if (model && entry) {
      const rest = { ...model }
      delete rest.protocolOverride
      delete rest.requestDefaults
      delete rest.configuredTiers
      changes.push({ pricing: pricing(entry), model: { ...rest, name: entry.name, upstreamModel: upstream(entry), linked: { catalogId: entry.id, promotion: entry.promotion, offer: entry.offer, subscriberPerk: entry.subscriberPerk, listed: true, originalName: entry.name, followPricing: true }, catalogReference: { id: entry.id, source: entry.source, name: entry.name, provider: entry.provider } } })
    }
    return { counts, link, changes }
  }
  const review: CatalogReview | undefined = action.action === "preview" ? { added: [], matched: [], conflicts: [], custom: [], unlisted: [] } : undefined
  const switching = !!link && link.providerId !== action.providerId
  const detachedIds = new Set<string>()
  const working = models.map(model => {
    if (switching && model.source === "linked") {
      detachedIds.add(model.id)
      return detached(model)
    }
    if (provider.prefix !== "codex" || model.source !== "discovered" || isLiveTarget(provider, model)) return model
    // The selected catalog takes over discovery. Keep IDs, routing references and disabled states.
    detachedIds.add(model.id)
    const custom = detached(model)
    custom.enabled = model.enabled && !modelUnavailable(model)
    delete custom.discovery
    delete custom.fixedCatalogLink
    return custom
  })
  const occupied = new Set(reserved)
  const claimed = new Set<Model>()
  // Index after detaching. Null marks ambiguity and must not fall back to a custom match.
  const linkedById = new Map<string, Model | null>()
  const customByUpstream = new Map<string, Model | null>()
  for (const model of working) {
    if (model.source === "linked" && model.linked) {
      const id = model.linked.catalogId
      linkedById.set(id, linkedById.has(id) ? null : model)
    } else if (model.source === "custom") {
      const id = model.upstreamModel
      customByUpstream.set(id, customByUpstream.has(id) ? null : model)
    }
  }
  const uniqueEntries = new Map<string, CanonicalModelSummary>()
  for (const entry of entries) if (!uniqueEntries.has(entry.id)) uniqueEntries.set(entry.id, entry)
  for (const entry of uniqueEntries.values()) {
    const upstreamId = upstream(entry)
    function conflict(reason: string) {
      counts.conflicts++
      review?.conflicts.push({ name: entry.name, upstreamId, reason })
    }
    if (provider.prefix === "codex" && reservedCodexModels.has(upstreamId)) { conflict("Built-in Codex model"); continue }
    const linked = linkedById.get(entry.id)
    const existing = linked === undefined ? customByUpstream.get(upstreamId) : linked
    if (existing === null || (existing && claimed.has(existing))) { conflict("Multiple local matches"); continue }
    if (existing && action.action === "sync" && existing.source === "custom") { counts.conflicts++; continue }
    if (existing) {
      claimed.add(existing)
      counts.matched++
      review?.matched.push({ name: existing.name, upstreamId, gatewayId: existing.gatewayModelId })
      if (review) continue
      const fromDiscovery = !switching && detachedIds.has(existing.id)
      const followPricing = existing.linked?.followPricing ?? fromDiscovery
      if (fromDiscovery) existing.catalogReference = { id: entry.id, source: entry.source, name: entry.name, provider: entry.provider }
      const name = existing.name === existing.linked?.originalName ? entry.name : existing.name
      changes.push({ pricing: followPricing ? pricing(entry) : undefined, model: { ...existing, name, source: "linked", linked: { catalogId: entry.id, promotion: entry.promotion, offer: entry.offer, subscriberPerk: entry.subscriberPerk, listed: true, originalName: entry.name, followPricing } } })
      continue
    }
    let id: string
    try { id = gatewayModelId(provider.prefix, upstreamId) } catch { conflict("Invalid gateway ID"); continue }
    if (id.startsWith("codex/") && reservedCodexModels.has(id.slice(6))) { conflict("Built-in Codex model"); continue }
    if (occupied.has(id)) { conflict(`Gateway ID ${id} is already in use`); continue }
    occupied.add(id)
    counts.added++
    review?.added.push({ name: entry.name, upstreamId, gatewayId: id })
    if (review) continue
    changes.push({ model: { id: "", providerId: provider.id, gatewayModelId: id, name: entry.name, upstreamModel: upstreamId, enabled: action.autoEnable, source: "linked", linked: { catalogId: entry.id, promotion: entry.promotion, offer: entry.offer, subscriberPerk: entry.subscriberPerk, listed: true, originalName: entry.name, followPricing: true }, catalogReference: { id: entry.id, source: entry.source, name: entry.name, provider: entry.provider }, createdAt: "" }, pricing: pricing(entry) })
  }
  for (const model of working) {
    if (claimed.has(model)) continue
    // An ambiguous match is a conflict, not a removal from the catalog.
    if (model.linked && uniqueEntries.has(model.linked.catalogId)) continue
    review?.[model.linked ? "unlisted" : "custom"].push({ name: model.name, upstreamId: model.upstreamModel, gatewayId: model.gatewayModelId })
    if (model.source === "linked" && model.linked) changes.push({ model: { ...model, linked: { ...model.linked, listed: false } } })
    else { counts.custom++; if (detachedIds.has(model.id)) changes.push({ model }) }
  }
  if (action.action !== "preview") link = { providerId: action.providerId, autoEnable: action.autoEnable, autoDelete: action.autoDelete ?? false, lastSyncedAt: "" }
  return { counts, link, review, changes: action.action === "preview" ? [] : changes }
}
