import type { CatalogOffer, CatalogPromotion, CanonicalModelSummary } from "../contracts/domain"
import { modelsDevPricing, modelsDevPricingInput } from "./models-dev-pricing"

export const MODELS_DEV_URL = "https://models.dev/experimental/v2.0/api.json"
const MODELS_DEV_TTL_MS = 60 * 60 * 1000
// Adding a publishing adapter is a separate decision from account discovery.
export const bridgeCatalogIds = new Set(["bynara", "kenari", "tokenharbor", "tokenrouter", "opendesign", "openrouter", "nous", "longcat", "meta"])
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const MAX_SEARCHES = 8
const MAX_CACHED_QUERY_LENGTH = 256

type RawCatalog = Record<string, unknown>
type CatalogModel = CanonicalModelSummary & { source: "models.dev" }
export type ModelsDevProvider = { id: string; name: string; count: number }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function asNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function contextLimit(detail: Record<string, unknown>) {
  const limit = asRecord(detail.limit)
  return asNumber(limit?.context ?? detail.context_length) ?? null
}

function toCatalogModel(provider: string, modelId: string, value: unknown): CatalogModel | undefined {
  const detail = asRecord(value)
  if (!detail) return undefined
  const id = `${provider}/${modelId}`
  const name = typeof detail.name === "string" && detail.name.trim() ? detail.name.trim() : id
  const family = typeof detail.family === "string" && detail.family.trim() ? detail.family.trim() : null
  const promotion = bridgeCatalogIds.has(provider) ? bridgePromotion(detail) : undefined
  const offer = bridgeCatalogIds.has(provider) ? bridgeOffer(detail) : undefined
  const pricingInput = modelsDevPricingInput(detail)
  const model: CatalogModel = { id, name, provider, family, ...modelsDevPricing(detail, pricingInput), pricingInput, contextLimit: contextLimit(detail), source: "models.dev" }
  const perk = asRecord(detail.x_subscriber_perk)
  if (provider === "kenari" && perk?.model === modelId && perk.reset_utc_hour === 0 &&
      typeof perk.daily_tokens === "number" && Number.isSafeInteger(perk.daily_tokens) && perk.daily_tokens > 0 &&
      typeof perk.ends_at === "string" && Date.parse(perk.ends_at) > Date.now()) {
    model.subscriberPerk = { dailyTokens: perk.daily_tokens, endsAt: perk.ends_at }
  }
  if (promotion && Date.parse(promotion.endsAt) <= Date.now()) {
    model.pricing = promotion.list
    model.pricingInput = { pricing: promotion.list, contextTiers: [], serviceTiers: [] }
  } else if (promotion) model.promotion = promotion
  if (!promotion && offer) {
    model.offer = offer
    // An offer with no published fallback must never become a permanent
    // linked price. The catalog can still show the temporary rate and label.
    if (offer.endsAt) model.pricingInput = undefined
  }
  return model
}

function buildCatalogModels(catalog: RawCatalog) {
  const byId = new Map<string, CatalogModel>()
  for (const [provider, providerValue] of Object.entries(catalog)) {
    const providerRecord = asRecord(providerValue)
    const catalogModels = asRecord(providerRecord?.models)
    if (!catalogModels) continue
    for (const [modelId, value] of Object.entries(catalogModels)) {
      const model = toCatalogModel(provider, modelId, value)
      if (model) byId.set(model.id, model)
    }
  }
  const models = [...byId.values()].sort((left, right) => left.id.localeCompare(right.id))
  return { models, byId }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

function bridgeOffer(detail: RawCatalog): CatalogOffer | undefined {
  const offer = asRecord(detail.x_offer)
  if (!offer || (offer.kind !== "free" && offer.kind !== "discount")) return
  if (offer.ends_at === undefined) {
    const staleAt = typeof offer.stale_at === "string" ? offer.stale_at : undefined
    const percent = asNumber(offer.percent)
    if (!staleAt || Date.parse(staleAt) > Date.now()) return { kind: offer.kind, staleAt,
      ...(percent && percent < 100 ? { percent } : {}), ...discountDetails(offer) }
    return
  }
  if (typeof offer.ends_at === "string" && Date.parse(offer.ends_at) > Date.now())
    return { kind: offer.kind, endsAt: offer.ends_at }
}

function bridgePromotion(detail: RawCatalog): CatalogPromotion | undefined {
  const promo = asRecord(detail.x_promotion)
  if (!promo || typeof promo.ends_at !== "string" || !Number.isFinite(Date.parse(promo.ends_at))) return
  const details = discountDetails(promo)
  if (details) return { endsAt: promo.ends_at, ...details }
}

function discountDetails(promo: RawCatalog) {
  const list = asRecord(promo.list)
  const percent = asRecord(promo?.discount_percent)
  if (!list || asNumber(list.input) === undefined || asNumber(list.output) === undefined) return
  const discounts: CatalogPromotion["discounts"] = {}
  for (const key of ["input", "output", "cache_read", "cache_write"] as const) {
    const value = asNumber(percent?.[key])
    if (value && value <= 100) discounts[key] = value
  }
  const { pricing } = modelsDevPricing({ cost: { text: {
    input: { price: list.input, cache: { read: list.cache_read, write: list.cache_write } }, output: { price: list.output },
  } } })
  return { discounts, list: pricing }
}

async function fetchCatalog(fetchFn: FetchLike, url: string, timeout: number, unix?: string) {
  const response = await fetchFn(url, { cache: "no-store", signal: AbortSignal.timeout(timeout), ...(unix && { unix }) })
  if (!response.ok) throw new Error(`Catalog request failed: ${response.status} ${response.statusText}`)
  const raw = asRecord(await response.json())
  if (!raw) throw new Error("Invalid catalog")
  return raw
}

function indexCatalog(raw: RawCatalog) {
  const { models, byId } = buildCatalogModels(raw)
  const byProvider = new Map<string, CatalogModel[]>()
  for (const model of models) {
    const group = byProvider.get(model.provider)
    if (group) group.push(model)
    else byProvider.set(model.provider, [model])
  }
  const providers = [...byProvider].map(([id, group]) => {
    const name = asRecord(raw[id])?.name
    return { id, name: typeof name === "string" && name.trim() ? name.trim() : id, count: group.length }
  }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return { models, providers, byId, byProvider, searches: new Map<string, CatalogModel[]>() }
}

// Exact model IDs define the union. Keep upstream metadata and use the
// provider's effective rate directly, even when upstream already reflects a sale.
function mergeTextCost(previous: RawCatalog | undefined, cost: RawCatalog | undefined) {
  const text = asRecord(cost?.text)
  const prior = asRecord(previous?.text)
  if (!text || !prior) return { ...previous, ...cost }
  const input = asRecord(text.input)
  const priorInput = asRecord(prior.input)
  return { ...previous, ...cost, text: {
    ...prior, ...text,
    input: { ...priorInput, ...input, cache: { ...asRecord(priorInput?.cache), ...asRecord(input?.cache) } },
    output: { ...asRecord(prior.output), ...asRecord(text.output) },
  } }
}

function mergeProvider(base: unknown, overlay: RawCatalog, additions: RawCatalog) {
  const upstream = asRecord(base)
  const models = { ...asRecord(upstream?.models) }
  const official = overlay.id === "tokenrouter"
  for (const [id, value] of Object.entries(additions)) {
    const entry = asRecord(value)
    if (!entry || entry.type === "batch" || !id || id === "__proto__" || (entry.id !== undefined && entry.id !== id)) continue
    const existing = Object.hasOwn(models, id) ? asRecord(models[id]) : undefined
    const previous = asRecord(existing?.cost)
    const cost = asRecord(entry.cost)
    const conditional = asRecord(asRecord(overlay.id === "nous" ? entry.x_nous : entry.x_openrouter)?.pricing)?.overrides
    const offer = asRecord(entry.x_offer)
    const expired = !!offer && !bridgeOffer(entry)
    // OpenRouter and Nous can price by time of day and token thresholds. Never
    // flatten a conditional schedule or discard the upstream cache tariffs.
    const keepPrevious = expired || ((overlay.id === "openrouter" || overlay.id === "nous") &&
      (previous?.text || (Array.isArray(conditional) && conditional.length)))
    models[id] = {
      ...(official ? { ...existing, ...entry, name: entry.name === id ? existing?.name ?? id : entry.name ?? existing?.name }
        : { ...entry, ...existing }),
      limit: official ? { ...asRecord(existing?.limit), ...asRecord(entry.limit) }
        : { ...asRecord(entry.limit), ...asRecord(existing?.limit) },
      cost: keepPrevious ? previous : mergeTextCost(previous, cost),
      x_subscriber_perk: entry.x_subscriber_perk,
      x_promotion: entry.x_promotion,
      x_offer: !expired && offer ? { ...offer, stale_at: asRecord(overlay.x_catalog)?.stale_until } : undefined,
    }
  }
  return official ? { ...upstream, ...overlay, models } : { ...overlay, ...upstream, models }
}

export class IncompleteBridgeCatalog extends Error {}

export function createModelsDevCatalogClient(args?: { ttlMs?: number; fetchFn?: FetchLike; bridgeUrl?: string; socket?: string }) {
  const ttlMs = args?.ttlMs ?? MODELS_DEV_TTL_MS
  const fetchFn = args?.fetchFn ?? fetch
  type CatalogState = ReturnType<typeof indexCatalog> & { missing: Set<string>; expiresAt: number }
  let cachedCatalog: CatalogState | undefined
  let pendingLoad: Promise<CatalogState> | undefined
  let generation = 0
  let upstream: { raw: RawCatalog; expiresAt: number } | undefined

  async function loadCatalog(loadGeneration: number) {
    let base = upstream
    if (!base || base.expiresAt <= Date.now()) {
      base = { raw: await fetchCatalog(fetchFn, MODELS_DEV_URL, 30000), expiresAt: Date.now() + ttlMs }
      if (generation === loadGeneration) upstream = base
    }
    let raw = base.raw
    let expiresAt = base.expiresAt
    const missing = new Set(args?.bridgeUrl || args?.socket ? bridgeCatalogIds : [])
    if (args?.bridgeUrl || args?.socket) {
      try {
        const url = new URL("/experimental/v2.0/api.json", args.bridgeUrl || "http://localhost")
        const bridge = await fetchCatalog(fetchFn, url.href, 3000, args.socket)
        for (const id of bridgeCatalogIds) {
          const provider = asRecord(bridge[id])
          const metadata = asRecord(provider?.x_catalog)
          const until = typeof metadata?.stale_until === "string" ? Date.parse(metadata.stale_until) : NaN
          const models = asRecord(provider?.models)
          if (provider?.id !== id || metadata?.scope !== "provider" || !Number.isFinite(until)
            || until <= Date.now() || !models || !Object.keys(models).length) {
            expiresAt = Math.min(expiresAt, Date.now() + 30_000)
            continue
          }
          raw = { ...raw, [id]: mergeProvider(raw[id], provider, models) }
          missing.delete(id)
          expiresAt = Math.min(expiresAt, until, Date.now() + 300_000)
        }
      } catch {
        expiresAt = Math.min(expiresAt, Date.now() + 30_000)
      }
    }
    const catalog = indexCatalog(raw)
    for (const model of catalog.models) {
      const cutoff = model.promotion?.endsAt ?? model.offer?.endsAt
      if (cutoff) expiresAt = Math.min(expiresAt, Date.parse(cutoff))
    }
    return { ...catalog, expiresAt, missing }
  }

  async function getCatalog(): Promise<CatalogState> {
    if (cachedCatalog && cachedCatalog.expiresAt > Date.now()) return cachedCatalog
    if (!pendingLoad) {
      const loadGeneration = generation
      const promise = loadCatalog(loadGeneration).then(catalog => {
        if (loadGeneration === generation) cachedCatalog = catalog
        return catalog
      }).finally(() => {
        if (pendingLoad === promise) pendingLoad = undefined
      })
      pendingLoad = promise
    }
    return pendingLoad
  }

  return {
    clear() {
      generation += 1
      upstream = undefined
      cachedCatalog = undefined
      pendingLoad = undefined
    },
    async getModels(syncProvider?: string, providerId?: string) {
      const catalog = await getCatalog()
      // Reads can fall back to upstream. A partial sync would delist local
      // additions and overwrite the saved end time with a transient sale price.
      if (syncProvider && catalog.missing.has(syncProvider))
        throw new IncompleteBridgeCatalog("The provider catalog is temporarily incomplete. Try syncing again later.")
      return providerId === undefined ? catalog.models : catalog.byProvider.get(providerId)?.slice() ?? []
    },
    async getProviders() {
      return (await getCatalog()).providers
    },
    async searchModels(query = "", limit = DEFAULT_LIMIT) {
      const { models, searches } = await getCatalog()
      const normalized = normalizeSearch(query)
      const size = searchLimit(limit)
      if (!normalized || !size) return models.slice(0, size)
      const cached = searches.get(normalized)
      if (cached) return cached.slice(0, size)
      // Cache only bounded prefixes on this catalog generation, never caller-owned arrays.
      if (query.length > MAX_CACHED_QUERY_LENGTH) return rankModels(models, normalized, size, true)
      const matches = rankModels(models, normalized, MAX_LIMIT, true)
      if (searches.size >= MAX_SEARCHES) searches.delete(searches.keys().next().value!)
      searches.set(normalized, matches)
      return matches.slice(0, size)
    },
    async getModel(id: string) {
      return (await getCatalog()).byId.get(id)
    },
    async getModelsByIds(ids: Iterable<string>) {
      const byId = (await getCatalog()).byId
      const result: CatalogModel[] = []
      for (const id of ids) {
        const model = byId.get(id)
        if (model) result.push(model)
      }
      return result
    },
  }
}

const modelsDevCatalogClient = createModelsDevCatalogClient({ bridgeUrl: process.env.RAWROUTE_BRIDGE_URL, socket: process.env.RAWROUTE_BRIDGE_SOCKET })

export function buildModelsDevCanonicalModels(catalog: RawCatalog) { return buildCatalogModels(catalog).models }

export async function getModelsDevCanonicalModels(syncProvider?: string, providerId?: string) { return modelsDevCatalogClient.getModels(syncProvider, providerId) }
export async function getModelsDevProviders() { return modelsDevCatalogClient.getProviders() }

function normalizeSearch(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

interface SearchIndexEntry { id: string; name: string; searchable: string }
const modelSearchIndex = new WeakMap<CatalogModel, SearchIndexEntry>()

function indexedSearchText(model: CatalogModel) {
  let indexed = modelSearchIndex.get(model)
  if (!indexed) {
    const id = normalizeSearch(model.id)
    const name = normalizeSearch(model.name)
    indexed = {
      id,
      name,
      searchable: `${id} ${name} ${normalizeSearch(model.provider)} ${normalizeSearch(model.family || "")}`,
    }
    modelSearchIndex.set(model, indexed)
  }
  return indexed
}

function searchScore(model: CatalogModel, normalized: string, tokens: string[]) {
  const indexed = indexedSearchText(model)
  if (indexed.id === normalized) return 0
  if (indexed.id.startsWith(normalized)) return 1
  if (indexed.name.startsWith(normalized)) return 2
  if (indexed.id.includes(normalized) || indexed.name.includes(normalized)) return 3
  const searchable: string = indexed.searchable
  return tokens.every(token => searchable.includes(token)) ? 4 : -1
}

function searchLimit(limit: number) {
  return limit === 0 ? MAX_LIMIT : Math.trunc(Math.max(1, Math.min(MAX_LIMIT, limit))) || 0
}

function rankModels(models: CatalogModel[], normalized: string, size: number, sorted: boolean) {
  const tokens = normalized.split(" ")
  const buckets: CatalogModel[][] = [[], [], [], [], []]
  for (const model of models) {
    const score = searchScore(model, normalized, tokens)
    if (score < 0) continue
    const bucket = buckets[score]
    if (sorted || !bucket.length || model.id.localeCompare(bucket[bucket.length - 1].id) >= 0) {
      if (bucket.length < size) bucket.push(model)
      if (sorted && buckets[0].length === size) break
      continue
    }
    // External arrays need not be in catalog order. Insert after equal IDs for stable ties.
    let low = 0
    let high = bucket.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (model.id.localeCompare(bucket[mid].id) < 0) high = mid
      else low = mid + 1
    }
    if (low === size) continue
    if (bucket.length === size) bucket.pop()
    bucket.splice(low, 0, model)
  }

  const result: CatalogModel[] = []
  for (const bucket of buckets) {
    for (const model of bucket) {
      result.push(model)
      if (result.length === size) return result
    }
  }
  return result
}

export function filterModelsDevCanonicalModels(models: CatalogModel[], query = "", limit = DEFAULT_LIMIT) {
  const size = searchLimit(limit)
  const normalized = normalizeSearch(query)
  if (!normalized || !size) return models.slice(0, size)
  return rankModels(models, normalized, size, false)
}

export async function searchModelsDevCanonicalModels(query = "", limit = DEFAULT_LIMIT) {
  return modelsDevCatalogClient.searchModels(query, limit)
}

export async function findModelsDevCanonicalModel(id: string) {
  const normalizedId = id.trim()
  if (!normalizedId) return undefined
  return modelsDevCatalogClient.getModel(normalizedId)
}

export async function findModelsDevCanonicalModels(ids: Iterable<string>) {
  return modelsDevCatalogClient.getModelsByIds(ids)
}

export function clearModelsDevCanonicalCache() {
  modelsDevCatalogClient.clear()
}
