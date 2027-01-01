import { normalizeComboCustomPayload } from "../contracts/combo-reasoning"
import { maskApiKey } from "../contracts/key-preview"
import { isDeepStrictEqual } from "node:util"
import { mapConcurrent } from "@rawroute/platform/server/concurrency"
import { randomBytes } from "node:crypto"
import { apiKeyValueHash, gatewayKeyHash, normalizeApiKeyValue } from "./key-identity"
import { type DocumentSnapshot, FieldValue, getSqliteDatabase, type SqliteDatabase, type Transaction } from "@rawroute/platform/server/database"
import { initializeAiPersistence } from "./local-db"
import { collectionPrefix, isMemoryBackend } from "@rawroute/platform/server/storage-config"

import { gatewayModelId, cleanAliasId } from "./model-identifiers"
import { canRemoveManagedModel, isLiveTarget, builtInCodexModels, isFixedCatalogModel, modelUnavailable } from "../contracts/catalog"
import { localCacheDelete, localCacheGet, localCacheSet } from "@rawroute/platform/server/local-cache"
import { planCatalog, type CatalogAction } from "./catalog-plan"
import type { CanonicalModelSummary, ApiKey, AppData, Model, ModelAlias, ModelCombo, Provider, ProviderApiKey, ProviderApiKeyInput } from "../contracts/domain"
import { DEFAULT_WORKSPACE_ID, type WorkspaceStorageMode } from "@rawroute/platform/contracts/workspace"
import { currentWorkspaceId, runInWorkspace, workspaceContext } from "@rawroute/platform/server/workspace-context"
import { getWorkspace } from "@rawroute/platform/server/runtime"
import { stageAudit, appendMemoryAudit, type AuditAction, type AuditResource } from "@rawroute/platform/server/audit"
import { deleteMemoryCodexCredentialSecrets, deleteWorkspaceMemoryCodexCredentials, resetCodexCredentialMemory, stageCodexCredentialSecretsRemoval } from "./codex-credential-secrets"

function memorySecurityMutation<T>(resource: AuditResource, action: AuditAction, mutate: () => T): T {
  const workspaceId = currentWorkspaceId()
  const result = mutate()
  appendMemoryAudit({ resource, action, workspaceId, result: "success" })
  return result
}

const cacheTtlMs = 60_000
const apiKeyCacheTtlMs = 60_000
const apiKeyNegativeCacheTtlMs = 10_000
const databaseChildReadConcurrency = 16
const maximumWorkspaceCacheEntries = 256
const maximumProviderScopedCacheEntries = 256
const routingFullRefreshIntervalMs = 15 * 60_000

interface ReadCache<T> {
  value?: T
  expiresAt: number
  inflight?: Promise<T>
}

interface WorkspaceCacheState {
  routingDataCache?: DataCache<RoutingData>
  routingDataReadPromise?: Promise<RoutingData>
  catalogDataCache?: DataCache<CatalogData>
  catalogDataReadPromise?: Promise<CatalogData>
  routingRevisionCache?: { value: string; expiresAt: number }
  routingRevisionReadPromise?: Promise<string>
  providersCache: ReadCache<Provider[]>
  providerApiKeysCache: Map<string, ReadCache<ProviderApiKey[]>>
  allProviderApiKeysCache: ReadCache<ProviderApiKey[]>
  providerModelsCache: Map<string, ReadCache<Model[]>>
  modelsCache: ReadCache<Model[]>
  aliasesCache: ReadCache<ModelAlias[]>
  combosCache: ReadCache<ModelCombo[]>
  apiKeysCache: ReadCache<ApiKey[]>
  apiKeyHashIndex?: Map<string, ApiKey>
  generation: number
}

const workspaceCacheStates = new Map<string, WorkspaceCacheState>()

function workspaceCacheState() {
  const key = currentWorkspaceId()
  const cached = workspaceCacheStates.get(key)
  if (cached) {
    // Refresh insertion order so the bound behaves as a small LRU cache.
    workspaceCacheStates.delete(key)
    workspaceCacheStates.set(key, cached)
    return cached
  }

  while (workspaceCacheStates.size >= maximumWorkspaceCacheEntries) {
    const oldest = workspaceCacheStates.keys().next().value
    if (oldest === undefined) break
    workspaceCacheStates.delete(oldest)
  }
  const state: WorkspaceCacheState = {
    providersCache: { expiresAt: 0 },
    providerApiKeysCache: new Map(),
    allProviderApiKeysCache: { expiresAt: 0 },
    providerModelsCache: new Map(),
    modelsCache: { expiresAt: 0 },
    aliasesCache: { expiresAt: 0 },
    combosCache: { expiresAt: 0 },
    apiKeysCache: { expiresAt: 0 },
    generation: 0,
  }
  workspaceCacheStates.set(key, state)
  return state
}

interface IndexedApiKey { workspaceId: string; workspaceStorageMode: WorkspaceStorageMode; apiKey: ApiKey }

const apiKeyLookupCache = new Map<string, { value: IndexedApiKey | null; expiresAt: number }>()
const apiKeyLookupInflight = new Map<string, Promise<IndexedApiKey | undefined>>()
let apiKeyNamesCache: { value: Map<string, string>; expiresAt: number; inflight?: Promise<Map<string, string>> } | undefined
let deletedApiKeyNamesCache: { value: Map<string, { name: string; workspaceId: string }>; expiresAt: number; inflight?: Promise<Map<string, { name: string; workspaceId: string }>> } | undefined
const maximumApiKeyLookupEntries = 512
const apiKeyCachePrefix = "rawroute:api-key-lookup:v1:"
const apiKeyCacheMiss = "__rawroute_missing__"
let apiKeyLookupGeneration = 0

export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== undefined).map((item) => stripUndefined(item)) as T
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, stripUndefined(item)])) as T
  }
  return value
}

export class ApiKeyConflictError extends Error {
  constructor() {
    super("API key value is already in use.")
    this.name = "ApiKeyConflictError"
  }
}

export { apiKeyValueHash, gatewayKeyHash, normalizeApiKeyValue }

type StoredGatewayKey = ApiKey & { keyHash?: string; keyChangedAt?: string; openSession?: string; keyPreview?: string }


export function publicGatewayKey({ id, name, key, createdAt }: ApiKey): ApiKey {
  return { id, name, key, createdAt }
}

function validateGatewayApiKeyValue(value: unknown) {
  if (typeof value !== "string") throw new Error("API key value is required.")
  const normalized = normalizeApiKeyValue(value)
  if (!normalized) throw new Error("API key value is required.")
  if (normalized.length > 256) throw new Error("API key value must be 256 characters or fewer.")
  return normalized
}

function initialGatewayApiKey(): ApiKey {
  return {
    id: crypto.randomUUID(),
    name: "Default gateway key",
    key: `sk-${randomBytes(32).toString("hex")}`,
    createdAt: new Date().toISOString(),
  }
}

function providerFromSnapshot(snapshot: DocumentSnapshot): Provider {
  const data = snapshot.data() as Partial<Provider> & { codexSessionPromptCacheKey?: boolean }
  return {
    id: snapshot.id,
    name: data.name || "",
    catalogLink: data.catalogLink,
    prefix: data.prefix || "",
    baseUrl: data.baseUrl || "",
    protocol: data.protocol || "openai-chat",
    authType: data.authType || "bearer",
    headers: data.headers || {},
    // Older Codex records stored false even though session keys were always on.
    supportPromptCacheKey: data.prefix === "codex" ? data.codexSessionPromptCacheKey !== false : data.supportPromptCacheKey === true,
    stripPromptCacheOptions: data.stripPromptCacheOptions === true,
    reasoningSummaries: data.reasoningSummaries === true,
    enabled: data.enabled !== false,
    createdAt: data.createdAt || "",
    apiKeyCount: data.apiKeyCount || 0,
    enabledApiKeyCount: data.enabledApiKeyCount || 0,
    modelCount: data.modelCount || 0,
    enabledModelCount: data.enabledModelCount || 0,
  }
}

function providerApiKeyFromSnapshot(snapshot: DocumentSnapshot, providerId: string): ProviderApiKey {
  const value = { ...snapshot.data(), id: snapshot.id, providerId } as ProviderApiKey
  return value
}

function modelFromSnapshot(snapshot: DocumentSnapshot, providerId: string): Model {
  const data = snapshot.data() as Partial<Model>
  return {
    id: snapshot.id,
    providerId,
    gatewayModelId: data.gatewayModelId || snapshot.id,
    name: data.name || "",
    upstreamModel: data.upstreamModel || "",
    enabled: data.enabled !== false,
    source: data.source || "custom",
    linked: data.linked,
    discovery: data.discovery,
    fixedCatalogLink: data.fixedCatalogLink,
    protocolOverride: data.protocolOverride,
    catalogReference: data.catalogReference,
    requestDefaults: data.requestDefaults,
    createdAt: data.createdAt || "",
  }
}

function apiKeyFromSnapshot(snapshot: DocumentSnapshot): ApiKey {
  const { keyChangedAt, ...data } = snapshot.data() as StoredGatewayKey
  void keyChangedAt
  return { ...data, id: snapshot.id } as ApiKey
}

function aliasFromSnapshot(snapshot: DocumentSnapshot): ModelAlias {
  return { ...snapshot.data(), id: snapshot.id } as ModelAlias
}

function comboFromSnapshot(snapshot: DocumentSnapshot): ModelCombo {
  const data = snapshot.data() as Partial<ModelCombo>
  if (!Array.isArray(data.members)) throw new Error("Combo data requires the current schema. Run the data conversion script before starting RawRoute.")
  const members = data.members
  return {
    id: snapshot.id,
    combo: data.combo || "",
    name: data.name || "",
    members,
    createdAt: data.createdAt || "",
  }
}

function storedProvider(provider: Provider) {
  return stripUndefined({
    name: provider.name,
    catalogLink: provider.catalogLink,
    prefix: provider.prefix,
    baseUrl: provider.baseUrl,
    protocol: provider.protocol,
    authType: provider.authType,
    headers: provider.headers,
    ...(provider.prefix === "codex" ? { codexSessionPromptCacheKey: provider.supportPromptCacheKey } : { supportPromptCacheKey: provider.supportPromptCacheKey }),
    stripPromptCacheOptions: provider.stripPromptCacheOptions,
    reasoningSummaries: provider.reasoningSummaries,
    enabled: provider.enabled,
    createdAt: provider.createdAt,
    apiKeyCount: provider.apiKeyCount,
    enabledApiKeyCount: provider.enabledApiKeyCount,
    modelCount: provider.modelCount,
    enabledModelCount: provider.enabledModelCount,
  })
}

function storedProviderApiKey(apiKey: ProviderApiKey) {
  const { id, providerId, ...data } = apiKey
  void id
  void providerId
  return stripUndefined(data)
}

/** Codex OAuth sessions live in the server-only Codex credential store. */
function normalizeCodexCredentialApiKey(apiKey: ProviderApiKey) {
  apiKey.key = ""
  apiKey.rpmLimit = undefined
  apiKey.tokensPerMinute = undefined
  apiKey.maxConcurrency = undefined
}

function storedModel(model: Model) {
  return stripUndefined({
    gatewayModelId: model.gatewayModelId || model.id,
    name: model.name,
    upstreamModel: model.upstreamModel,
    enabled: model.enabled,
    source: model.source,
    linked: model.linked,
    discovery: model.discovery,
    fixedCatalogLink: model.fixedCatalogLink,
    protocolOverride: model.protocolOverride,
    catalogReference: model.catalogReference,
    requestDefaults: model.requestDefaults,
    createdAt: model.createdAt,
  })
}

function migrateProviderModels(models: Iterable<Model>, prefix: string): Map<string, Model> {
  const migrated = new Map<string, Model>()
  const gatewayIds = new Set<string>()
  for (const model of models) {
    const nextGatewayModelId = gatewayModelId(prefix, model.gatewayModelId || model.id)
    if (gatewayIds.has(nextGatewayModelId)) throw new Error(`Provider prefix would conflict with model ID ${nextGatewayModelId}.`)
    gatewayIds.add(nextGatewayModelId)
    migrated.set(model.id, { ...model, gatewayModelId: nextGatewayModelId })
  }
  return migrated
}

function migratedModelIds(existing: Map<string, Model>, migrated: Map<string, Model>): Map<string, string> {
  return new Map([...migrated].map(([id, model]) => [existing.get(id)!.gatewayModelId || id, model.gatewayModelId]))
}

function storedApiKey(apiKey: ApiKey & { keyChangedAt?: string }) {
  const { id, ...data } = apiKey
  void id
  return stripUndefined(data)
}

function nextApiKeyChangeAt(previous: StoredGatewayKey) {
  const priorAt = Date.parse(previous.keyChangedAt || previous.createdAt)
  return new Date(Math.max(Date.now(), Number.isFinite(priorAt) ? priorAt + 1 : 0)).toISOString()
}

interface ApiKeyIndexData {
  workspaceId?: string
  workspaceStorageMode?: WorkspaceStorageMode
  apiKeyId?: string
  name?: string
  createdAt?: string
}

interface DeletedApiKeyNameData {
  apiKeyId?: string
  name?: string
  workspaceId?: string
  deletedAt?: string
}

function apiKeyIndexDocumentForWorkspace(workspaceId: string, workspaceStorageMode: WorkspaceStorageMode, apiKey: ApiKey): Required<ApiKeyIndexData> {
  return {
    workspaceId,
    workspaceStorageMode,
    apiKeyId: apiKey.id,
    name: apiKey.name,
    createdAt: apiKey.createdAt,
  }
}

function apiKeyIndexDocument(apiKey: ApiKey): Required<ApiKeyIndexData> {
  return apiKeyIndexDocumentForWorkspace(currentWorkspaceId(), workspaceContext().storageMode, apiKey)
}

function storedAlias(alias: ModelAlias) {
  const { id, ...data } = alias
  void id
  return stripUndefined(data)
}

function storedCombo(combo: ModelCombo) {
  const { id, ...data } = combo
  void id
  return stripUndefined(data)
}

type RoutingData = Pick<AppData, "providers" | "providerApiKeys" | "models" | "aliases" | "combos">
type CatalogData = Pick<AppData, "providers" | "models" | "aliases" | "combos">
interface DataCache<T> { data: T; expiresAt: number; revision?: string; fullRefreshAt?: number }

function clearReadCache<T>(cache: ReadCache<T>) {
  cache.value = undefined
  cache.expiresAt = 0
  cache.inflight = undefined
}

function clearReadCacheMap<T>(cache: Map<string, ReadCache<T>>) {
  cache.clear()
}

async function cachedRead<T>(cache: ReadCache<T>, loader: () => Promise<T>, superseded?: Map<string, ReadCache<T>>): Promise<T> {
  const now = Date.now()
  if (cache.value !== undefined && cache.expiresAt > now) return cache.value
  if (cache.inflight) return cache.inflight

  const state = workspaceCacheState()
  const generation = state.generation
  const promise = loader().then((value) => {
    if (generation === state.generation && cache.inflight === promise) {
      // A complete snapshot serves scoped reads too. Drop duplicate rows only
      // after successful publication; detached in-flight reads can still finish.
      superseded?.clear()
      cache.value = value
      cache.expiresAt = Date.now() + cacheTtlMs
    }
    return value
  }).finally(() => {
    if (cache.inflight === promise) cache.inflight = undefined
  })
  cache.inflight = promise
  return promise
}

function parallelMap<T, R>(items: readonly T[], mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
  return mapConcurrent(items, databaseChildReadConcurrency, mapper)
}

function providerScopedCache<T>(cache: Map<string, ReadCache<T>>, providerId: string) {
  const cached = cache.get(providerId)
  if (cached) {
    cache.delete(providerId)
    cache.set(providerId, cached)
    return cached
  }
  while (cache.size >= maximumProviderScopedCacheEntries) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  const entry: ReadCache<T> = { expiresAt: 0 }
  cache.set(providerId, entry)
  return entry
}

function cacheApiKeyLookup(hash: string, value: IndexedApiKey | undefined) {
  if (!apiKeyLookupCache.has(hash) && apiKeyLookupCache.size >= maximumApiKeyLookupEntries) {
    const oldest = apiKeyLookupCache.keys().next().value
    if (oldest !== undefined) apiKeyLookupCache.delete(oldest)
  }
  const metadata = value ? { ...value, apiKey: { ...value.apiKey, key: "" } } : null
  apiKeyLookupCache.set(hash, { value: metadata, expiresAt: Date.now() + (value ? apiKeyCacheTtlMs : apiKeyNegativeCacheTtlMs) })
}

function apiKeyCacheKey(hash: string) {
  return `${apiKeyCachePrefix}${hash}`
}

function cacheApiKeyLookupInCache(hash: string, value: IndexedApiKey | undefined) {
  const record = value
    ? JSON.stringify({
      workspaceId: value.workspaceId,
      workspaceStorageMode: value.workspaceStorageMode,
      apiKeyId: value.apiKey.id,
      name: value.apiKey.name,
      createdAt: value.apiKey.createdAt,
    })
    : apiKeyCacheMiss
  void localCacheSet(apiKeyCacheKey(hash), record, value ? apiKeyCacheTtlMs : apiKeyNegativeCacheTtlMs)
}

async function readApiKeyLookupFromCache(hash: string): Promise<IndexedApiKey | null | undefined> {
  const raw = await localCacheGet(apiKeyCacheKey(hash))
  if (raw === undefined || raw === null) return undefined
  if (raw === apiKeyCacheMiss) return null
  try {
    const value = JSON.parse(raw) as { workspaceId?: unknown; workspaceStorageMode?: unknown; apiKeyId?: unknown; name?: unknown; createdAt?: unknown }
    if (typeof value.workspaceId !== "string" || typeof value.apiKeyId !== "string" || typeof value.name !== "string" || typeof value.createdAt !== "string") return undefined
    return {
      workspaceId: value.workspaceId,
      workspaceStorageMode: "scoped",
      apiKey: { id: value.apiKeyId, name: value.name, key: "", createdAt: value.createdAt },
    }
  } catch {
    return undefined
  }
}

function invalidateApiKeyLookupCache(hashes?: Iterable<string>) {
  // Advance the generation so an already-running lookup cannot repopulate a
  // value that was changed while its database read was in flight.
  apiKeyLookupGeneration += 1
  apiKeyNamesCache = undefined
  deletedApiKeyNamesCache = undefined
  if (hashes) {
    const cacheKeys: string[] = []
    for (const hash of hashes) {
      apiKeyLookupCache.delete(hash)
      apiKeyLookupInflight.delete(hash)
      cacheKeys.push(apiKeyCacheKey(hash))
    }
    if (!isMemoryBackend()) void localCacheDelete(...cacheKeys)
    return
  }
  apiKeyLookupCache.clear()
  apiKeyLookupInflight.clear()
}

export function invalidateRoutingCaches() {
  const state = workspaceCacheState()
  state.generation += 1
  state.routingDataCache = undefined
  state.routingDataReadPromise = undefined
  state.catalogDataCache = undefined
  state.catalogDataReadPromise = undefined
  state.routingRevisionCache = undefined
  state.routingRevisionReadPromise = undefined
  clearReadCache(state.providersCache)
  clearReadCache(state.allProviderApiKeysCache)
  clearReadCache(state.modelsCache)
  clearReadCache(state.aliasesCache)
  clearReadCache(state.combosCache)
  clearReadCache(state.apiKeysCache)
  clearReadCacheMap(state.providerApiKeysCache)
  clearReadCacheMap(state.providerModelsCache)
  state.apiKeyHashIndex = undefined
}

/** Monotonic in-process revision for callers that must reject stale snapshots. */
export function routingConfigurationRevision() {
  return workspaceCacheState().generation
}

function invalidateGatewayApiKeyCaches(hashes?: Iterable<string>) {
  invalidateRoutingCaches()
  invalidateApiKeyLookupCache(hashes)
}

function validateProviderApiKeyInput(input: ProviderApiKeyInput) {
  const withoutApiKeyValue = input.credentialKind === "codex-oauth"
  if (!input.originalId && (typeof input.name !== "string" || !input.name.trim())) {
    throw new Error("API key name is required.")
  }
  if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80)) {
    throw new Error("API key name must be between 1 and 80 characters.")
  }
  if (!withoutApiKeyValue && !input.originalId && (typeof input.key !== "string" || !input.key.trim())) {
    throw new Error("API key value is required.")
  }
  if (!withoutApiKeyValue && input.key !== undefined && input.key !== "__unchanged__" && (typeof input.key !== "string" || !input.key.trim())) {
    throw new Error("API key value is required.")
  }
  if (!withoutApiKeyValue && input.key === "__unchanged__" && !input.originalId) throw new Error("API key value is required.")
  if (input.rpmLimit !== undefined && input.rpmLimit !== null && (!Number.isSafeInteger(input.rpmLimit) || input.rpmLimit <= 0)) {
    throw new Error("RPM limit must be a positive whole number.")
  }
  if (input.tokensPerMinute !== undefined && input.tokensPerMinute !== null && (!Number.isSafeInteger(input.tokensPerMinute) || input.tokensPerMinute <= 0)) {
    throw new Error("TPM limit must be a positive whole number.")
  }
  if (input.maxConcurrency !== undefined && input.maxConcurrency !== null && (!Number.isSafeInteger(input.maxConcurrency) || input.maxConcurrency <= 0)) {
    throw new Error("Maximum concurrency must be a positive whole number.")
  }
  if (input.priority !== undefined && (!Number.isSafeInteger(input.priority) || input.priority < 0 || input.priority > 100)) {
    throw new Error("Priority must be a whole number from 0 to 100.")
  }
}

function validateAliasInput(input: Partial<ModelAlias> & { originalId?: string }) {
  if (input.transforms !== undefined) normalizeComboCustomPayload({ $transforms: input.transforms })
  if (!input.originalId && (typeof input.name !== "string" || !input.name.trim())) {
    throw new Error("Alias name is required.")
  }
  if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80)) {
    throw new Error("Alias name must be between 1 and 80 characters.")
  }
  if (input.alias !== undefined && (typeof input.alias !== "string" || !cleanAliasId(input.alias))) {
    throw new Error("Alias is required.")
  }
  if (input.targetModelId !== undefined && (typeof input.targetModelId !== "string" || !input.targetModelId.trim())) {
    throw new Error("Alias target model is required.")
  }
  if (input.sharedModelId !== undefined && typeof input.sharedModelId !== "string") {
    throw new Error("Shared model reference is invalid.")
  }
}

function validateComboInput(input: Partial<ModelCombo> & { originalId?: string }) {
  if (!input.originalId && (typeof input.name !== "string" || !input.name.trim())) throw new Error("Combo name is required.")
  if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80)) throw new Error("Combo name must be between 1 and 80 characters.")
  if (input.combo !== undefined && (typeof input.combo !== "string" || !cleanAliasId(input.combo))) throw new Error("Combo gateway ID is required.")
  if (input.members !== undefined && (!Array.isArray(input.members) || input.members.some((member) => !member || typeof member.modelId !== "string" || !member.modelId.trim()))) throw new Error("Combo models are invalid.")
}

function managedModelInput(existing: Model | undefined, input: Partial<Model>, discover: boolean) {
  if (discover) {
    if (existing && existing.source !== "discovered") throw new Error("Custom model owns this gateway ID.")
    return { ...input, source: "discovered" as const, enabled: existing?.enabled ?? true }
  }
  if (input.fixedCatalogLink !== undefined) {
    const rest = { ...input }
    delete rest.fixedCatalogLink
    input = rest
  }
  if (existing?.source === "discovered" && !modelUnavailable(existing)) {
    if (isFixedCatalogModel(existing) && (input.name !== undefined || input.gatewayModelId !== undefined || input.upstreamModel !== undefined)) throw new Error("Fixed catalog link is managed automatically.")
    if (input.gatewayModelId && input.gatewayModelId !== existing.gatewayModelId || input.upstreamModel && input.upstreamModel !== existing.upstreamModel || input.name && input.name !== existing.name || input.source && input.source !== existing.source || input.discovery) throw new Error("Discovered model identity is managed automatically.")
  }
  return input
}

function protectedRealtimeId(id: string) {
  return builtInCodexModels.some(model => id === `codex/${model}`)
}

function checkRealtimeMutation(prefix: string, existing: Model | undefined, input: Partial<Model> & { originalId?: string }, discover: boolean) {
  const existingProtected = !!existing && (protectedRealtimeId(existing.gatewayModelId || existing.id) || isLiveTarget({ prefix }, existing))
  const requestedId = normalizedGatewayId(input.gatewayModelId || (!input.originalId ? input.id : undefined) || existing?.gatewayModelId || existing?.id || "")
  const requestedUpstream = input.upstreamModel || existing?.upstreamModel || ""
  const requestedProtected = protectedRealtimeId(requestedId) || prefix === "codex" && builtInCodexModels.includes(requestedUpstream)
  if (!existingProtected && !requestedProtected) return
  if (existingProtected && !discover && existing?.enabled === false && input.enabled === true && Object.keys(input).every(key => key === "originalId" || key === "enabled")) return
  throw new Error("Built-in realtime models cannot be changed.")
}

/** Internal catalog writer; ownership is checked again inside the transaction. */
export async function reconcileDiscoveredModel(providerId: string, input: Pick<Model, "gatewayModelId" | "name" | "upstreamModel" | "discovery" | "fixedCatalogLink">) {
  const model = isMemoryBackend() ? memoryUpsertModel(providerId, input, true) : await sqliteUpsertModel(providerId, input, true)
  invalidateRoutingCaches()
  return model
}

// -------------------------------------------------------------------------------------------------
// Memory backend
// -------------------------------------------------------------------------------------------------

interface MemoryState {
  providers: Map<string, Provider>
  providerApiKeys: Map<string, Map<string, ProviderApiKey>>
  models: Map<string, Map<string, Model>>
  aliases: Map<string, ModelAlias>
  combos: Map<string, ModelCombo>
  gatewayIds: Map<string, string>
  apiKeys: Map<string, ApiKey>
  apiKeyIndexes: Map<string, string>
  deletedApiKeyNames: Map<string, string>
  initialized: boolean
}

interface MemoryRoot { states: Map<string, MemoryState>; openMode?: OpenMode }
declare global { var __rawrouteMemoryStore: MemoryRoot | undefined }
function memoryRoot(): MemoryRoot {
  return globalThis.__rawrouteMemoryStore ||= { states: new Map<string, MemoryState>() }
}

function newMemoryState(): MemoryState {
  return { providers: new Map(), providerApiKeys: new Map(), models: new Map(), aliases: new Map(), combos: new Map(), gatewayIds: new Map(), apiKeys: new Map(), apiKeyIndexes: new Map(), deletedApiKeyNames: new Map(), initialized: false }
}

function ensureMemorySeeded(workspaceId = currentWorkspaceId()): MemoryState {
  let memory = memoryRoot().states.get(workspaceId)
  if (!memory) {
    memory = newMemoryState()
    memoryRoot().states.set(workspaceId, memory)
  }
  if (!memory.initialized) {
    if (workspaceId === DEFAULT_WORKSPACE_ID) {
    const seedKey = initialGatewayApiKey()
    memory.apiKeys.set(seedKey.id, seedKey)
    memory.apiKeyIndexes.set(apiKeyValueHash(seedKey.key), seedKey.id)
    appendMemoryAudit({ action: "credential.create", resource: "gateway-key", workspaceId: DEFAULT_WORKSPACE_ID, result: "success" })
    }
    memory.initialized = true
  }
  return memory
}

function memorySnapshot(state: MemoryState) {
  return {
    providers: new Map(state.providers),
    providerApiKeys: new Map(state.providerApiKeys),
    models: new Map(state.models),
    aliases: new Map(state.aliases),
    combos: new Map(state.combos),
    apiKeys: new Map(state.apiKeys),
    apiKeyIndexes: new Map(state.apiKeyIndexes),
    deletedApiKeyNames: new Map(state.deletedApiKeyNames),
  }
}

function memoryApiKeyOwner(hash: string) {
  for (const [workspaceId, state] of memoryRoot().states) {
    const apiKeyId = state.apiKeyIndexes.get(hash)
    if (apiKeyId) return { workspaceId, apiKeyId }
  }
  return undefined
}

function memoryFindApiKeyByHash(hash: string) {
  const indexedOwner = memoryApiKeyOwner(hash)
  if (indexedOwner) {
    const indexedApiKey = memoryRoot().states.get(indexedOwner.workspaceId)?.apiKeys.get(indexedOwner.apiKeyId)
    if (indexedApiKey && gatewayKeyHash(indexedApiKey) === hash) {
      return { workspaceId: indexedOwner.workspaceId, apiKey: indexedApiKey }
    }
    memoryRoot().states.get(indexedOwner.workspaceId)?.apiKeyIndexes.delete(hash)
  }

  let found: { workspaceId: string; apiKey: ApiKey } | undefined
  for (const [workspaceId, state] of memoryRoot().states) {
    for (const apiKey of state.apiKeys.values()) {
      if (gatewayKeyHash(apiKey) !== hash) continue
      if (found) return undefined
      found = { workspaceId, apiKey }
    }
  }
  if (!found) return undefined
  memoryRoot().states.get(found.workspaceId)?.apiKeyIndexes.set(hash, found.apiKey.id)
  return found
}

function memoryApiKeyValueExists(hash: string) {
  if (memoryFindApiKeyByHash(hash)) return true
  for (const state of memoryRoot().states.values()) {
    for (const apiKey of state.apiKeys.values()) {
      if (gatewayKeyHash(apiKey) === hash) return true
    }
  }
  return false
}

// -------------------------------------------------------------------------------------------------
// SQLite document backend
// -------------------------------------------------------------------------------------------------

let localDatabase: SqliteDatabase | undefined

function getLocalDatabase(): SqliteDatabase {
  initializeAiPersistence()
  return localDatabase ||= getSqliteDatabase()
}

function workspaceRootRef(workspaceId = currentWorkspaceId()) {
  return getLocalDatabase().collection(`${collectionPrefix()}_workspaces`).doc(workspaceId)
}

function apiKeysRefForWorkspace(workspaceId: string) {
  return workspaceRootRef(workspaceId).collection("apiKeys")
}

function providersRef() {
  return workspaceRootRef().collection("providers")
}

export function providerRef(providerId: string) {
  return providersRef().doc(providerId)
}

export function providerApiKeysRef(providerId: string) {
  return providerRef(providerId).collection("apiKeys")
}

export function providerApiKeyRef(providerId: string, apiKeyId: string) {
  return providerApiKeysRef(providerId).doc(apiKeyId)
}

function modelsRef(providerId: string) {
  return providerRef(providerId).collection("models")
}

function modelRef(providerId: string, modelId: string) {
  return modelsRef(providerId).doc(modelId)
}

/** Local model access for a composed configuration transaction. */
export async function modelInTransaction(transaction: Transaction, providerId: string, modelId: string) {
  const snapshot = await transaction.get(modelRef(providerId, modelId))
  return snapshot.exists ? modelFromSnapshot(snapshot, providerId) : undefined
}

export async function providerInTransaction(transaction: Transaction, providerId: string) {
  const snapshot = await transaction.get(providerRef(providerId))
  return snapshot.exists ? providerFromSnapshot(snapshot) : undefined
}

export function memoryProviderConfiguration(providerId: string) {
  return ensureMemorySeeded().providers.get(providerId)
}

export function memoryModelRoutingReferences(model: Model) {
  const state = ensureMemorySeeded()
  return [...state.aliases.values()].some(alias => !alias.sharedModelId && alias.targetModelId === model.gatewayModelId)
    || [...state.combos.values()].some(combo => combo.members.some(member => !member.sharedModelId && member.modelId === model.gatewayModelId))
}

export async function modelRoutingReferencesInTransaction(transaction: Transaction, model: Model) {
  const [aliases, combos] = await Promise.all([transaction.get(aliasesRef()), transaction.get(combosRef())])
  return aliases.docs.some(doc => { const alias = aliasFromSnapshot(doc); return !alias.sharedModelId && alias.targetModelId === model.gatewayModelId })
    || combos.docs.some(doc => comboFromSnapshot(doc).members.some(member => !member.sharedModelId && member.modelId === model.gatewayModelId))
}

export function stageModelConfiguration(transaction: Transaction, model: Model) {
  transaction.set(modelRef(model.providerId, model.id), storedModel(model))
}

export function memoryModelConfiguration(providerId: string, modelId: string) {
  return ensureMemorySeeded().models.get(providerId)?.get(modelId)
}

/** Synchronous existence check for callers that must validate while already
 * inside a synchronous memory commit. */
export function memoryModelExists(modelId: string) {
  for (const slot of ensureMemorySeeded().models.values()) if (slot.has(modelId)) return true
  return false
}

/** Prepare identity changes against a private copy, then publish after all validation. */
export function prepareMemoryModelIdentity(providerId: string, input: Partial<Model> & { originalId?: string }) {
  const live = ensureMemorySeeded()
  const staged: MemoryState = { ...live, providers: new Map(live.providers), models: new Map([...live.models].map(([id, models]) => [id, new Map(models)])), gatewayIds: new Map(live.gatewayIds) }
  const model = memoryUpsertModel(providerId, input, false, staged)
  return { model, commit: (configured: Model) => {
    staged.models.get(providerId)!.set(configured.id, configured)
    live.providers = staged.providers
    live.models = staged.models
    live.gatewayIds = staged.gatewayIds
  } }
}

/** Resolve ownership inside the caller's transaction, without joining the database queue again. */
export async function modelExistsInTransaction(transaction: Transaction, modelId: string) {
  const providers = await transaction.get(providersRef())
  for (const provider of providers.docs) {
    if ((await transaction.get(modelRef(provider.id, modelId))).exists) return true
  }
  return false
}

function aliasesRef() {
  return workspaceRootRef().collection("aliases")
}

function aliasRef(aliasId: string) {
  return aliasesRef().doc(aliasId)
}

function combosRef() {
  return workspaceRootRef().collection("combos")
}

function comboRef(comboId: string) {
  return combosRef().doc(comboId)
}

function gatewayIdRef(id: string) {
  return workspaceRootRef().collection("gatewayIds").doc(Buffer.from(id, "utf8").toString("base64url"))
}

function apiKeysRef() {
  return apiKeysRefForWorkspace(currentWorkspaceId())
}

function apiKeyRef(apiKeyId: string) {
  return apiKeysRef().doc(apiKeyId)
}

function apiKeyIndexesRef() {
  return getLocalDatabase().collection(`${collectionPrefix()}_api_key_indexes`)
}

/** Name-only tombstones for deleted keys; never consulted for authentication. */
function deletedApiKeyNamesRef() {
  return getLocalDatabase().collection(`${collectionPrefix()}_deleted_api_key_names`)
}

function routingRevisionRef(workspaceId = currentWorkspaceId()) {
  return getLocalDatabase().collection(`${collectionPrefix()}_routing_revisions`).doc(workspaceId)
}

export function bumpRoutingRevision(transaction: Transaction) {
  transaction.set(routingRevisionRef(), {
    revision: FieldValue.increment(1),
    updatedAt: new Date().toISOString(),
  }, { merge: true })
}

function apiKeyIndexRef(hash: string) {
  return apiKeyIndexesRef().doc(hash)
}

// -------------------------------------------------------------------------------------------------
// Public API
// -------------------------------------------------------------------------------------------------

export async function listProviders(): Promise<Provider[]> {
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    return [...state.providers.values()].sort((a, b) => a.name.localeCompare(b.name))
  }
  return cachedRead(workspaceCacheState().providersCache, sqliteListProviders)
}

export async function getProvider(providerId: string): Promise<Provider | undefined> {
  if (isMemoryBackend()) {
    return ensureMemorySeeded().providers.get(providerId)
  }
  const cache = workspaceCacheState().providersCache
  if (cache.value && cache.expiresAt > Date.now()) {
    return cache.value.find((provider) => provider.id === providerId)
  }
  return sqliteGetProvider(providerId)
}

export async function upsertProvider(input: Partial<Provider> & { originalId?: string }, expected?: Provider): Promise<Provider> {
  const provider = isMemoryBackend() ? memorySecurityMutation("provider", "config.update", () => memoryUpsertProvider(input, expected)) : await sqliteUpsertProvider(input, expected)
  invalidateRoutingCaches()
  return provider
}

export async function deleteProvider(providerId: string): Promise<void> {
  if (isMemoryBackend()) memorySecurityMutation("provider", "config.delete", () => memoryDeleteProvider(providerId))
  else await sqliteDeleteProvider(providerId)
  invalidateRoutingCaches()
}

// Index each complete SQLite snapshot once. Replacing the snapshot also retires
// its groups; callers still get their own arrays as they did with filter().
function providerGroups<T extends { providerId: string }>(compare?: (left: T, right: T) => number) {
  const snapshots = new WeakMap<T[], Map<string, T[]>>()
  return (rows: T[], providerId: string) => {
    let groups = snapshots.get(rows)
    if (!groups) {
      groups = Map.groupBy(rows, row => row.providerId)
      if (compare) for (const group of groups.values()) group.sort(compare)
      snapshots.set(rows, groups)
    }
    return groups.get(providerId)
  }
}

const groupedModels = providerGroups<Model>()
const groupedCredentials = providerGroups<ProviderApiKey>(compareProviderApiKeys)

export async function listProviderApiKeys(providerId: string): Promise<ProviderApiKey[]> {
  if (isMemoryBackend()) {
    const map = ensureMemorySeeded().providerApiKeys.get(providerId) || new Map<string, ProviderApiKey>()
    return [...map.values()].sort(compareProviderApiKeys)
  }
  const state = workspaceCacheState()
  if (state.allProviderApiKeysCache.value && state.allProviderApiKeysCache.expiresAt > Date.now()) {
    return groupedCredentials(state.allProviderApiKeysCache.value, providerId)?.slice() ?? []
  }
  return cachedRead(providerScopedCache(state.providerApiKeysCache, providerId), () => sqliteListProviderApiKeys(providerId))
}

/** Read the committed provider and credentials together for an outbound attempt. */
export async function getProviderCredentialRoutingSnapshot(providerId: string): Promise<{ provider?: Provider; apiKeys: ProviderApiKey[] }> {
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    const provider = state.providers.get(providerId)
    const apiKeys = [...(state.providerApiKeys.get(providerId)?.values() || [])].sort(compareProviderApiKeys)
    return { provider, apiKeys }
  }
  return getLocalDatabase().runTransaction(async (transaction) => {
    const [providerSnapshot, apiKeySnapshot] = await Promise.all([
      transaction.get(providerRef(providerId)),
      transaction.get(providerApiKeysRef(providerId)),
    ])
    return {
      provider: providerSnapshot.exists ? providerFromSnapshot(providerSnapshot) : undefined,
      apiKeys: apiKeySnapshot.docs.map((document) => providerApiKeyFromSnapshot(document, providerId)).sort(compareProviderApiKeys),
    }
  })
}

/**
 * Run pre-dispatch selection and initiate the request against the same committed
 * provider/credential snapshot. The callback must return synchronously; it may
 * start I/O but must not await the upstream response while holding the DB queue.
 */
export async function withProviderCredentialRoutingSnapshot<T>(
  providerId: string,
  callback: (snapshot: { provider?: Provider; apiKeys: ProviderApiKey[] }) => T & (T extends PromiseLike<unknown> ? never : unknown),
): Promise<T> {
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    const provider = state.providers.get(providerId)
    const apiKeys = [...(state.providerApiKeys.get(providerId)?.values() || [])].sort(compareProviderApiKeys)
    const result = callback({ provider, apiKeys })
    if (isPromiseLike(result)) throw new TypeError("Provider routing snapshot callbacks must complete synchronously.")
    return result
  }
  let callbackResult: T | undefined
  let callbackCalled = false
  await getLocalDatabase().runTransaction(async (transaction) => {
    const [providerSnapshot, apiKeySnapshot] = await Promise.all([
      transaction.get(providerRef(providerId)),
      transaction.get(providerApiKeysRef(providerId)),
    ])
    return {
      provider: providerSnapshot.exists ? providerFromSnapshot(providerSnapshot) : undefined,
      apiKeys: apiKeySnapshot.docs.map((document) => providerApiKeyFromSnapshot(document, providerId)).sort(compareProviderApiKeys),
    }
  }, (snapshot) => {
    const result = callback(snapshot)
    if (isPromiseLike(result)) throw new TypeError("Provider routing snapshot callbacks must complete synchronously.")
    callbackResult = result
    callbackCalled = true
  })
  if (!callbackCalled) throw new Error("Provider routing snapshot did not commit.")
  return callbackResult as T
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null
    && (typeof value === "object" || typeof value === "function")
    && typeof (value as { then?: unknown }).then === "function"
}

export async function getProviderApiKey(providerId: string, apiKeyId: string): Promise<ProviderApiKey | undefined> {
  if (isMemoryBackend()) return ensureMemorySeeded().providerApiKeys.get(providerId)?.get(apiKeyId)
  const state = workspaceCacheState()
  const cached = state.providerApiKeysCache.get(providerId)
  if (cached?.value && cached.expiresAt > Date.now()) return cached.value.find((apiKey) => apiKey.id === apiKeyId)
  if (state.allProviderApiKeysCache.value && state.allProviderApiKeysCache.expiresAt > Date.now()) {
    return groupedCredentials(state.allProviderApiKeysCache.value, providerId)?.find(apiKey => apiKey.id === apiKeyId)
  }
  const snapshot = await providerApiKeyRef(providerId, apiKeyId).get()
  return snapshot.exists ? providerApiKeyFromSnapshot(snapshot, providerId) : undefined
}

function compareProviderApiKeys(left: ProviderApiKey, right: ProviderApiKey) {
  return (right.priority ?? 0) - (left.priority ?? 0) || left.createdAt.localeCompare(right.createdAt)
}

export async function reorderProviderApiKeys(providerId: string, orderedIds: string[]): Promise<void> {
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    const slot = state.providerApiKeys.get(providerId)
    if (!slot || slot.size !== orderedIds.length || orderedIds.some((id) => !slot.has(id))) throw new Error("API key order is out of date.")
    orderedIds.forEach((id, index) => slot.set(id, { ...slot.get(id)!, priority: orderedIds.length - index - 1 }))
    appendMemoryAudit({ resource: "provider-credential", action: "credential.update", workspaceId: currentWorkspaceId(), result: "success" })
  } else {
    await sqliteReorderProviderApiKeys(providerId, orderedIds)
  }
  invalidateRoutingCaches()
}

export async function listAllProviderApiKeys(): Promise<ProviderApiKey[]> {
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    const out: ProviderApiKey[] = []
    for (const slot of state.providerApiKeys.values()) out.push(...slot.values())
    return out
  }
  const state = workspaceCacheState()
  return cachedRead(state.allProviderApiKeysCache, sqliteListAllProviderApiKeys, state.providerApiKeysCache)
}

export async function upsertProviderApiKey(providerId: string, input: ProviderApiKeyInput): Promise<ProviderApiKey> {
  validateProviderApiKeyInput(input)
  const apiKey = isMemoryBackend() ? memorySecurityMutation("provider-credential", input.originalId ? "credential.update" : "credential.create", () => memoryUpsertProviderApiKey(providerId, input)) : await sqliteUpsertProviderApiKey(providerId, input)
  invalidateRoutingCaches()
  return apiKey
}

export async function deleteProviderApiKey(providerId: string, apiKeyId: string): Promise<void> {
  if (isMemoryBackend()) memorySecurityMutation("provider-credential", "credential.revoke", () => memoryDeleteProviderApiKey(providerId, apiKeyId))
  else await sqliteDeleteProviderApiKey(providerId, apiKeyId)
  invalidateRoutingCaches()
}

export async function listModels(): Promise<Model[]> {
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    const out: Model[] = []
    for (const slot of state.models.values()) out.push(...slot.values())
    return out
  }
  const state = workspaceCacheState()
  return cachedRead(state.modelsCache, sqliteListModels, state.providerModelsCache)
}

export async function listProviderModels(providerId: string): Promise<Model[]> {
  if (isMemoryBackend()) {
    const map = ensureMemorySeeded().models.get(providerId) || new Map<string, Model>()
    return [...map.values()]
  }
  const state = workspaceCacheState()
  if (state.modelsCache.value && state.modelsCache.expiresAt > Date.now()) {
    return groupedModels(state.modelsCache.value, providerId)?.slice() ?? []
  }
  return cachedRead(providerScopedCache(state.providerModelsCache, providerId), () => sqliteListProviderModels(providerId))
}

export async function upsertModel(providerId: string, input: Partial<Model> & { originalId?: string }): Promise<Model> {
  const model = isMemoryBackend() ? memorySecurityMutation("model", "config.update", () => memoryUpsertModel(providerId, input)) : await sqliteUpsertModel(providerId, input)
  invalidateRoutingCaches()
  return model
}

export async function deleteModel(providerId: string, modelId: string): Promise<void> {
  if (protectedRealtimeId(modelId)) throw new Error("Built-in realtime models cannot be changed.")
  if (isMemoryBackend()) memorySecurityMutation("model", "config.delete", () => memoryDeleteModel(providerId, modelId))
  else await sqliteDeleteModel(providerId, modelId)
  invalidateRoutingCaches()
}

export async function listAliases(): Promise<ModelAlias[]> {
  if (isMemoryBackend()) {
    return [...ensureMemorySeeded().aliases.values()].sort(compareAliases)
  }
  return cachedRead(workspaceCacheState().aliasesCache, sqliteListAliases)
}

function compareAliases(left: ModelAlias, right: ModelAlias) {
  return left.alias.localeCompare(right.alias, undefined, { sensitivity: "base", numeric: true })
}

export async function upsertAlias(input: Partial<ModelAlias> & { originalId?: string }): Promise<ModelAlias> {
  validateAliasInput(input)
  const alias = isMemoryBackend() ? memorySecurityMutation("alias", "config.update", () => memoryUpsertAlias(input)) : await sqliteUpsertAlias(input)
  invalidateRoutingCaches()
  return alias
}

export async function deleteAlias(aliasId: string): Promise<void> {
  if (isMemoryBackend()) memorySecurityMutation("alias", "config.delete", () => memoryDeleteAlias(aliasId))
  else await sqliteDeleteAlias(aliasId)
  invalidateRoutingCaches()
}

export async function listCombos(): Promise<ModelCombo[]> {
  if (isMemoryBackend()) return [...ensureMemorySeeded().combos.values()].sort(compareCombos)
  return cachedRead(workspaceCacheState().combosCache, sqliteListCombos)
}

function compareCombos(left: ModelCombo, right: ModelCombo) {
  return left.combo.localeCompare(right.combo, undefined, { sensitivity: "base", numeric: true })
}

type ExpectedComboModel = Pick<Model, "id" | "providerId" | "gatewayModelId">

export async function upsertCombo(input: Partial<ModelCombo> & { originalId?: string }, expectedLocalModels?: ExpectedComboModel[]): Promise<ModelCombo> {
  validateComboInput(input)
  const combo = isMemoryBackend() ? memorySecurityMutation("combo", "config.update", () => {
    for (const expected of expectedLocalModels || []) {
      if (memoryModelConfiguration(expected.providerId, expected.id)?.gatewayModelId !== expected.gatewayModelId) throw new Error("A combo model changed. Reload and try again.")
    }
    return memoryUpsertCombo(input)
  }) : await sqliteUpsertCombo(input, expectedLocalModels)
  invalidateRoutingCaches()
  return combo
}

export async function deleteCombo(comboId: string): Promise<void> {
  if (isMemoryBackend()) memorySecurityMutation("combo", "config.delete", () => memoryDeleteCombo(comboId))
  else await sqliteDeleteCombo(comboId)
  invalidateRoutingCaches()
}

export async function listApiKeys(): Promise<ApiKey[]> {
  if (isMemoryBackend()) {
    return [...ensureMemorySeeded().apiKeys.values()]
  }
  const state = workspaceCacheState()
  const apiKeys = await cachedRead(state.apiKeysCache, sqliteListApiKeys)
  if (!state.apiKeyHashIndex && state.apiKeysCache.value === apiKeys && state.apiKeysCache.expiresAt > Date.now()) {
    state.apiKeyHashIndex = new Map(apiKeys.map((apiKey) => [gatewayKeyHash(apiKey), apiKey]))
  }
  return apiKeys
}

/**
 * Return names from the global API-key index without exposing key values.
 * Public usage can contain historical events whose key document belongs to a
 * different workspace; this lets the dashboard render the real name instead
 * of inventing a placeholder or showing the document ID.
 */
export async function listIndexedApiKeyNames(): Promise<Map<string, string>> {
  if (isMemoryBackend()) {
    const names = new Map<string, string>()
    for (const state of memoryRoot().states.values()) {
      for (const apiKey of state.apiKeys.values()) names.set(apiKey.id, apiKey.name)
    }
    return names
  }
  const now = Date.now()
  if (apiKeyNamesCache && apiKeyNamesCache.expiresAt > now) return apiKeyNamesCache.value
  if (apiKeyNamesCache?.inflight) return apiKeyNamesCache.inflight
  const generation = apiKeyLookupGeneration
  const promise = apiKeyIndexesRef().get().then((snapshot) => {
    const names = new Map<string, string>()
    for (const document of snapshot.docs) {
      const data = document.data() as ApiKeyIndexData
      if (typeof data.apiKeyId === "string" && typeof data.name === "string" && data.name.trim()) names.set(data.apiKeyId, data.name.trim())
    }
    if (generation === apiKeyLookupGeneration) apiKeyNamesCache = { value: names, expiresAt: Date.now() + apiKeyCacheTtlMs }
    return names
  }).finally(() => {
    if (apiKeyNamesCache?.inflight === promise) apiKeyNamesCache.inflight = undefined
  })
  apiKeyNamesCache = { value: new Map(), expiresAt: 0, inflight: promise }
  return promise
}

/**
 * Names archived when keys were deleted, so historical usage keeps real labels.
 * Tombstones hold names only and are never used to authenticate requests.
 * Admin callers pass their workspace: deletion must not make a name discoverable
 * outside its workspace. Public views read globally, like the live key index.
 */
export async function listDeletedApiKeyNames(workspaceId?: string): Promise<Map<string, string>> {
  const entries = await readDeletedApiKeyNames()
  const names = new Map<string, string>()
  for (const [apiKeyId, entry] of entries) {
    if (workspaceId === undefined || entry.workspaceId === workspaceId) names.set(apiKeyId, entry.name)
  }
  return names
}

async function readDeletedApiKeyNames(): Promise<Map<string, { name: string; workspaceId: string }>> {
  if (isMemoryBackend()) {
    const names = new Map<string, { name: string; workspaceId: string }>()
    for (const [ownerWorkspaceId, state] of memoryRoot().states) {
      for (const [apiKeyId, name] of state.deletedApiKeyNames) names.set(apiKeyId, { name, workspaceId: ownerWorkspaceId })
    }
    return names
  }
  const now = Date.now()
  if (deletedApiKeyNamesCache && deletedApiKeyNamesCache.expiresAt > now) return deletedApiKeyNamesCache.value
  if (deletedApiKeyNamesCache?.inflight) return deletedApiKeyNamesCache.inflight
  const generation = apiKeyLookupGeneration
  const promise = deletedApiKeyNamesRef().get().then((snapshot) => {
    const names = new Map<string, { name: string; workspaceId: string }>()
    for (const document of snapshot.docs) {
      const data = document.data() as DeletedApiKeyNameData
      if (typeof data.apiKeyId === "string" && typeof data.name === "string" && data.name.trim()) names.set(data.apiKeyId, { name: data.name.trim(), workspaceId: typeof data.workspaceId === "string" ? data.workspaceId : "" })
    }
    if (generation === apiKeyLookupGeneration) deletedApiKeyNamesCache = { value: names, expiresAt: Date.now() + apiKeyCacheTtlMs }
    return names
  }).finally(() => {
    if (deletedApiKeyNamesCache?.inflight === promise) deletedApiKeyNamesCache.inflight = undefined
  })
  deletedApiKeyNamesCache = { value: new Map(), expiresAt: 0, inflight: promise }
  return promise
}

// A new session keeps old badges from returning when the mode is reactivated.
type OpenMode = { workspaceId: string; session: string }

function openModeRef() {
  return getLocalDatabase().collection(`${collectionPrefix()}_ai_settings`).doc("open_mode")
}

async function readOpenMode() {
  if (isMemoryBackend()) return memoryRoot().openMode
  return (await openModeRef().get()).data() as OpenMode | undefined
}

export async function endpointKeys() {
  const [mode, keys] = await Promise.all([readOpenMode(), listApiKeys()])
  const openMode = !mode ? "off" : mode.workspaceId === currentWorkspaceId() ? "active" : "unavailable"
  const apiKeys = keys.map((key: StoredGatewayKey) => ({
    ...publicGatewayKey(key),
    ...(key.keyPreview ? { keyPreview: key.keyPreview } : {}),
    ...(openMode === "active" && key.openSession === mode?.session ? { fromOpenMode: true } : {}),
  }))
  return { openMode, apiKeys }
}

export async function setOpenMode(enabled: boolean) {
  const workspaceId = currentWorkspaceId()
  const next = { workspaceId, session: crypto.randomUUID() }
  if (isMemoryBackend()) {
    const root = memoryRoot()
    if (root.openMode && root.openMode.workspaceId !== workspaceId) return false
    if (Boolean(root.openMode) !== enabled) memorySecurityMutation("gateway-key", "config.update", () => {
      if (enabled) root.openMode = next
      else delete root.openMode
    })
    return true
  }
  return getLocalDatabase().runTransaction(async transaction => {
    const ref = openModeRef()
    const current = await transaction.get(ref)
    if (current.exists && current.data()?.workspaceId !== workspaceId) return false
    if (current.exists === enabled) return true
    if (enabled) {
      if ((await transaction.get(workspaceRootRef(workspaceId))).data()?.status !== "active") return false
      transaction.set(ref, next)
    } else transaction.delete(ref)
    stageAudit(transaction, { workspaceId, action: "config.update", resource: "gateway-key", result: "success" })
    return true
  })
}

export async function registerOpenModeKey(value: string): Promise<IndexedApiKey | undefined> {
  const key = normalizeApiKeyValue(value)
  if (!key || key.length > 256 || key.startsWith("ek-rr-")) return undefined
  const mode = await readOpenMode()
  if (!mode) return undefined
  const workspace = await getWorkspace(mode.workspaceId)
  if (workspace?.status !== "active") return undefined
  return runInWorkspace(workspace, async () => {
    const hash = apiKeyValueHash(key)
    const id = crypto.randomUUID()
    const apiKey: StoredGatewayKey = {
      id, name: `Auto-registered ${id.slice(0, 8)}`, createdAt: new Date().toISOString(),
      key: "", keyHash: hash, keyPreview: maskApiKey(key), openSession: mode.session,
    }
    // Recheck both ownership and uniqueness at commit, including concurrent first hits.
    if (isMemoryBackend()) {
      const state = ensureMemorySeeded()
      if (memoryRoot().openMode?.session !== mode.session || memoryApiKeyValueExists(hash)) return findIndexedApiKeyByValue(key)
      memorySecurityMutation("gateway-key", "credential.create", () => {
        state.apiKeys.set(id, apiKey)
        state.apiKeyIndexes.set(hash, id)
      })
    } else {
      const created = await getLocalDatabase().runTransaction(async transaction => {
        if ((await transaction.get(openModeRef())).data()?.session !== mode.session) return false
        if ((await transaction.get(workspaceRootRef(workspace.id))).data()?.status !== "active") return false
        if ((await transaction.get(apiKeyIndexRef(hash))).exists) return false
        transaction.create(apiKeyRef(id), storedApiKey({ ...apiKey, keyChangedAt: apiKey.createdAt }))
        transaction.create(apiKeyIndexRef(hash), apiKeyIndexDocument(apiKey))
        return true
      })
      if (!created) {
        invalidateApiKeyLookupCache([hash])
        return findIndexedApiKeyByValue(key)
      }
    }
    // Public registrations should not evict the whole model and provider catalog.
    const cache = workspaceCacheState()
    clearReadCache(cache.apiKeysCache)
    cache.apiKeyHashIndex = undefined
    invalidateApiKeyLookupCache([hash])
    return { workspaceId: workspace.id, workspaceStorageMode: "scoped" as const, apiKey: publicGatewayKey(apiKey) }
  })
}

export async function createApiKey(name: string, customKey?: string): Promise<ApiKey> {
  const apiKey = isMemoryBackend() ? memorySecurityMutation("gateway-key", "credential.create", () => memoryCreateApiKey(name, customKey)) : await sqliteCreateApiKey(name, customKey)
  invalidateGatewayApiKeyCaches([apiKeyValueHash(apiKey.key)])
  return apiKey
}

export async function rotateApiKey(apiKeyId: string, customKey?: string, name?: string): Promise<ApiKey> {
  const normalizedCustomKey = customKey === undefined ? undefined : validateGatewayApiKeyValue(customKey)
  const rotated = isMemoryBackend()
    ? memorySecurityMutation("gateway-key", "credential.update", () => memoryRotateApiKey(apiKeyId, normalizedCustomKey, name))
    : await sqliteRotateApiKey(apiKeyId, normalizedCustomKey, name)
  invalidateGatewayApiKeyCaches([rotated.previousHash, apiKeyValueHash(rotated.apiKey.key)])
  return rotated.apiKey
}

export async function updateApiKeyName(apiKeyId: string, name: string): Promise<ApiKey> {
  const normalizedName = name.trim()
  if (!normalizedName) throw new Error("API key name is required.")
  if (normalizedName.length > 80) throw new Error("API key name must be 80 characters or fewer.")
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    const existing = state.apiKeys.get(apiKeyId)
    if (!existing) throw new Error("API key not found.")
    const updated = { ...existing, name: normalizedName }
    state.apiKeys.set(apiKeyId, updated)
    appendMemoryAudit({ resource: "gateway-key", action: "credential.update", workspaceId: currentWorkspaceId(), result: "success" })
    invalidateGatewayApiKeyCaches([gatewayKeyHash(updated)])
    return updated
  }
  const sqlite = getLocalDatabase()
  const updated = await sqlite.runTransaction(async (transaction) => {
    const ref = apiKeyRef(apiKeyId)
    const snapshot = await transaction.get(ref)
    if (!snapshot.exists) throw new Error("API key not found.")
    const updated = { ...apiKeyFromSnapshot(snapshot), name: normalizedName }
    transaction.update(ref, { name: normalizedName })
    transaction.set(apiKeyIndexRef(gatewayKeyHash(updated)), apiKeyIndexDocument(updated), { merge: true })
    return updated
  })
  invalidateGatewayApiKeyCaches([gatewayKeyHash(updated)])
  return updated
}
export async function deleteApiKey(apiKeyId: string): Promise<void> {
  const hash = isMemoryBackend() ? memorySecurityMutation("gateway-key", "credential.revoke", () => memoryDeleteApiKey(apiKeyId)) : await sqliteDeleteApiKey(apiKeyId)
  invalidateGatewayApiKeyCaches(hash ? [hash] : [])
}

// -------------------------------------------------------------------------------------------------
// Routing revision cache
// -------------------------------------------------------------------------------------------------

async function readRoutingRevisionFresh() {
  if (isMemoryBackend()) return "0"
  const snapshot = await routingRevisionRef().get()
  const value = snapshot.exists ? snapshot.data()?.revision : 0
  return Number.isFinite(Number(value)) ? String(value) : "0"
}

async function readRoutingRevisionCached() {
  const state = workspaceCacheState()
  const now = Date.now()
  if (state.routingRevisionCache && state.routingRevisionCache.expiresAt > now) return state.routingRevisionCache.value
  if (state.routingRevisionReadPromise) return state.routingRevisionReadPromise
  const promise = readRoutingRevisionFresh().then((value) => {
    state.routingRevisionCache = { value, expiresAt: Date.now() + cacheTtlMs }
    return value
  }).finally(() => {
    if (state.routingRevisionReadPromise === promise) state.routingRevisionReadPromise = undefined
  })
  state.routingRevisionReadPromise = promise
  return promise
}

function clearConfigurationSourceCaches(state: WorkspaceCacheState) {
  clearReadCache(state.providersCache)
  clearReadCache(state.allProviderApiKeysCache)
  clearReadCache(state.modelsCache)
  clearReadCache(state.aliasesCache)
  clearReadCache(state.combosCache)
  clearReadCacheMap(state.providerApiKeysCache)
  clearReadCacheMap(state.providerModelsCache)
}

async function loadStableConfiguration<T>(loader: () => Promise<T>, initialRevision?: string) {
  const state = workspaceCacheState()
  let latestData: T | undefined
  let latestRevision = "0"
  let stable = false
  // A revision read on both sides prevents a mutation that lands during the
  // multi-query snapshot from being mistaken for a stable configuration.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = attempt === 0 && initialRevision !== undefined
      ? initialRevision
      : await readRoutingRevisionFresh()
    clearConfigurationSourceCaches(state)
    latestData = await loader()
    const after = await readRoutingRevisionFresh()
    latestRevision = after
    if (before === after) {
      stable = true
      break
    }
  }
  const cacheRevision = stable ? latestRevision : `unstable:${latestRevision}:${Date.now()}`
  state.routingRevisionCache = { value: latestRevision, expiresAt: Date.now() + cacheTtlMs }
  return { data: latestData!, revision: cacheRevision }
}

function reusableConfigurationCache<T>(cache: DataCache<T> | undefined, revision: string, now: number) {
  if (!cache || cache.revision !== revision || (cache.fullRefreshAt || 0) <= now) return undefined
  cache.expiresAt = now + cacheTtlMs
  return cache.data
}

async function loadCatalogSource(): Promise<CatalogData> {
  const [providers, models, aliases, combos] = await Promise.all([listProviders(), listModels(), listAliases(), listCombos()])
  return { providers, models, aliases, combos }
}

async function readSharedCatalogData(): Promise<CatalogData> {
  const state = workspaceCacheState()
  const now = Date.now()
  if (state.catalogDataCache && state.catalogDataCache.expiresAt > now) return state.catalogDataCache.data
  if (state.routingDataCache && state.routingDataCache.expiresAt > now) {
    const { providers, models, aliases, combos } = state.routingDataCache.data
    return { providers, models, aliases, combos }
  }
  if (!state.catalogDataReadPromise) {
    const generation = state.generation
    const promise = (async () => {
      const revision = await readRoutingRevisionCached()
      const reused = reusableConfigurationCache(state.catalogDataCache, revision, Date.now())
      if (reused) return reused
      const loaded = await loadStableConfiguration(loadCatalogSource, revision)
      const fullRefreshAt = Date.now() + routingFullRefreshIntervalMs
      if (generation === state.generation) {
        state.catalogDataCache = { data: loaded.data, revision: loaded.revision, expiresAt: Date.now() + cacheTtlMs, fullRefreshAt }
      }
      return loaded.data
    })().finally(() => {
      if (state.catalogDataReadPromise === promise) state.catalogDataReadPromise = undefined
    })
    state.catalogDataReadPromise = promise
  }
  return state.catalogDataReadPromise
}

async function readSharedRoutingData(): Promise<RoutingData> {
  const state = workspaceCacheState()
  const now = Date.now()
  if (state.routingDataCache && state.routingDataCache.expiresAt > now) return state.routingDataCache.data
  if (!state.routingDataReadPromise) {
    const generation = state.generation
    const promise = (async () => {
      const revision = await readRoutingRevisionCached()
      const reused = reusableConfigurationCache(state.routingDataCache, revision, Date.now())
      if (reused) return reused
      const loaded = await loadStableConfiguration(async () => {
        const [catalog, providerApiKeys] = await Promise.all([loadCatalogSource(), listAllProviderApiKeys()])
        return { ...catalog, providerApiKeys } satisfies RoutingData
      }, revision)
      const fullRefreshAt = Date.now() + routingFullRefreshIntervalMs
      if (generation === state.generation) {
        state.routingDataCache = { data: loaded.data, revision: loaded.revision, expiresAt: Date.now() + cacheTtlMs, fullRefreshAt }
        const { providers, models, aliases, combos } = loaded.data
        state.catalogDataCache = {
          data: { providers, models, aliases, combos },
          revision: loaded.revision,
          expiresAt: Date.now() + cacheTtlMs,
          fullRefreshAt,
        }
      }
      return loaded.data
    })().finally(() => {
      if (state.routingDataReadPromise === promise) state.routingDataReadPromise = undefined
    })
    state.routingDataReadPromise = promise
  }
  return state.routingDataReadPromise
}

/** Read-only catalog snapshot. Do not mutate it. */
export async function readCatalogData(): Promise<CatalogData> {
  return readSharedCatalogData()
}

/** Read-only routing snapshot for latency-sensitive server paths. Do not mutate it. */
export async function readRoutingData(): Promise<RoutingData> {
  return readSharedRoutingData()
}

// Legacy Open Mode rows contain only a hash. Recheck it before writing in case of rotation.
async function backfillKeyPreview(workspaceId: string, id: string, hash: string, key: string) {
  const ref = apiKeysRefForWorkspace(workspaceId).doc(id)
  const missing = (row?: Partial<StoredGatewayKey>) => row?.openSession && row.keyHash === hash && !row.keyPreview
  if (!missing((await ref.get()).data())) return
  await getLocalDatabase().runTransaction(async transaction => {
    if (missing((await transaction.get(ref)).data())) transaction.update(ref, { keyPreview: maskApiKey(key) })
  })
  const cache = workspaceCacheStates.get(workspaceId)
  if (cache) clearReadCache(cache.apiKeysCache)
}

export async function findIndexedApiKeyByValue(value: string): Promise<IndexedApiKey | undefined> {
  const normalized = normalizeApiKeyValue(value)
  if (!normalized) return undefined
  if (isMemoryBackend()) {
    const found = memoryFindApiKeyByHash(apiKeyValueHash(normalized))
    const row = found?.apiKey as StoredGatewayKey | undefined
    if (row?.openSession && !row.keyPreview) row.keyPreview = maskApiKey(normalized)
    return found
      ? { workspaceId: found.workspaceId, workspaceStorageMode: "scoped", apiKey: { ...found.apiKey, key: normalized } }
      : undefined
  }
  const hash = apiKeyValueHash(normalized)
  const cached = apiKeyLookupCache.get(hash)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value ? { ...cached.value, apiKey: { ...cached.value.apiKey, key: normalized } } : undefined
  }

  const existing = apiKeyLookupInflight.get(hash)
  if (existing) return existing
  const generation = apiKeyLookupGeneration
  const promise = (async () => {
    const cacheCached = await readApiKeyLookupFromCache(hash)
    if (cacheCached !== undefined) {
      const value = cacheCached
        ? { ...cacheCached, apiKey: { ...cacheCached.apiKey, key: normalized } }
        : undefined
      if (generation === apiKeyLookupGeneration) cacheApiKeyLookup(hash, value)
      return value
    }
    const index = await apiKeyIndexRef(hash).get()
    const indexData = index.exists ? index.data() as ApiKeyIndexData : undefined
    const apiKeyId = indexData?.apiKeyId
    if (!apiKeyId) {
      const value = undefined
      if (generation === apiKeyLookupGeneration) {
        cacheApiKeyLookup(hash, value)
        cacheApiKeyLookupInCache(hash, value)
      }
      return value
    }
    const workspaceId = indexData.workspaceId
    const workspaceStorageMode = "scoped" as const
    if (typeof workspaceId === "string" && typeof indexData.name === "string" && typeof indexData.createdAt === "string") {
      // A failed preview update must not block a valid request. Retry on the next cold lookup.
      await backfillKeyPreview(workspaceId, apiKeyId, hash, normalized).catch(() => {})
      const value = { workspaceId, workspaceStorageMode, apiKey: { id: apiKeyId, name: indexData.name, key: normalized, createdAt: indexData.createdAt } }
      if (generation === apiKeyLookupGeneration) {
        cacheApiKeyLookup(hash, value)
        cacheApiKeyLookupInCache(hash, value)
      }
      return value
    }

    if (generation === apiKeyLookupGeneration) {
      cacheApiKeyLookup(hash, undefined)
      cacheApiKeyLookupInCache(hash, undefined)
    }
    return undefined
  })().finally(() => {
    if (apiKeyLookupInflight.get(hash) === promise) apiKeyLookupInflight.delete(hash)
  })
  apiKeyLookupInflight.set(hash, promise)
  return promise
}

export async function findApiKeyByValue(value: string): Promise<ApiKey | undefined> {
  return (await findIndexedApiKeyByValue(value))?.apiKey
}


// -------------------------------------------------------------------------------------------------
// SQLite implementations
// -------------------------------------------------------------------------------------------------

export function initializeGatewayIdentity(transaction: Transaction) {
  const seedRef = apiKeysRefForWorkspace(DEFAULT_WORKSPACE_ID).doc()
  const seedKey = { ...initialGatewayApiKey(), id: seedRef.id }
  transaction.set(seedRef, storedApiKey({ ...seedKey, keyChangedAt: seedKey.createdAt }))
  transaction.set(apiKeyIndexRef(apiKeyValueHash(seedKey.key)), apiKeyIndexDocumentForWorkspace(DEFAULT_WORKSPACE_ID, "scoped", seedKey))
}

export function identitySigningChanged(transaction?: Transaction) {
  if (transaction) transaction.set(routingRevisionRef(DEFAULT_WORKSPACE_ID), { revision: FieldValue.increment(1), updatedAt: new Date().toISOString() }, { merge: true })
  else {
    workspaceCacheStates.clear()
    invalidateApiKeyLookupCache()
  }
}

async function sqliteListProviders(): Promise<Provider[]> {
  const snapshot = await providersRef().get()
  return snapshot.docs.map(providerFromSnapshot).sort((a, b) => a.name.localeCompare(b.name))
}

async function sqliteGetProvider(providerId: string): Promise<Provider | undefined> {
  const snapshot = await providerRef(providerId).get()
  return snapshot.exists ? providerFromSnapshot(snapshot) : undefined
}

function gatewayIdOwner(kind: "alias" | "combo" | "model", id: string) {
  return `${kind}:${id}`
}

function normalizedGatewayId(id: string) {
  return cleanAliasId(id)
}

async function assertSqliteGatewayIdAvailable(transaction: Transaction, id: string, owner: string) {
  const normalizedId = normalizedGatewayId(id)
  if (!normalizedId) throw new Error("Gateway model ID is required.")
  const [reservation, aliases, combos, providers] = await Promise.all([
    transaction.get(gatewayIdRef(normalizedId)),
    transaction.get(aliasesRef()),
    transaction.get(combosRef()),
    transaction.get(providersRef()),
  ])
  const modelSnapshots = await Promise.all(providers.docs.map(async (provider) => ({ providerId: provider.id, snapshot: await transaction.get(modelsRef(provider.id)) })))
  const claimedBy = reservation.exists ? reservation.data()?.owner : undefined
  if (typeof claimedBy === "string" && claimedBy !== owner) throw new Error("Gateway model ID is already in use.")
  for (const alias of aliases.docs) {
    if (normalizedGatewayId(aliasFromSnapshot(alias).alias) !== normalizedId) continue
    if (gatewayIdOwner("alias", alias.id) !== owner) throw new Error("Gateway model ID is already in use.")
  }
  for (const combo of combos.docs) {
    if (normalizedGatewayId(comboFromSnapshot(combo).combo) !== normalizedId) continue
    if (gatewayIdOwner("combo", combo.id) !== owner) throw new Error("Gateway model ID is already in use.")
  }
  for (const { providerId, snapshot } of modelSnapshots) {
    for (const model of snapshot.docs) {
      if (normalizedGatewayId(modelFromSnapshot(model, providerId).gatewayModelId) !== normalizedId) continue
      if (gatewayIdOwner("model", `${providerId}:${model.id}`) !== owner) throw new Error("Gateway model ID is already in use.")
    }
  }
  return normalizedId
}

async function sqliteGatewayIdReservation(transaction: Transaction, id: string, owner: string) {
  const normalizedId = normalizedGatewayId(id)
  if (!normalizedId) return undefined
  const snapshot = await transaction.get(gatewayIdRef(normalizedId))
  return snapshot.exists && snapshot.data()?.owner === owner ? normalizedId : undefined
}

function reserveSqliteGatewayId(transaction: Transaction, id: string, owner: string) {
  transaction.set(gatewayIdRef(id), { owner })
}

function releaseSqliteGatewayId(transaction: Transaction, id: string | undefined) {
  if (id) transaction.delete(gatewayIdRef(id))
}

function assertMemoryGatewayIdAvailable(state: MemoryState, id: string, owner: string) {
  const normalizedId = normalizedGatewayId(id)
  if (!normalizedId) throw new Error("Gateway model ID is required.")
  const claimedBy = state.gatewayIds.get(normalizedId)
  if (claimedBy && claimedBy !== owner) throw new Error("Gateway model ID is already in use.")
  for (const alias of state.aliases.values()) {
    if (normalizedGatewayId(alias.alias) === normalizedId && gatewayIdOwner("alias", alias.id) !== owner) throw new Error("Gateway model ID is already in use.")
  }
  for (const combo of state.combos.values()) {
    if (normalizedGatewayId(combo.combo) === normalizedId && gatewayIdOwner("combo", combo.id) !== owner) throw new Error("Gateway model ID is already in use.")
  }
  for (const [providerId, models] of state.models) {
    for (const model of models.values()) {
      if (normalizedGatewayId(model.gatewayModelId || model.id) === normalizedId && gatewayIdOwner("model", `${providerId}:${model.id}`) !== owner) throw new Error("Gateway model ID is already in use.")
    }
  }
  return normalizedId
}

function reserveMemoryGatewayId(state: MemoryState, id: string, owner: string) {
  state.gatewayIds.set(id, owner)
}

function releaseMemoryGatewayId(state: MemoryState, id: string, owner: string) {
  if (state.gatewayIds.get(id) === owner) state.gatewayIds.delete(id)
}

async function sqliteUpsertProvider(input: Partial<Provider> & { originalId?: string }, expected?: Provider): Promise<Provider> {
  const sqlite = getLocalDatabase()
  return sqlite.runTransaction(async (transaction) => {
    const originalId = input.originalId
    const existingSnapshot = originalId ? await transaction.get(providerRef(originalId)) : undefined
    const existing = existingSnapshot?.exists ? providerFromSnapshot(existingSnapshot) : undefined
    if (originalId && !existing) throw new Error("Provider not found.")

    const id = existing ? originalId! : providersRef().doc().id
    const desiredPrefix = input.prefix || existing?.prefix || expected?.prefix || id
    const prefixMatches = await transaction.get(providersRef().where("prefix", "==", desiredPrefix).limit(2))
    if (prefixMatches.docs.some((document) => document.id !== originalId)) throw new Error("Provider prefix is already in use.")

    const existingModels = existing && existing.prefix !== desiredPrefix
      ? new Map((await transaction.get(modelsRef(existing.id))).docs.map(snapshot => [snapshot.id, modelFromSnapshot(snapshot, id)]))
      : undefined
    const migratedModels = existingModels
      ? migrateProviderModels(existingModels.values(), desiredPrefix)
      : undefined
    const migratedReservations = migratedModels
      ? await Promise.all([...migratedModels.values()].map(async (model) => {
          const owner = gatewayIdOwner("model", `${id}:${model.id}`)
          const normalizedId = await assertSqliteGatewayIdAvailable(transaction, model.gatewayModelId, owner)
          const previousId = normalizedGatewayId(existingModels!.get(model.id)!.gatewayModelId)
          const previousReservation = previousId !== normalizedId ? await sqliteGatewayIdReservation(transaction, previousId, owner) : undefined
          return { model, owner, normalizedId, previousReservation }
        }))
      : undefined
    const changedIds = migratedModels && existingModels ? migratedModelIds(existingModels, migratedModels) : undefined
    const [aliases, combos] = changedIds ? await Promise.all([transaction.get(aliasesRef()), transaction.get(combosRef())]) : [undefined, undefined]
    const providerInput = stripUndefined({
      name: input.name,
      prefix: input.prefix,
      baseUrl: input.baseUrl,
      protocol: input.protocol,
      authType: input.authType,
      headers: input.headers,
      supportPromptCacheKey: input.supportPromptCacheKey,
      stripPromptCacheOptions: input.stripPromptCacheOptions,
      reasoningSummaries: input.reasoningSummaries,
      enabled: input.enabled,
    }) as Partial<Provider>
    const provider: Provider = {
      ...(existing || expected || {}),
      ...providerInput,
      id,
      name: input.name || (existing?.name ?? ""),
      prefix: desiredPrefix,
      baseUrl: input.baseUrl || (existing?.baseUrl ?? ""),
      protocol: input.protocol || existing?.protocol || "openai-chat",
      authType: input.authType || existing?.authType || "bearer",
      headers: input.headers || existing?.headers || {},
      supportPromptCacheKey: input.supportPromptCacheKey ?? existing?.supportPromptCacheKey ?? expected?.supportPromptCacheKey ?? (desiredPrefix === "codex"),
      stripPromptCacheOptions: input.stripPromptCacheOptions ?? existing?.stripPromptCacheOptions ?? expected?.stripPromptCacheOptions ?? false,
      reasoningSummaries: input.reasoningSummaries !== undefined ? input.reasoningSummaries : (existing?.reasoningSummaries ?? expected?.reasoningSummaries ?? false),
      enabled: input.enabled !== undefined ? input.enabled : existing?.enabled !== false,
      createdAt: existing?.createdAt || new Date().toISOString(),
      apiKeyCount: existing?.apiKeyCount ?? 0,
      enabledApiKeyCount: existing?.enabledApiKeyCount ?? 0,
      modelCount: existing?.modelCount ?? 0,
      enabledModelCount: existing?.enabledModelCount ?? 0,
    } as Provider
    transaction.set(providerRef(id), storedProvider(provider))
    if (changedIds && aliases && combos) {
      for (const doc of aliases.docs) {
        const alias = aliasFromSnapshot(doc)
        const target = !alias.sharedModelId && changedIds.get(alias.targetModelId)
        if (target && target !== alias.targetModelId) transaction.set(aliasRef(alias.id), storedAlias({ ...alias, targetModelId: target }))
      }
      for (const doc of combos.docs) {
        const combo = comboFromSnapshot(doc)
        const members = combo.members.map(member => {
          const target = !member.sharedModelId && changedIds.get(member.modelId)
          return target && target !== member.modelId ? { ...member, modelId: target } : member
        })
        if (members.some((member, index) => member !== combo.members[index])) transaction.set(comboRef(combo.id), storedCombo({ ...combo, members }))
      }
    }
    if (migratedReservations) {
      for (const { model, owner, normalizedId, previousReservation } of migratedReservations) {
        transaction.set(modelRef(id, model.id), storedModel(model))
        reserveSqliteGatewayId(transaction, normalizedId, owner)
        releaseSqliteGatewayId(transaction, previousReservation)
      }
    }
    bumpRoutingRevision(transaction)
    return provider
  })
}

async function sqliteDeleteProvider(providerId: string): Promise<void> {
  const sqlite = getLocalDatabase()
  await sqlite.runTransaction(async (transaction) => {
    const [apiKeys, models] = await Promise.all([
      transaction.get(providerApiKeysRef(providerId)),
      transaction.get(modelsRef(providerId)),
    ])
    const modelReservations = await Promise.all(models.docs.map(async (doc) => {
      const model = modelFromSnapshot(doc, providerId)
      return sqliteGatewayIdReservation(transaction, model.gatewayModelId, gatewayIdOwner("model", `${providerId}:${model.id}`))
    }))
    apiKeys.docs.forEach((doc) => {
      const stored = doc.data() as Partial<ProviderApiKey> | undefined
      // Codex sessions must not survive the provider's public accounts.
      if (stored?.credentialKind === "codex-oauth") stageCodexCredentialSecretsRemoval(transaction, doc.id)
      transaction.delete(doc.ref)
    })
    models.docs.forEach((doc) => transaction.delete(doc.ref))
    modelReservations.forEach((reservation) => releaseSqliteGatewayId(transaction, reservation))
    transaction.delete(providerRef(providerId))
    bumpRoutingRevision(transaction)
  })
}

async function sqliteListProviderApiKeys(providerId: string): Promise<ProviderApiKey[]> {
  const snapshot = await providerApiKeysRef(providerId).get()
  return snapshot.docs.map((doc) => providerApiKeyFromSnapshot(doc, providerId)).sort(compareProviderApiKeys)
}

async function sqliteReorderProviderApiKeys(providerId: string, orderedIds: string[]): Promise<void> {
  const sqlite = getLocalDatabase()
  await sqlite.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(providerApiKeysRef(providerId))
    const ids = snapshot.docs.map((doc) => doc.id)
    const orderedIdSet = new Set(orderedIds)
    if (ids.length !== orderedIdSet.size || ids.some((id) => !orderedIdSet.has(id))) throw new Error("API key order is out of date.")
    orderedIds.forEach((id, index) => transaction.update(providerApiKeyRef(providerId, id), { priority: orderedIds.length - index - 1 }))
    bumpRoutingRevision(transaction)
  })
}

async function sqliteListAllProviderApiKeys(): Promise<ProviderApiKey[]> {
  const providers = (await listProviders()).filter((provider) => provider.apiKeyCount !== 0)
  const snapshots = await parallelMap(providers, async (provider) => ({
    providerId: provider.id,
    snapshot: await providerApiKeysRef(provider.id).get(),
  }))
  return snapshots.flatMap(({ providerId, snapshot }) => snapshot.docs.map((document) => providerApiKeyFromSnapshot(document, providerId)))
}

async function sqliteUpsertProviderApiKey(providerId: string, input: ProviderApiKeyInput): Promise<ProviderApiKey> {
  const sqlite = getLocalDatabase()
  return sqlite.runTransaction(async (transaction) => {
    const providerDocSnapshot = await transaction.get(providerRef(providerId))
    if (!providerDocSnapshot.exists) throw new Error("Provider is missing.")
    const existingSnapshot = input.originalId ? await transaction.get(providerApiKeyRef(providerId, input.originalId)) : undefined
    const existing = existingSnapshot?.exists ? providerApiKeyFromSnapshot(existingSnapshot, providerId) : undefined
    if (input.originalId && !existing) throw new Error("Provider API key not found.")
    const apiKeyId = existing ? input.originalId! : providerApiKeysRef(providerId).doc().id
    const inputWithoutIds = stripUndefined({
      name: input.name,
      key: input.key,
      credentialKind: input.credentialKind,
      accountId: input.accountId,
      email: input.email,
      planType: input.planType,
      expiresAt: input.expiresAt,
      lastRefresh: input.lastRefresh,
      enabled: input.enabled,
      priority: input.priority,
    }) as Partial<ProviderApiKey>
    const apiKey = stripUndefined({
      ...(existing || {}),
      ...inputWithoutIds,
      id: apiKeyId,
      providerId,
      name: input.name || existing?.name || "",
      key: input.key !== undefined && input.key !== "__unchanged__" ? input.key : (existing?.key || ""),
      enabled: input.enabled !== undefined ? input.enabled : existing?.enabled !== false,
      rpmLimit: input.rpmLimit === null ? undefined : input.rpmLimit ?? existing?.rpmLimit,
      tokensPerMinute: input.tokensPerMinute === null ? undefined : input.tokensPerMinute ?? existing?.tokensPerMinute,
      maxConcurrency: input.maxConcurrency === null ? undefined : input.maxConcurrency ?? existing?.maxConcurrency,
      priority: input.priority ?? existing?.priority,
      createdAt: existing?.createdAt || new Date().toISOString(),
    }) as ProviderApiKey
    if (apiKey.credentialKind === "codex-oauth") normalizeCodexCredentialApiKey(apiKey)
    transaction.set(providerApiKeyRef(providerId, apiKeyId), storedProviderApiKey(apiKey))
    if (!existing) {
      transaction.update(providerRef(providerId), { apiKeyCount: FieldValue.increment(1), enabledApiKeyCount: FieldValue.increment(apiKey.enabled ? 1 : 0) })
    } else if (existing.enabled !== apiKey.enabled) {
      transaction.update(providerRef(providerId), { enabledApiKeyCount: FieldValue.increment(apiKey.enabled ? 1 : -1) })
    }
    bumpRoutingRevision(transaction)
    return apiKey
  })
}

async function sqliteDeleteProviderApiKey(providerId: string, apiKeyId: string): Promise<void> {
  const sqlite = getLocalDatabase()
  await sqlite.runTransaction(async (transaction) => {
    const ref = providerApiKeyRef(providerId, apiKeyId)
    const snapshot = await transaction.get(ref)
    if (!snapshot.exists) return
    const apiKey = snapshot.data() as ProviderApiKey
    if (apiKey.credentialKind === "codex-oauth") stageCodexCredentialSecretsRemoval(transaction, apiKeyId)
    transaction.delete(ref)
    transaction.update(providerRef(providerId), {
      apiKeyCount: FieldValue.increment(-1),
      enabledApiKeyCount: FieldValue.increment(apiKey.enabled ? -1 : 0),
    })
    bumpRoutingRevision(transaction)
  })
}

async function sqliteListModels(): Promise<Model[]> {
  const providers = (await listProviders()).filter((provider) => provider.modelCount !== 0)
  const snapshots = await parallelMap(providers, async (provider) => ({
    providerId: provider.id,
    snapshot: await modelsRef(provider.id).get(),
  }))
  return snapshots.flatMap(({ providerId, snapshot }) => snapshot.docs.map((document) => modelFromSnapshot(document, providerId)))
}

async function sqliteListProviderModels(providerId: string): Promise<Model[]> {
  const snapshot = await modelsRef(providerId).get()
  return snapshot.docs.map((doc) => modelFromSnapshot(doc, providerId))
}

async function sqliteUpsertModel(providerId: string, input: Partial<Model> & { originalId?: string }, discover = false): Promise<Model> {
  const sqlite = getLocalDatabase()
  return sqlite.runTransaction(transaction => sqliteUpsertModelInTransaction(transaction, providerId, input, discover))
}

export async function sqliteUpsertModelInTransaction(transaction: Transaction, providerId: string, input: Partial<Model> & { originalId?: string }, discover = false): Promise<Model> {
    const providerDocSnapshot = await transaction.get(providerRef(providerId))
    if (!providerDocSnapshot.exists) throw new Error("Provider is missing.")
    if (discover) {
      if (providerDocSnapshot.data()?.prefix !== "codex") throw new Error("Discovery requires a Codex provider.")
      if (providerDocSnapshot.data()?.catalogLink) throw new Error("Codex uses a linked catalog.")
      const matches = await transaction.get(modelsRef(providerId).where("gatewayModelId", "==", input.gatewayModelId).limit(1))
      input = { ...input, originalId: matches.docs[0]?.id }
    }
    const existingSnapshot = input.originalId ? await transaction.get(modelRef(providerId, input.originalId)) : undefined
    const existing = existingSnapshot?.exists ? modelFromSnapshot(existingSnapshot, providerId) : undefined
    if (input.originalId && !existing) throw new Error("Model not found.")

    checkRealtimeMutation(String(providerDocSnapshot.data()?.prefix || ""), existing, input, discover)

    input = { ...input, ...managedModelInput(existing, input, discover) }
    const rawGatewayModelId = input.gatewayModelId || (!input.originalId ? input.id : undefined) || existing?.gatewayModelId || existing?.id || ""
    const gatewayModelId = normalizedGatewayId(rawGatewayModelId)
    const name = input.name || existing?.name || ""
    const upstreamModel = input.upstreamModel || existing?.upstreamModel || ""
    if (!name || !upstreamModel || !gatewayModelId) throw new Error("Model fields are incomplete.")

    const gatewayMatches = await transaction.get(modelsRef(providerId).where("gatewayModelId", "==", gatewayModelId).limit(2))
    if (gatewayMatches.docs.some((document) => document.id !== input.originalId)) throw new Error("Gateway model ID is already in use.")

    const modelId = existing ? input.originalId! : modelsRef(providerId).doc().id
    const owner = gatewayIdOwner("model", `${providerId}:${modelId}`)
    const normalizedId = await assertSqliteGatewayIdAvailable(transaction, gatewayModelId, owner)
    const previousId = existing ? normalizedGatewayId(existing.gatewayModelId || existing.id) : undefined
    const previousReservation = previousId && previousId !== normalizedId
      ? await sqliteGatewayIdReservation(transaction, previousId, owner)
      : undefined
    const inputWithoutIds = stripUndefined({
      name: input.name,
      upstreamModel: input.upstreamModel,
      enabled: input.enabled,
      source: input.source,
      discovery: input.discovery,
      fixedCatalogLink: input.fixedCatalogLink,
    }) as Partial<Model>
    const model: Model = {
      ...(existing || {}),
      id: modelId,
      providerId,
      gatewayModelId,
      ...inputWithoutIds,
      name,
      upstreamModel,
      source: input.source || existing?.source || "custom",
      enabled: input.enabled !== undefined ? input.enabled : existing?.enabled !== false,
      createdAt: existing?.createdAt || new Date().toISOString(),
    }
    transaction.set(modelRef(providerId, modelId), storedModel(model))
    reserveSqliteGatewayId(transaction, normalizedId, owner)
    releaseSqliteGatewayId(transaction, previousReservation)
    if (!existing) {
      transaction.update(providerRef(providerId), { modelCount: FieldValue.increment(1), enabledModelCount: FieldValue.increment(model.enabled ? 1 : 0) })
    } else if (existing.enabled !== model.enabled) {
      transaction.update(providerRef(providerId), { enabledModelCount: FieldValue.increment(model.enabled ? 1 : -1) })
    }
    bumpRoutingRevision(transaction)
    return model
}

async function sqliteDeleteModel(providerId: string, modelId: string): Promise<void> {
  const sqlite = getLocalDatabase()
  await sqlite.runTransaction(async (transaction) => {
    const ref = modelRef(providerId, modelId)
    const snapshot = await transaction.get(ref)
    if (!snapshot.exists) return
    const model = modelFromSnapshot(snapshot, providerId)
    const provider = await transaction.get(providerRef(providerId))
    if (protectedRealtimeId(model.gatewayModelId || model.id) || isLiveTarget({ prefix: String(provider.data()?.prefix || "") }, model)) throw new Error("Built-in realtime models cannot be changed.")
    if ((model.source === "linked" || model.source === "discovered") && !canRemoveManagedModel(model)) throw new Error("This model is still listed; disable it instead.")
    const reservation = await sqliteGatewayIdReservation(transaction, model.gatewayModelId || model.id, gatewayIdOwner("model", `${providerId}:${model.id}`))
    transaction.delete(ref)
    releaseSqliteGatewayId(transaction, reservation)
    transaction.update(providerRef(providerId), {
      modelCount: FieldValue.increment(-1),
      enabledModelCount: FieldValue.increment(model.enabled ? -1 : 0),
    })
    bumpRoutingRevision(transaction)
  })
}

async function sqliteListAliases(): Promise<ModelAlias[]> {
  const snapshot = await aliasesRef().get()
  return snapshot.docs.map(aliasFromSnapshot).sort(compareAliases)
}

async function sqliteUpsertAlias(input: Partial<ModelAlias> & { originalId?: string }): Promise<ModelAlias> {
  const sqlite = getLocalDatabase()
  return sqlite.runTransaction(async (transaction) => {
    const existingSnapshot = input.originalId ? await transaction.get(aliasRef(input.originalId)) : undefined
    const existing = existingSnapshot?.exists ? aliasFromSnapshot(existingSnapshot) : undefined
    if (input.originalId && !existing) throw new Error("Alias not found.")
    const normalizedAlias = cleanAliasId(input.alias || existing?.alias || "")
    if (!normalizedAlias) throw new Error("Alias is required.")

    const aliasMatches = await transaction.get(aliasesRef().where("alias", "==", normalizedAlias).limit(2))
    if (aliasMatches.docs.some((document) => document.id !== input.originalId)) throw new Error("Alias is already in use.")

    const aliasId = existing ? input.originalId! : aliasesRef().doc().id
    const owner = gatewayIdOwner("alias", aliasId)
    const normalizedId = await assertSqliteGatewayIdAvailable(transaction, normalizedAlias, owner)
    const previousId = existing ? normalizedGatewayId(existing.alias) : undefined
    const previousReservation = previousId && previousId !== normalizedId
      ? await sqliteGatewayIdReservation(transaction, previousId, owner)
      : undefined
    const inputWithoutIds = { ...input }
    delete inputWithoutIds.id
    delete inputWithoutIds.originalId
    const alias: ModelAlias = {
      ...(existing || {}),
      ...inputWithoutIds,
      id: aliasId,
      alias: normalizedAlias,
      name: input.name?.trim() || existing?.name || "",
      targetModelId: input.targetModelId?.trim() || existing?.targetModelId || "",
      transforms: input.transforms ?? existing?.transforms,
      ...(input.sharedModelId !== undefined ? (input.sharedModelId.trim() ? { sharedModelId: input.sharedModelId.trim() } : {}) : existing?.sharedModelId ? { sharedModelId: existing.sharedModelId } : {}),
      createdAt: existing?.createdAt || new Date().toISOString(),
    }
    transaction.set(aliasRef(aliasId), storedAlias(alias))
    reserveSqliteGatewayId(transaction, normalizedId, owner)
    releaseSqliteGatewayId(transaction, previousReservation)
    bumpRoutingRevision(transaction)
    return alias
  })
}

async function sqliteDeleteAlias(aliasId: string): Promise<void> {
  const sqlite = getLocalDatabase()
  await sqlite.runTransaction(async (transaction) => {
    const ref = aliasRef(aliasId)
    const snapshot = await transaction.get(ref)
    if (!snapshot.exists) return
    const alias = aliasFromSnapshot(snapshot)
    const reservation = await sqliteGatewayIdReservation(transaction, alias.alias, gatewayIdOwner("alias", alias.id))
    transaction.delete(ref)
    releaseSqliteGatewayId(transaction, reservation)
    bumpRoutingRevision(transaction)
  })
}

async function sqliteListCombos(): Promise<ModelCombo[]> {
  const snapshot = await combosRef().get()
  return snapshot.docs.map(comboFromSnapshot).sort(compareCombos)
}

async function sqliteUpsertCombo(input: Partial<ModelCombo> & { originalId?: string }, expectedLocalModels?: ExpectedComboModel[]): Promise<ModelCombo> {
  const sqlite = getLocalDatabase()
  return sqlite.runTransaction(async (transaction) => {
    const models = await Promise.all((expectedLocalModels || []).map(expected => modelInTransaction(transaction, expected.providerId, expected.id)))
    if (models.some((model, index) => model?.gatewayModelId !== expectedLocalModels![index].gatewayModelId)) throw new Error("A combo model changed. Reload and try again.")
    const existingSnapshot = input.originalId ? await transaction.get(comboRef(input.originalId)) : undefined
    const existing = existingSnapshot?.exists ? comboFromSnapshot(existingSnapshot) : undefined
    if (input.originalId && !existing) throw new Error("Combo not found.")
    const normalizedCombo = cleanAliasId(input.combo || existing?.combo || "")
    if (!normalizedCombo) throw new Error("Combo gateway ID is required.")
    const matches = await transaction.get(combosRef().where("combo", "==", normalizedCombo).limit(2))
    if (matches.docs.some((document) => document.id !== input.originalId)) throw new Error("Combo gateway ID is already in use.")
    const comboId = existing ? input.originalId! : combosRef().doc().id
    const owner = gatewayIdOwner("combo", comboId)
    const normalizedId = await assertSqliteGatewayIdAvailable(transaction, normalizedCombo, owner)
    const previousId = existing ? normalizedGatewayId(existing.combo) : undefined
    const previousReservation = previousId && previousId !== normalizedId
      ? await sqliteGatewayIdReservation(transaction, previousId, owner)
      : undefined
    const members = input.members === undefined ? existing?.members || []
      : input.members.map((member) => ({ ...member, modelId: member.modelId.trim() }))
    const combo: ModelCombo = {
      id: comboId,
      combo: normalizedCombo,
      name: input.name?.trim() || existing?.name || "",
      members,
      createdAt: existing?.createdAt || new Date().toISOString(),
    }
    transaction.set(comboRef(comboId), storedCombo(combo))
    reserveSqliteGatewayId(transaction, normalizedId, owner)
    releaseSqliteGatewayId(transaction, previousReservation)
    bumpRoutingRevision(transaction)
    return combo
  })
}

async function sqliteDeleteCombo(comboId: string): Promise<void> {
  const sqlite = getLocalDatabase()
  await sqlite.runTransaction(async (transaction) => {
    const ref = comboRef(comboId)
    const snapshot = await transaction.get(ref)
    if (!snapshot.exists) return
    const combo = comboFromSnapshot(snapshot)
    const reservation = await sqliteGatewayIdReservation(transaction, combo.combo, gatewayIdOwner("combo", combo.id))
    transaction.delete(ref)
    releaseSqliteGatewayId(transaction, reservation)
    bumpRoutingRevision(transaction)
  })
}

async function sqliteListApiKeys(): Promise<ApiKey[]> {
  const snapshot = await apiKeysRef().get()
  return snapshot.docs.map(apiKeyFromSnapshot)
}

function isSqliteAlreadyExistsError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  return code === "DOCUMENT_EXISTS"
}

async function sqliteCreateApiKey(name: string, customKey?: string): Promise<ApiKey> {
  const normalizedCustomKey = customKey === undefined ? undefined : validateGatewayApiKeyValue(customKey)
  const sqlite = getLocalDatabase()
  const apiKey = {
    id: apiKeysRef().doc().id,
    name,
    key: normalizedCustomKey === undefined ? `sk-rr-${crypto.randomUUID().replaceAll("-", "")}` : normalizedCustomKey,
    createdAt: new Date().toISOString(),
  } satisfies ApiKey
  const requestedHash = apiKeyValueHash(apiKey.key)
  const batch = sqlite.batch()
  // Create preconditions enforce global uniqueness atomically without a
  // transaction retry loop, preflight lookup, or all-workspace scan.
  batch.create(apiKeyRef(apiKey.id), storedApiKey({ ...apiKey, keyChangedAt: apiKey.createdAt }))
  batch.create(apiKeyIndexRef(requestedHash), apiKeyIndexDocument(apiKey))
  try {
    await batch.commit()
    return apiKey
  } catch (error) {
    if (isSqliteAlreadyExistsError(error)) throw new ApiKeyConflictError()
    throw error
  }
}

async function sqliteRotateApiKey(apiKeyId: string, customKey?: string, name?: string): Promise<{ apiKey: ApiKey; previousHash: string }> {
  const sqlite = getLocalDatabase()
  try {
    return await sqlite.runTransaction(async (transaction) => {
      const ref = apiKeyRef(apiKeyId)
      const snapshot = await transaction.get(ref)
      if (!snapshot.exists) throw new Error("API key not found.")
      const storedExisting = { ...snapshot.data(), id: snapshot.id } as StoredGatewayKey
      const existing = apiKeyFromSnapshot(snapshot)
      const replacement = customKey === undefined ? `sk-rr-${crypto.randomUUID().replaceAll("-", "")}` : customKey
      const previousHash = gatewayKeyHash(storedExisting)
      const replacementHash = apiKeyValueHash(replacement)
      if (replacementHash === previousHash) throw new ApiKeyConflictError()

      const updated = { ...publicGatewayKey(existing), name: name ?? existing.name, key: replacement }
      const keyChangedAt = nextApiKeyChangeAt(storedExisting)
      transaction.create(apiKeyIndexRef(replacementHash), apiKeyIndexDocument(updated))
      transaction.set(ref, storedApiKey({ ...updated, keyChangedAt }))
      transaction.delete(apiKeyIndexRef(previousHash))
      return { apiKey: updated, previousHash }
    })
  } catch (error) {
    if (isSqliteAlreadyExistsError(error)) throw new ApiKeyConflictError()
    throw error
  }
}

async function sqliteDeleteApiKey(apiKeyId: string): Promise<string | undefined> {
  const sqlite = getLocalDatabase()
  return sqlite.runTransaction(async (transaction) => {
    const ref = apiKeyRef(apiKeyId)
    const target = await transaction.get(ref)
    if (!target.exists) return undefined
    const apiKey = apiKeyFromSnapshot(target)
    const hash = gatewayKeyHash(apiKey)
    if (apiKey.name.trim()) {
      transaction.set(deletedApiKeyNamesRef().doc(apiKeyId), { apiKeyId, name: apiKey.name.trim(), workspaceId: currentWorkspaceId(), deletedAt: new Date().toISOString() })
    }
    transaction.delete(ref)
    transaction.delete(apiKeyIndexRef(hash))
    return hash
  })
}

// -------------------------------------------------------------------------------------------------
// Memory implementations
// -------------------------------------------------------------------------------------------------

function memoryUpsertProvider(input: Partial<Provider> & { originalId?: string }, expected?: Provider): Provider {
  const state = ensureMemorySeeded()
  const originalId = input.originalId
  const existing = originalId ? state.providers.get(originalId) : undefined
  if (originalId && !existing) throw new Error("Provider not found.")
  const id = existing ? originalId! : crypto.randomUUID()
  const providerInput = stripUndefined({
    name: input.name,
    prefix: input.prefix,
    baseUrl: input.baseUrl,
    protocol: input.protocol,
    authType: input.authType,
    headers: input.headers,
    supportPromptCacheKey: input.supportPromptCacheKey,
    stripPromptCacheOptions: input.stripPromptCacheOptions,
    reasoningSummaries: input.reasoningSummaries,
    enabled: input.enabled,
  }) as Partial<Provider>
  for (const provider of state.providers.values()) {
    if (provider.prefix === input.prefix && provider.id !== id) throw new Error("Provider prefix is already in use.")
  }
  const counters = { apiKeyCount: 0, enabledApiKeyCount: 0, modelCount: 0, enabledModelCount: 0 }
  if (existing) {
    counters.apiKeyCount = existing.apiKeyCount
    counters.enabledApiKeyCount = existing.enabledApiKeyCount
    counters.modelCount = existing.modelCount
    counters.enabledModelCount = existing.enabledModelCount
  }
  const provider: Provider = {
    ...(existing || expected || {}),
    ...providerInput,
    id,
    name: input.name || (existing?.name ?? ""),
    prefix: input.prefix || (existing?.prefix ?? id),
    baseUrl: input.baseUrl || (existing?.baseUrl ?? ""),
    protocol: input.protocol || existing?.protocol || "openai-chat",
    authType: input.authType || existing?.authType || "bearer",
    headers: input.headers || existing?.headers || {},
    supportPromptCacheKey: input.supportPromptCacheKey ?? existing?.supportPromptCacheKey ?? expected?.supportPromptCacheKey ?? (input.prefix === "codex"),
    stripPromptCacheOptions: input.stripPromptCacheOptions ?? existing?.stripPromptCacheOptions ?? expected?.stripPromptCacheOptions ?? false,
    reasoningSummaries: input.reasoningSummaries !== undefined ? input.reasoningSummaries : (existing?.reasoningSummaries ?? expected?.reasoningSummaries ?? false),
    enabled: input.enabled !== undefined ? input.enabled : existing?.enabled !== false,
    createdAt: existing?.createdAt || new Date().toISOString(),
    ...counters,
  } as Provider
  const existingModels = existing && existing.prefix !== provider.prefix ? state.models.get(id) : undefined
  const migratedModels = existingModels ? migrateProviderModels(existingModels.values(), provider.prefix) : undefined
  const migratedReservations = migratedModels ? [...migratedModels.values()].map((model) => {
    const owner = gatewayIdOwner("model", `${id}:${model.id}`)
    const normalizedId = assertMemoryGatewayIdAvailable(state, model.gatewayModelId, owner)
    const previous = existingModels!.get(model.id)!
    const previousId = normalizedGatewayId(previous.gatewayModelId || previous.id)
    return { owner, normalizedId, previousId, model }
  }) : undefined
  state.providers.set(id, provider)
  if (migratedModels && existingModels) {
    const changedIds = migratedModelIds(existingModels, migratedModels)
    for (const [aliasId, alias] of state.aliases) {
      const target = !alias.sharedModelId && changedIds.get(alias.targetModelId)
      if (target && target !== alias.targetModelId) state.aliases.set(aliasId, { ...alias, targetModelId: target })
    }
    for (const [comboId, combo] of state.combos) {
      const members = combo.members.map(member => {
        const target = !member.sharedModelId && changedIds.get(member.modelId)
        return target && target !== member.modelId ? { ...member, modelId: target } : member
      })
      if (members.some((member, index) => member !== combo.members[index])) state.combos.set(comboId, { ...combo, members })
    }
  }
  if (migratedModels) state.models.set(id, migratedModels)
  if (migratedReservations) {
    for (const { owner, normalizedId, previousId } of migratedReservations) {
      reserveMemoryGatewayId(state, normalizedId, owner)
      if (previousId !== normalizedId) releaseMemoryGatewayId(state, previousId, owner)
    }
  }

  return provider
}

function memoryDeleteProvider(providerId: string): void {
  const state = ensureMemorySeeded()
  for (const model of state.models.get(providerId)?.values() || []) {
    releaseMemoryGatewayId(state, normalizedGatewayId(model.gatewayModelId || model.id), gatewayIdOwner("model", `${providerId}:${model.id}`))
  }
  for (const account of state.providerApiKeys.get(providerId)?.values() || []) {
    if (account.credentialKind === "codex-oauth") deleteMemoryCodexCredentialSecrets(account.id)
  }
  state.providers.delete(providerId)
  state.providerApiKeys.delete(providerId)
  state.models.delete(providerId)

}

function memoryUpsertProviderApiKey(providerId: string, input: ProviderApiKeyInput): ProviderApiKey {
  const state = ensureMemorySeeded()
  const provider = state.providers.get(providerId)
  if (!provider) throw new Error("Provider is missing.")
  const slot = state.providerApiKeys.get(providerId) || new Map<string, ProviderApiKey>()
  const existing = input.originalId ? slot.get(input.originalId) : undefined
  if (input.originalId && !existing) throw new Error("Provider API key not found.")
  const apiKeyId = existing ? input.originalId! : crypto.randomUUID()
  const inputWithoutIds = stripUndefined({
    name: input.name,
    key: input.key,
    credentialKind: input.credentialKind,
    accountId: input.accountId,
    email: input.email,
    planType: input.planType,
    expiresAt: input.expiresAt,
    lastRefresh: input.lastRefresh,
    enabled: input.enabled,
    priority: input.priority,
  }) as Partial<ProviderApiKey>
  const apiKey = stripUndefined({
    ...(existing || {}),
    ...inputWithoutIds,
    id: apiKeyId,
    providerId,
    name: input.name || existing?.name || "",
    key: input.key !== undefined && input.key !== "__unchanged__" ? input.key : (existing?.key || ""),
    enabled: input.enabled !== undefined ? input.enabled : existing?.enabled !== false,
    rpmLimit: input.rpmLimit === null ? undefined : input.rpmLimit ?? existing?.rpmLimit,
    tokensPerMinute: input.tokensPerMinute === null ? undefined : input.tokensPerMinute ?? existing?.tokensPerMinute,
    maxConcurrency: input.maxConcurrency === null ? undefined : input.maxConcurrency ?? existing?.maxConcurrency,
    priority: input.priority ?? existing?.priority,
    createdAt: existing?.createdAt || new Date().toISOString(),
  }) as ProviderApiKey
  if (apiKey.credentialKind === "codex-oauth") normalizeCodexCredentialApiKey(apiKey)
  slot.set(apiKeyId, apiKey)
  state.providerApiKeys.set(providerId, slot)
  if (!existing) {
    state.providers.set(providerId, {
      ...provider,
      apiKeyCount: provider.apiKeyCount + 1,
      enabledApiKeyCount: provider.enabledApiKeyCount + (apiKey.enabled ? 1 : 0),
    })
  } else if (existing.enabled !== apiKey.enabled) {
    state.providers.set(providerId, {
      ...provider,
      enabledApiKeyCount: provider.enabledApiKeyCount + (apiKey.enabled ? 1 : -1),
    })
  }

  return apiKey
}

function memoryDeleteProviderApiKey(providerId: string, apiKeyId: string): void {
  const state = ensureMemorySeeded()
  const provider = state.providers.get(providerId)
  if (!provider) return
  const slot = state.providerApiKeys.get(providerId)
  const apiKey = slot?.get(apiKeyId)
  if (!apiKey || !slot) return
  if (apiKey.credentialKind === "codex-oauth") deleteMemoryCodexCredentialSecrets(apiKeyId)
  slot.delete(apiKeyId)
  state.providers.set(providerId, {
    ...provider,
    apiKeyCount: Math.max(0, provider.apiKeyCount - 1),
    enabledApiKeyCount: Math.max(0, provider.enabledApiKeyCount - (apiKey.enabled ? 1 : 0)),
  })

}

function memoryUpsertModel(providerId: string, input: Partial<Model> & { originalId?: string }, discover = false, state = ensureMemorySeeded()): Model {
  const provider = state.providers.get(providerId)
  if (!provider) throw new Error("Provider is missing.")
  const slot = state.models.get(providerId) || new Map<string, Model>()
  if (discover) {
    if (provider.prefix !== "codex") throw new Error("Discovery requires a Codex provider.")
    if (provider.catalogLink) throw new Error("Codex uses a linked catalog.")
    input = { ...input, originalId: [...slot.values()].find((model) => model.gatewayModelId === input.gatewayModelId)?.id }
  }
  const existing = input.originalId ? slot.get(input.originalId) : undefined
  if (input.originalId && !existing) throw new Error("Model not found.")

  checkRealtimeMutation(provider.prefix, existing, input, discover)

  input = { ...input, ...managedModelInput(existing, input, discover) }
  const modelId = existing ? input.originalId! : crypto.randomUUID()
  const rawGatewayModelId = input.gatewayModelId || (!input.originalId ? input.id : undefined) || existing?.gatewayModelId || existing?.id || ""
  const gatewayModelId = normalizedGatewayId(rawGatewayModelId)
  const name = input.name || existing?.name || ""
  const upstreamModel = input.upstreamModel || existing?.upstreamModel || ""
  if (!name || !upstreamModel || !gatewayModelId) throw new Error("Model fields are incomplete.")
  for (const model of slot.values()) {
    if (model.id !== input.originalId && (model.gatewayModelId || model.id) === gatewayModelId) throw new Error("Gateway model ID is already in use.")
  }
  const owner = gatewayIdOwner("model", `${providerId}:${modelId}`)
  const normalizedId = assertMemoryGatewayIdAvailable(state, gatewayModelId, owner)
  const previousId = existing ? normalizedGatewayId(existing.gatewayModelId || existing.id) : undefined
  const inputWithoutIds = stripUndefined({
    name: input.name,
    upstreamModel: input.upstreamModel,
    enabled: input.enabled,
    source: input.source,
    discovery: input.discovery,
    fixedCatalogLink: input.fixedCatalogLink,
  }) as Partial<Model>
  const model: Model = {
    ...(existing || {}),
    ...inputWithoutIds,
    id: modelId,
    providerId,
    gatewayModelId,
    name,
    upstreamModel,
    source: input.source || existing?.source || "custom",
    enabled: input.enabled !== undefined ? input.enabled : existing?.enabled !== false,
    createdAt: existing?.createdAt || new Date().toISOString(),
  }
  slot.set(modelId, model)
  state.models.set(providerId, slot)
  reserveMemoryGatewayId(state, normalizedId, owner)
  if (previousId && previousId !== normalizedId) releaseMemoryGatewayId(state, previousId, owner)
  if (!existing) {
    state.providers.set(providerId, {
      ...provider,
      modelCount: provider.modelCount + 1,
      enabledModelCount: provider.enabledModelCount + (model.enabled ? 1 : 0),
    })
  } else if (existing.enabled !== model.enabled) {
    state.providers.set(providerId, {
      ...provider,
      enabledModelCount: provider.enabledModelCount + (model.enabled ? 1 : -1),
    })
  }

  return model
}

function memoryDeleteModel(providerId: string, modelId: string): void {
  const state = ensureMemorySeeded()
  const provider = state.providers.get(providerId)
  if (!provider) return
  const slot = state.models.get(providerId)
  const model = slot?.get(modelId)
  if (!model || !slot) return
  if (protectedRealtimeId(model.gatewayModelId || model.id) || isLiveTarget(provider, model)) throw new Error("Built-in realtime models cannot be changed.")
  if ((model.source === "linked" || model.source === "discovered") && !canRemoveManagedModel(model)) throw new Error("This model is still listed; disable it instead.")
  slot.delete(modelId)
  releaseMemoryGatewayId(state, normalizedGatewayId(model.gatewayModelId || model.id), gatewayIdOwner("model", `${providerId}:${model.id}`))
  state.providers.set(providerId, {
    ...provider,
    modelCount: Math.max(0, provider.modelCount - 1),
    enabledModelCount: Math.max(0, provider.enabledModelCount - (model.enabled ? 1 : 0)),
  })

}

function memoryUpsertAlias(input: Partial<ModelAlias> & { originalId?: string }): ModelAlias {
  const state = ensureMemorySeeded()
  const existing = input.originalId ? state.aliases.get(input.originalId) : undefined
  if (input.originalId && !existing) throw new Error("Alias not found.")
  const normalizedAlias = cleanAliasId(input.alias || existing?.alias || "")
  if (!normalizedAlias) throw new Error("Alias is required.")
  for (const alias of state.aliases.values()) {
    if (alias.id !== input.originalId && (alias.alias || alias.id) === normalizedAlias) throw new Error("Alias is already in use.")
  }
  const aliasId = existing ? input.originalId! : crypto.randomUUID()
  const owner = gatewayIdOwner("alias", aliasId)
  const normalizedId = assertMemoryGatewayIdAvailable(state, normalizedAlias, owner)
  const previousId = existing ? normalizedGatewayId(existing.alias) : undefined
  const inputWithoutIds = { ...input }
  delete inputWithoutIds.id
  delete inputWithoutIds.originalId
  const alias: ModelAlias = {
    ...(existing || {}),
    ...inputWithoutIds,
    id: aliasId,
    alias: normalizedAlias,
    name: input.name?.trim() || existing?.name || "",
    targetModelId: input.targetModelId?.trim() || existing?.targetModelId || "",
    transforms: input.transforms ?? existing?.transforms,
    ...(input.sharedModelId !== undefined ? (input.sharedModelId.trim() ? { sharedModelId: input.sharedModelId.trim() } : {}) : existing?.sharedModelId ? { sharedModelId: existing.sharedModelId } : {}),
    createdAt: existing?.createdAt || new Date().toISOString(),
  }
  state.aliases.set(aliasId, alias)
  reserveMemoryGatewayId(state, normalizedId, owner)
  if (previousId && previousId !== normalizedId) releaseMemoryGatewayId(state, previousId, owner)

  return alias
}

function memoryDeleteAlias(aliasId: string): void {
  const state = ensureMemorySeeded()
  const alias = state.aliases.get(aliasId)
  if (alias) releaseMemoryGatewayId(state, normalizedGatewayId(alias.alias), gatewayIdOwner("alias", alias.id))
  state.aliases.delete(aliasId)

}

function memoryUpsertCombo(input: Partial<ModelCombo> & { originalId?: string }): ModelCombo {
  const state = ensureMemorySeeded()
  const existing = input.originalId ? state.combos.get(input.originalId) : undefined
  if (input.originalId && !existing) throw new Error("Combo not found.")
  const normalizedCombo = cleanAliasId(input.combo || existing?.combo || "")
  if (!normalizedCombo) throw new Error("Combo gateway ID is required.")
  for (const combo of state.combos.values()) {
    if (combo.id !== input.originalId && combo.combo === normalizedCombo) throw new Error("Combo gateway ID is already in use.")
  }
  const comboId = existing ? input.originalId! : crypto.randomUUID()
  const owner = gatewayIdOwner("combo", comboId)
  const normalizedId = assertMemoryGatewayIdAvailable(state, normalizedCombo, owner)
  const previousId = existing ? normalizedGatewayId(existing.combo) : undefined
  const combo: ModelCombo = {
    id: comboId,
    combo: normalizedCombo,
    name: input.name?.trim() || existing?.name || "",
    members: input.members === undefined ? existing?.members || []
      : input.members.map((member) => ({ ...member, modelId: member.modelId.trim() })),
    createdAt: existing?.createdAt || new Date().toISOString(),
  }
  state.combos.set(combo.id, combo)
  reserveMemoryGatewayId(state, normalizedId, owner)
  if (previousId && previousId !== normalizedId) releaseMemoryGatewayId(state, previousId, owner)
  return combo
}

function memoryDeleteCombo(comboId: string): void {
  const state = ensureMemorySeeded()
  const combo = state.combos.get(comboId)
  if (combo) releaseMemoryGatewayId(state, normalizedGatewayId(combo.combo), gatewayIdOwner("combo", combo.id))
  state.combos.delete(comboId)
}

function memoryCreateApiKey(name: string, customKey?: string): ApiKey {
  const state = ensureMemorySeeded()
  const apiKey: ApiKey = {
    id: crypto.randomUUID(),
    name,
    key: customKey === undefined ? `sk-rr-${crypto.randomUUID().replaceAll("-", "")}` : validateGatewayApiKeyValue(customKey),
    createdAt: new Date().toISOString(),
  }
  const hash = apiKeyValueHash(apiKey.key)
  if (memoryApiKeyValueExists(hash)) throw new ApiKeyConflictError()
  state.apiKeys.set(apiKey.id, apiKey)
  state.apiKeyIndexes.set(hash, apiKey.id)

  return apiKey
}

function memoryRotateApiKey(apiKeyId: string, customKey?: string, name?: string): { apiKey: ApiKey; previousHash: string } {
  const state = ensureMemorySeeded()
  const existing = state.apiKeys.get(apiKeyId)
  if (!existing) throw new Error("API key not found.")

  const replacement = customKey === undefined ? `sk-rr-${crypto.randomUUID().replaceAll("-", "")}` : customKey
  const previousHash = gatewayKeyHash(existing)
  const replacementHash = apiKeyValueHash(replacement)
  if (replacementHash === previousHash || memoryApiKeyValueExists(replacementHash)) throw new ApiKeyConflictError()

  const updated = { ...publicGatewayKey(existing), name: name ?? existing.name, key: replacement }
  state.apiKeys.set(apiKeyId, updated)
  state.apiKeyIndexes.delete(previousHash)
  state.apiKeyIndexes.set(replacementHash, apiKeyId)
  return { apiKey: updated, previousHash }
}

function memoryDeleteApiKey(apiKeyId: string): string | undefined {
  const state = ensureMemorySeeded()
  if (!state.apiKeys.has(apiKeyId)) return undefined
  const apiKey = state.apiKeys.get(apiKeyId)
  state.apiKeys.delete(apiKeyId)
  if (apiKey?.name.trim()) state.deletedApiKeyNames.set(apiKeyId, apiKey.name.trim())
  const hash = apiKey ? gatewayKeyHash(apiKey) : undefined
  if (hash) state.apiKeyIndexes.delete(hash)

  return hash
}

// Test-only accessor for memory backend snapshots.
export function _memorySnapshot() {
  return memorySnapshot(ensureMemorySeeded())
}

// Test-only accessor for simulating a missing global index row.
export function _deleteMemoryApiKeyIndex(value: string) {
  const hash = apiKeyValueHash(value)
  for (const state of memoryRoot().states.values()) state.apiKeyIndexes.delete(hash)
  invalidateApiKeyLookupCache([hash])
}

export function _resetMemoryBackend() {
  globalThis.__rawrouteMemoryStore = { states: new Map() }
  workspaceCacheStates.clear()
  invalidateApiKeyLookupCache()
  resetCodexCredentialMemory()
}

function deleteMemoryWorkspace(workspaceId: string) {
  if (workspaceId === DEFAULT_WORKSPACE_ID) throw new Error("Default workspace cannot be deleted.")
  const state = memoryRoot().states.get(workspaceId)
  const hashes = state ? [...state.apiKeys.values()].map(gatewayKeyHash) : []
  if (memoryRoot().openMode?.workspaceId === workspaceId) delete memoryRoot().openMode
  memoryRoot().states.delete(workspaceId)
  deleteWorkspaceMemoryCodexCredentials(workspaceId)
  workspaceCacheStates.delete(workspaceId)
  invalidateApiKeyLookupCache(hashes)
}

export async function cleanupAiWorkspace(workspaceId: string) {
  if (workspaceId === DEFAULT_WORKSPACE_ID) throw new Error("Default workspace cannot be deleted.")
  if (isMemoryBackend()) {
    deleteMemoryWorkspace(workspaceId)
    return () => {}
  }
  await getLocalDatabase().runTransaction(async transaction => {
    if ((await transaction.get(openModeRef())).data()?.workspaceId === workspaceId) transaction.delete(openModeRef())
  })
  const apiKeys = await workspaceRootRef(workspaceId).collection("apiKeys").get()
  const hashes: string[] = []
  for (let offset = 0; offset < apiKeys.docs.length; offset += 400) {
    const batch = getLocalDatabase().batch()
    let operations = 0
    for (const apiKey of apiKeys.docs.slice(offset, offset + 400)) {
      const value = apiKey.data()?.key
      if (typeof value !== "string") continue
      const hash = gatewayKeyHash(apiKeyFromSnapshot(apiKey))
      hashes.push(hash)
      batch.delete(apiKeyIndexesRef().doc(hash))
      operations += 1
    }
    if (operations > 0) await batch.commit()
  }
  await getLocalDatabase().recursiveDelete(workspaceRootRef(workspaceId), { preserveRoot: true })
  await routingRevisionRef(workspaceId).delete()
  workspaceCacheStates.delete(workspaceId)
  return () => invalidateApiKeyLookupCache(hashes)
}

// Fetch the external catalog before entering the serialized workspace transaction.
export async function applyCatalog(providerId: string, action: CatalogAction, entries: CanonicalModelSummary[]) {
  const [pricing, shares] = await Promise.all([import("./model-pricing"), import("./model-shares")])
  const prune = action.action === "prune" || (action.action === "sync" && action.autoDelete === true)
  const audit = { action: "config.update", resource: "model", result: "success", workspaceId: currentWorkspaceId() } as const
  function prepare(provider: Provider | undefined, models: Model[], reserved: Set<string>) {
    if (!provider) throw new Error("Provider not found.")
    if (action.action === "sync" && (provider.catalogLink?.providerId !== action.providerId || provider.catalogLink.autoEnable !== action.autoEnable || (provider.catalogLink.autoDelete ?? false) !== (action.autoDelete ?? false))) throw new Error("Catalog link changed. Refresh and retry.")
    const plan = planCatalog(provider, models, reserved, action, entries)
    if (action.action === "reset" && !plan.changes.length) throw new Error("Model is no longer listed in this catalog.")
    const now = new Date().toISOString()
    const next = { ...provider, catalogLink: plan.link }
    if (action.action === "link") {
      const enabled = new Set(models.filter(model => model.enabled).map(model => model.id))
      next.enabledModelCount -= plan.changes.filter(({ model }) => enabled.has(model.id) && !model.enabled).length
    }
    if (action.action === "toggle") {
      const ids = new Set(action.ids)
      const enabled = models.filter(model => ids.has(model.id) && model.enabled).length
      next.enabledModelCount += (action.enabled ? ids.size : 0) - enabled
    }
    if (plan.link && (action.action === "link" || action.action === "sync")) next.catalogLink = { ...plan.link, lastSyncedAt: now }
    for (const { model } of plan.changes) {
      if (model.id) continue
      model.id = crypto.randomUUID()
      model.createdAt = now
      next.modelCount++
      if (model.enabled) next.enabledModelCount++
    }
    return { ...plan, next }
  }
  function committed() {
    invalidateRoutingCaches()
    pricing.modelPricingCommitted()
  }
  if (isMemoryBackend()) {
    const state = ensureMemorySeeded()
    const slot = new Map(state.models.get(providerId))
    const plan = prepare(state.providers.get(providerId), [...slot.values()], new Set(state.gatewayIds.keys()))
    if (action.action === "preview") return { ...plan.counts, deleted: 0, review: plan.review }
    let deleted = 0
    if (prune) {
      for (const { model } of plan.changes) {
        if (model.source !== "linked" || model.linked?.listed !== false || model.enabled || memoryModelRoutingReferences(model) || shares.memoryModelHasActiveShare(model.id) || protectedRealtimeId(model.gatewayModelId || model.id) || isLiveTarget(plan.next, model)) continue
        slot.delete(model.id)
        releaseMemoryGatewayId(state, model.gatewayModelId, gatewayIdOwner("model", providerId + ":" + model.id))
        plan.next.modelCount--
        deleted++
      }
      plan.changes = plan.changes.filter(({ model }) => slot.has(model.id) || !model.id || model.linked?.listed !== false)
    }
    const versions = pricing.prepareMemoryModelPricing(plan.changes.flatMap(({ model, pricing }) => pricing ? [{ ...pricing, modelId: model.id }] : []))
    for (const { model } of plan.changes) {
      slot.set(model.id, model)
      reserveMemoryGatewayId(state, model.gatewayModelId, gatewayIdOwner("model", providerId + ":" + model.id))
    }
    state.models.set(providerId, slot)
    state.providers.set(providerId, plan.next)
    pricing.commitMemoryModelPricing(versions)
    appendMemoryAudit(audit)
    committed()
    return { ...plan.counts, deleted }
  }
  return getSqliteDatabase().runTransaction(async transaction => {
    const provider = await providerInTransaction(transaction, providerId)
    const reserved = new Set<string>()
    const models: Model[] = []
    for (const doc of (await transaction.get(workspaceRootRef().collection("gatewayIds"))).docs) reserved.add(Buffer.from(doc.id, "base64url").toString())
    for (const doc of (await transaction.get(aliasesRef())).docs) reserved.add(normalizedGatewayId(aliasFromSnapshot(doc).alias))
    for (const doc of (await transaction.get(combosRef())).docs) reserved.add(normalizedGatewayId(comboFromSnapshot(doc).combo))
    for (const owner of (await transaction.get(providersRef())).docs) {
      for (const doc of (await transaction.get(modelsRef(owner.id))).docs) {
        const model = modelFromSnapshot(doc, owner.id)
        reserved.add(normalizedGatewayId(model.gatewayModelId))
        if (owner.id === providerId) models.push(model)
      }
    }
    const plan = prepare(provider, models, reserved)
    if (action.action === "preview") return { ...plan.counts, deleted: 0, review: plan.review }
    const existing = new Map(models.map(model => [model.id, model]))
    let deleted = 0
    if (prune) {
      const deletedIds = new Set<string>()
      const candidates = plan.changes.map(({ model }) => model).filter(model => model.source === "linked" && model.linked?.listed === false && !model.enabled && !protectedRealtimeId(model.gatewayModelId || model.id) && !isLiveTarget(plan.next, model))
      const checks = await Promise.all(candidates.map(async model => {
        const [routed, shared, reservation] = await Promise.all([
          modelRoutingReferencesInTransaction(transaction, model),
          shares.modelHasActiveShareInTransaction(transaction, model.id),
          sqliteGatewayIdReservation(transaction, model.gatewayModelId, gatewayIdOwner("model", providerId + ":" + model.id)),
        ])
        return { model, referenced: routed || shared, reservation }
      }))
      for (const { model, referenced, reservation } of checks) {
        if (referenced) continue
        transaction.delete(modelRef(providerId, model.id))
        releaseSqliteGatewayId(transaction, reservation)
        plan.next.modelCount--
        deletedIds.add(model.id)
        deleted++
      }
      plan.changes = plan.changes.filter(({ model }) => !deletedIds.has(model.id))
    }
    for (const { model } of plan.changes) {
      const previous = existing.get(model.id)
      if (previous && isDeepStrictEqual(storedModel(previous), storedModel(model))) continue
      stageModelConfiguration(transaction, model)
      if (!previous || previous.gatewayModelId !== model.gatewayModelId) {
        reserveSqliteGatewayId(transaction, model.gatewayModelId, gatewayIdOwner("model", providerId + ":" + model.id))
      }
    }
    await pricing.stageCatalogPricing(transaction, plan.changes.flatMap(({ model, pricing }) => pricing ? [{ ...pricing, modelId: model.id }] : []))
    transaction.set(providerRef(providerId), storedProvider(plan.next))
    bumpRoutingRevision(transaction)
    stageAudit(transaction, audit)
    return { ...plan.counts, deleted }
  }, () => { if (action.action !== "preview") committed() })
}
