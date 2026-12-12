import type { CanonicalModelSummary } from "../contracts/domain"
import { modelsDevPricing, modelsDevPricingInput } from "./models-dev-pricing"

export const MODELS_DEV_URL = "https://models.dev/experimental/v2.0/api.json"
const MODELS_DEV_TTL_MS = 60 * 60 * 1000
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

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
  return { id, name, provider, family, ...modelsDevPricing(detail), pricingInput: modelsDevPricingInput(detail), contextLimit: contextLimit(detail), source: "models.dev" }
}

function buildCatalogModels(catalog: RawCatalog) {
  const models: CatalogModel[] = []
  for (const [provider, providerValue] of Object.entries(catalog)) {
    const providerRecord = asRecord(providerValue)
    const catalogModels = asRecord(providerRecord?.models)
    if (!catalogModels) continue
    for (const [modelId, value] of Object.entries(catalogModels)) {
      const model = toCatalogModel(provider, modelId, value)
      if (model) models.push(model)
    }
  }
  const unique = new Map(models.map((model) => [model.id, model]))
  return [...unique.values()].sort((left, right) => left.id.localeCompare(right.id))
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

async function loadCatalog(fetchFn: FetchLike) {
  const response = await fetchFn(MODELS_DEV_URL, { cache: "no-store", signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`models.dev request failed: ${response.status} ${response.statusText}`)
  const raw = await response.json() as RawCatalog
  const models = buildCatalogModels(raw)
  const counts = new Map<string, number>()
  for (const model of models) counts.set(model.provider, (counts.get(model.provider) || 0) + 1)
  const providers = [...counts].map(([id, count]) => {
    const name = asRecord(raw[id])?.name
    return { id, name: typeof name === "string" && name.trim() ? name.trim() : id, count }
  }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return { models, providers }
}

export function createModelsDevCatalogClient(args?: { ttlMs?: number; fetchFn?: FetchLike }) {
  const ttlMs = args?.ttlMs ?? MODELS_DEV_TTL_MS
  const fetchFn = args?.fetchFn ?? fetch
  type CatalogState = { expiresAt: number; models: CatalogModel[]; providers: ModelsDevProvider[]; byId: Map<string, CatalogModel> }
  let cachedCatalog: CatalogState | undefined
  let pendingLoad: Promise<CatalogState> | undefined
  let generation = 0

  async function getCatalog() {
    if (cachedCatalog && cachedCatalog.expiresAt > Date.now()) return cachedCatalog
    if (!pendingLoad) {
      const loadGeneration = generation
      const promise = loadCatalog(fetchFn).then(({ models, providers }) => {
        const catalog = { models, providers, byId: new Map(models.map((model) => [model.id, model])), expiresAt: Date.now() + ttlMs }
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
      cachedCatalog = undefined
      pendingLoad = undefined
    },
    async getModels() {
      return (await getCatalog()).models
    },
    async getProviders() {
      return (await getCatalog()).providers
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

const modelsDevCatalogClient = createModelsDevCatalogClient()

export function buildModelsDevCanonicalModels(catalog: RawCatalog) { return buildCatalogModels(catalog) }

export async function getModelsDevCanonicalModels() { return modelsDevCatalogClient.getModels() }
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
  const searchable: string = indexed.searchable
  if (tokens.some((token) => !searchable.includes(token))) return -1
  if (indexed.id === normalized) return 0
  if (indexed.id.startsWith(normalized)) return 1
  if (indexed.name.startsWith(normalized)) return 2
  if (indexed.id.includes(normalized) || indexed.name.includes(normalized)) return 3
  return 4
}

export function filterModelsDevCanonicalModels(models: CatalogModel[], query = "", limit = DEFAULT_LIMIT) {
  const boundedLimit = limit === 0 ? MAX_LIMIT : Math.max(1, Math.min(MAX_LIMIT, limit))
  const normalized = normalizeSearch(query)
  if (!normalized) return models.slice(0, boundedLimit)

  const tokens = normalized.split(" ")
  const buckets: CatalogModel[][] = [[], [], [], [], []]
  for (const model of models) {
    const score = searchScore(model, normalized, tokens)
    if (score >= 0) buckets[score].push(model)
  }

  const result: CatalogModel[] = []
  for (const bucket of buckets) {
    bucket.sort((left, right) => left.id.localeCompare(right.id))
    const remaining = boundedLimit - result.length
    if (remaining <= 0) break
    if (bucket.length <= remaining) result.push(...bucket)
    else result.push(...bucket.slice(0, remaining))
  }
  return result
}

export async function searchModelsDevCanonicalModels(query = "", limit = DEFAULT_LIMIT) {
  return filterModelsDevCanonicalModels(await getModelsDevCanonicalModels(), query, limit)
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
