import { getSqliteDatabase, type SqliteDatabase, type Transaction } from "@rawroute/platform/server/database"

import { listModels, listProviderModels, memoryModelConfiguration, memoryModelExists, modelExistsInTransaction, modelInTransaction } from "./store"
import type { Model, ModelOwnedPricingVersion, PricingJob, PricingRates, PricingContextTier, PricingServiceTier } from "../contracts/domain"
import { normalizeServiceTier } from "../contracts/service-tier"
import type { ModelPriceSummary } from "../contracts/model-editor"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { appendMemoryAudit } from "@rawroute/platform/server/audit"
import { collectionPrefix, isMemoryBackend } from "@rawroute/platform/server/storage-config"
import { scheduleWorkspaceTask } from "@rawroute/platform/server/background-tasks"

let localDatabase: SqliteDatabase | undefined
type RepricingTarget = { eventId: string; modelId: string }
type RepricingManifest = { kind: "model"; frozenCutoff: string; frozenTargets: RepricingTarget[]; frozenVersions: Array<{ modelId: string; versionId: string }> }
type StoredPricingJob = PricingJob & { repricingCheckpoint?: number }
export type RepricingFence = { jobId: string; index: number }

// A worker may only write an event and its job checkpoint while that job is
// still the workspace's active request. A newer committed request supersedes
// it atomically; this error then aborts the stale worker without touching the
// event, the job status or its progress.
export class RepricingJobFenceError extends Error {
  constructor() { super("Repricing job is no longer active.") }
}

interface ModelSchedule {
  latest: ModelOwnedPricingVersion
  latestMs: number
  summary: ModelOwnedPricingVersion
  versions?: ModelOwnedPricingVersion[]
}

interface PricingWorkspaceState {
  modelVersions: Map<string, ModelOwnedPricingVersion>
  jobs: Map<string, StoredPricingJob>
  manifests: Map<string, RepricingManifest>
  runningJobs: Set<string>
  workerGeneration: number
  // Events processed since the last pacing pause; carries across jobs so a
  // sequence of small jobs is paced as well as one large job. Process-local:
  // after a restart the budget simply restarts, at the cost of one extra batch.
  repricingPaceBudget: number
  indexedSchedules?: Map<string, ModelSchedule>
  indexedSchedulesPromise?: Promise<Map<string, ModelSchedule>>
  pricingJobsCache?: { value: PricingJob[]; expiresAt: number }
  pricingJobsPromise?: Promise<PricingJob[]>
  pricingCacheGeneration: number
  pricingJobsGeneration: number
}
declare global { var __rawroutePricingMemory: Map<string, PricingWorkspaceState> | undefined }
const maximumPricingWorkspaceEntries = 256
function workspaceStates() { return globalThis.__rawroutePricingMemory ||= new Map<string, PricingWorkspaceState>() }
function workspaceState() {
  const workspaceId = currentWorkspaceId()
  const states = workspaceStates()
  let state = states.get(workspaceId)
  if (state && !isMemory()) {
    states.delete(workspaceId)
    states.set(workspaceId, state)
  }
  // Hot reload can leave a workspace state created before a field existed.
  // Mutate in place (never replace): replacing would split the budget across
  // two state objects whenever a `workspaceState()` call raced the loop.
  if (state && state.repricingPaceBudget === undefined) state.repricingPaceBudget = 0
  if (!state) {
    if (!isMemory()) {
      while (states.size >= maximumPricingWorkspaceEntries) {
        const evictable = [...states].find(([, candidate]) => candidate.runningJobs.size === 0
          && !candidate.indexedSchedulesPromise
          && !candidate.pricingJobsPromise
          )
        if (!evictable) break
        states.delete(evictable[0])
      }
    }
    state = { modelVersions: new Map(), jobs: new Map(), manifests: new Map(), runningJobs: new Set(), workerGeneration: 0, repricingPaceBudget: 0, pricingCacheGeneration: 0, pricingJobsGeneration: 0 }
    states.set(workspaceId, state)
  }
  return state
}

const pricingJobsTtlMs = 2_000

// Conservative pacing for a single workspace's repricing loop: before the
// next target, when the budget of committed checkpoints is exhausted, yield
// to the event loop with a real timer so sustained work does not starve
// other work. Best effort only — other workspaces pace independently, so this
// is not a hard global bound. The budget carries across job boundaries (see
// `repricingPaceBudget` above) so a run of small jobs is paced too; it never
// skips a checkpoint, target or job.
export const repricingPaceBatchSize = 10
export const repricingPaceDelayMs = 100

// Test hook: hold the pacing pause open so a test can prove foreground work
// completes while the loop is paused, then release it, and configure the
// rate for deterministic runs. Production never sets this (pauses use plain
// timers with the defaults above). Timeout-safe at the call site: every
// `setRepricingPaceGateForTests(...)` must be paired with a `finally` that
// releases via `releaseRepricingPaceForTests()` and awaits its runner.
// The gate's `idle` fires on entry; `release` is invoked by
// `releaseRepricingPaceForTests()` — never by calling a stale stored
// `release` from the test setup object.
type RepricingPaceConfig = { batchSize?: number; delayMs?: number }
type RepricingPaceGate = { idle: () => void }
let repricingPaceGateIdle: (() => void) | undefined
let repricingPaceRelease: (() => void) | undefined
let repricingPaceConfig: RepricingPaceConfig | undefined
export function setRepricingPaceGateForTests(gate?: RepricingPaceGate) {
  repricingPaceGateIdle = gate?.idle
  if (!gate) repricingPaceRelease = undefined
}
export function releaseRepricingPaceForTests() {
  repricingPaceGateIdle = undefined
  const release = repricingPaceRelease
  repricingPaceRelease = undefined
  release?.()
}
export function configureRepricingPaceForTests(config?: RepricingPaceConfig) {
  repricingPaceConfig = config
}

// Test-only: how many pacing pauses have actually happened (timer or gate).
let repricingPacePauseCount = 0
export function repricingPacePauseCountForTests() { return repricingPacePauseCount }
export function resetRepricingPacePauseCountForTests() { repricingPacePauseCount = 0 }

function paceRepricingBatch() {
  repricingPacePauseCount += 1
  const delayMs = repricingPaceConfig?.delayMs ?? repricingPaceDelayMs
  if (!repricingPaceGateIdle) return new Promise<void>(resolve => setTimeout(resolve, delayMs))
  const idle = repricingPaceGateIdle
  return new Promise<void>(resolve => {
    // Assign before firing so a synchronous release inside `idle` can't
    // orphan the held promise.
    repricingPaceRelease = () => resolve()
    idle()
  })
}

// Test-only introspection: has the pacing pause been entered?
export function isRepricingPaceHeldForTests() { return repricingPaceRelease !== undefined }

// Test-only barrier between reading a selected job and its claim transaction.
// It fires once so the test can publish a handoff generation before the stale
// claim runs; later jobs continue without the barrier.
type RepricingClaimGate = { idle: () => void }
let repricingClaimGateIdle: (() => void) | undefined
let repricingClaimGateRelease: (() => void) | undefined
export function setRepricingClaimGateForTests(gate?: RepricingClaimGate) {
  repricingClaimGateIdle = gate?.idle
  if (!gate) repricingClaimGateRelease = undefined
}
export function releaseRepricingClaimForTests() {
  repricingClaimGateIdle = undefined
  const release = repricingClaimGateRelease
  repricingClaimGateRelease = undefined
  release?.()
}
async function waitAtRepricingClaimGate() {
  const idle = repricingClaimGateIdle
  if (!idle) return
  repricingClaimGateIdle = undefined
  await new Promise<void>(resolve => { repricingClaimGateRelease = resolve; idle() })
}

export function getModelPricingGeneration() { return workspaceState().pricingCacheGeneration }
export function cleanupWorkspacePricing(workspaceId: string) { workspaceStates().delete(workspaceId) }

function isMemory() { return isMemoryBackend() }
function prefix() { return collectionPrefix() }
function db() {
  return localDatabase ||= getSqliteDatabase()
}
function workspaceRef() { return db().collection(`${prefix()}_workspaces`).doc(currentWorkspaceId()) }
function modelVersionsRef() { return workspaceRef().collection("modelOwnedPricingVersions") }
function jobsRef() { return workspaceRef().collection("modelPricingJobs") }
function manifestsRef() { return workspaceRef().collection("modelPricingJobManifests") }

function invalidatePricingJobs() {
  const state = workspaceState()
  state.pricingJobsGeneration += 1
  state.pricingJobsCache = undefined
  state.pricingJobsPromise = undefined
}
function invalidatePricingCatalog() {
  const state = workspaceState()
  state.pricingCacheGeneration += 1
  state.indexedSchedules = undefined
  state.indexedSchedulesPromise = undefined
}

function validateRates(rates: PricingRates) {
  for (const value of [rates.inputMicrosPerMillion, rates.outputMicrosPerMillion, rates.cacheReadMicrosPerMillion, rates.cacheCreationMicrosPerMillion]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Pricing rates must be non-negative integers in micros per million tokens.")
  }
}

function validateTiers(tiers: PricingContextTier[]) {
  const seen = new Set<number>()
  for (const tier of tiers) {
    if (!tier || typeof tier.id !== "string" || !tier.id.trim() || !Number.isSafeInteger(tier.thresholdTokens) || tier.thresholdTokens <= 0 || seen.has(tier.thresholdTokens)) throw new Error("Context thresholds must be unique positive integers.")
    validateRates({ inputMicrosPerMillion: tier.inputMicrosPerMillion, outputMicrosPerMillion: tier.outputMicrosPerMillion, cacheReadMicrosPerMillion: tier.cacheReadMicrosPerMillion, cacheCreationMicrosPerMillion: tier.cacheCreationMicrosPerMillion })
    seen.add(tier.thresholdTokens)
  }
  return [...tiers].sort((a, b) => a.thresholdTokens - b.thresholdTokens)
}

// SQLite reuses the list only for the lifetime of its routing-cache snapshot.
// Key by that snapshot so a rename, deletion, refresh or workspace switch can
// never reuse an index from another list. Memory returns a fresh list per read.
const pricingModelIndexes = new WeakMap<Model[], { ids: Set<string>; gatewayIds: Map<string, string> }>()

async function pricingModelId(gatewayModelId: string, providerModelId?: string) {
  const memory = isMemory()
  if (memory && providerModelId) return memoryModelExists(providerModelId) ? providerModelId : undefined
  const models = await listModels()
  if (memory) {
    const exact = models.find(model => model.gatewayModelId === gatewayModelId)
    if (exact) return exact.id
  } else {
    let index = pricingModelIndexes.get(models)
    if (!index) {
      index = { ids: new Set(), gatewayIds: new Map() }
      for (const model of models) {
        index.ids.add(model.id)
        if (!index.gatewayIds.has(model.gatewayModelId)) index.gatewayIds.set(model.gatewayModelId, model.id)
      }
      pricingModelIndexes.set(models, index)
    }
    if (providerModelId) return index.ids.has(providerModelId) ? providerModelId : undefined
    const exact = index.gatewayIds.get(gatewayModelId)
    if (exact !== undefined) return exact
  }

  // An unqualified name is safe only when exactly one model matches.
  const suffix = `/${gatewayModelId}`
  let match: Model | undefined
  for (const model of models) {
    if (model.upstreamModel !== gatewayModelId && !model.gatewayModelId.endsWith(suffix)) continue
    if (match) return undefined
    match = model
  }
  return match?.id
}

export async function listModelPricingVersions(modelId: string) {
  const versions = isMemory() ? [...workspaceState().modelVersions.values()] : (await modelVersionsRef().where("modelId", "==", modelId).get()).docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion))
  return versions.filter(version => version.modelId === modelId).sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt))
}

// Index the last scheduled version, not the one active at load time. Earlier
// reads (including future-dated schedules) still select from the full history.
function indexVersion(schedules: Map<string, ModelSchedule>, version: ModelOwnedPricingVersion) {
  const ms = Date.parse(version.effectiveAt)
  if (Number.isNaN(ms)) return
  const schedule = schedules.get(version.modelId)
  if (!schedule) {
    schedules.set(version.modelId, { latest: version, latestMs: ms, summary: version })
    return
  }
  const versions = schedule.versions ??= [schedule.latest]
  versions.push(version)
  if (ms > schedule.latestMs || (ms === schedule.latestMs && version.version > schedule.latest.version)) {
    schedule.latest = version
    schedule.latestMs = ms
  }
  // Summaries historically compare timestamp strings, even for offset dates.
  if (isLaterSchedule(version, schedule.summary)) schedule.summary = version
}

async function loadModelSchedules(state = workspaceState()): Promise<Map<string, ModelSchedule>> {
  if (state.indexedSchedules) return state.indexedSchedules
  if (state.indexedSchedulesPromise) return state.indexedSchedulesPromise
  const generation = state.pricingCacheGeneration
  const promise = (async () => {
    const schedules = new Map<string, ModelSchedule>()
    if (isMemory()) {
      for (const version of state.modelVersions.values()) indexVersion(schedules, version)
    } else {
      for (const doc of (await modelVersionsRef().get()).docs) indexVersion(schedules, { ...doc.data(), id: doc.id } as ModelOwnedPricingVersion)
    }
    if (state.pricingCacheGeneration !== generation) return loadModelSchedules()
    state.indexedSchedules = schedules
    return schedules
  })().finally(() => {
    if (state.indexedSchedulesPromise === promise) state.indexedSchedulesPromise = undefined
  })
  state.indexedSchedulesPromise = promise
  return promise
}

export async function listActiveModelPriceSummaries(modelIds: string[]) {
  const schedules = await loadModelSchedules()
  const summaries: Record<string, ModelPriceSummary> = {}
  const now = Date.now()
  for (const id of modelIds) {
    const schedule = schedules.get(id)
    if (!schedule) continue
    const current = schedule.latestMs <= now ? schedule.summary : latestModelSchedule(schedule.versions ?? [], now)
    if (!current) continue
    // Keep Object.fromEntries semantics for arbitrary model IDs.
    if (id === "__proto__") Object.defineProperty(summaries, id, { writable: true, configurable: true, enumerable: true, value: undefined })
    const promotion = current.promotion
    if (promotion && Date.parse(promotion.endsAt) > now) {
      summaries[id] = {
        inputMicrosPerMillion: current.inputMicrosPerMillion,
        outputMicrosPerMillion: current.outputMicrosPerMillion,
        listInputMicrosPerMillion: promotion.list.inputMicrosPerMillion,
        listOutputMicrosPerMillion: promotion.list.outputMicrosPerMillion,
        promotionEndsAt: promotion.endsAt,
      }
    } else {
      const rates = promotion?.list ?? current
      summaries[id] = { inputMicrosPerMillion: rates.inputMicrosPerMillion, outputMicrosPerMillion: rates.outputMicrosPerMillion }
    }
  }
  return summaries
}

export type ModelPricingInput = { promotion?: ModelOwnedPricingVersion["promotion"]; modelId: string; rates: PricingRates; contextTiers: PricingContextTier[]; serviceTiers: PricingServiceTier[] }

function createModelPricingVersion(input: ModelPricingInput, versions: ModelOwnedPricingVersion[]) {
  if (!input.rates || !Array.isArray(input.contextTiers) || !Array.isArray(input.serviceTiers)) throw new Error("Pricing schedule is incomplete.")
  const rateKeys = ["inputMicrosPerMillion", "outputMicrosPerMillion", "cacheReadMicrosPerMillion", "cacheCreationMicrosPerMillion"] as const
  if (Object.keys(input.rates).some(key => !(rateKeys as readonly string[]).includes(key))) throw new Error("Pricing schedule is invalid.")
  for (const key of rateKeys) {
    if (!Object.hasOwn(input.rates, key)) throw new Error("Pricing schedule is incomplete.")
  }
  const contextKeys = new Set<string>([...rateKeys, "id", "thresholdTokens"])
  const serviceKeys = new Set<string>([...rateKeys, "serviceTier", "contextTiers", "source", "multiplier"])
  const checkContexts = (tiers: PricingContextTier[]) => {
    for (const tier of tiers) if (!tier || typeof tier !== "object" || Object.keys(tier).some(key => !contextKeys.has(key))) throw new Error("Context pricing is invalid.")
  }
  checkContexts(input.contextTiers)
  for (const tier of input.serviceTiers) {
    if (!tier || typeof tier !== "object" || Object.keys(tier).some(key => !serviceKeys.has(key)) || !Array.isArray(tier.contextTiers)) throw new Error("Service tier pricing is invalid.")
    checkContexts(tier.contextTiers)
  }
  validateRates(input.rates)
  const contextTiers = validateTiers(input.contextTiers)
  const serviceTiers = validateServiceTiers(input.serviceTiers, input.rates, contextTiers)
  const now = new Date().toISOString()
  return { id: crypto.randomUUID(), modelId: input.modelId, ...(input.promotion && { promotion: input.promotion }), version: versions.reduce((max, entry) => Math.max(max, entry.version), 0) + 1, effectiveAt: now, createdAt: now, updatedAt: now, ...input.rates, contextTiers, serviceTiers } satisfies ModelOwnedPricingVersion
}

function sameModelSchedule(left: ModelOwnedPricingVersion, right: ModelOwnedPricingVersion) {
  const schedule = (version: ModelOwnedPricingVersion) => ({ promotion: version.promotion, inputMicrosPerMillion: version.inputMicrosPerMillion, outputMicrosPerMillion: version.outputMicrosPerMillion, cacheReadMicrosPerMillion: version.cacheReadMicrosPerMillion, cacheCreationMicrosPerMillion: version.cacheCreationMicrosPerMillion, contextTiers: version.contextTiers, serviceTiers: version.serviceTiers })
  return JSON.stringify(schedule(left)) === JSON.stringify(schedule(right))
}

function isLaterSchedule(version: ModelOwnedPricingVersion, latest: ModelOwnedPricingVersion) {
  return (version.effectiveAt.localeCompare(latest.effectiveAt) || version.version - latest.version) > 0
}

function latestModelSchedule(versions: ModelOwnedPricingVersion[], now = Date.now()) {
  let latest: ModelOwnedPricingVersion | undefined
  for (const version of versions) {
    if (!(Date.parse(version.effectiveAt) <= now)) continue
    if (!latest || isLaterSchedule(version, latest)) latest = version
  }
  return latest
}

export function activeMemoryModelPricingId(modelId: string) {
  return latestModelSchedule([...workspaceState().modelVersions.values()].filter(version => version.modelId === modelId))?.id ?? null
}

export async function activeModelPricingIdInTransaction(transaction: Transaction, modelId: string) {
  const snapshot = await transaction.get(modelVersionsRef().where("modelId", "==", modelId))
  return latestModelSchedule(snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion)))?.id ?? null
}

/** Prepare memory changes without mutating pricing state. */
export function prepareMemoryModelPricing(inputs: ModelPricingInput[]) {
  return changedModelPricing(inputs, [...workspaceState().modelVersions.values()])
}

function changedModelPricing(inputs: ModelPricingInput[], history: ModelOwnedPricingVersion[]) {
  const byModel = Map.groupBy(history, version => version.modelId)
  return inputs.flatMap(input => {
    const versions = byModel.get(input.modelId) ?? []
    const next = createModelPricingVersion(input, versions)
    const current = latestModelSchedule(versions)
    return current && sameModelSchedule(current, next) ? [] : [next]
  })
}

// Catalog plans contain one input per staged model. Read their history in one
// transaction query, including for price-only changes to otherwise identical models.
export async function stageCatalogPricing(transaction: Transaction, inputs: ModelPricingInput[]) {
  if (!inputs.length) return
  const ref = modelVersionsRef()
  const snapshot = await transaction.get(ref.where("modelId", "in", inputs.map(input => input.modelId)))
  const history = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion))
  for (const version of changedModelPricing(inputs, history)) transaction.create(ref.doc(version.id), version)
}

export function commitMemoryModelPricing(versions: ModelOwnedPricingVersion[]) {
  for (const version of versions) workspaceState().modelVersions.set(version.id, version)
}

export async function saveChangedModelPricingInTransaction(transaction: Transaction, input: ModelPricingInput, stagedModelId?: string) {
  const snapshot = await transaction.get(modelVersionsRef().where("modelId", "==", input.modelId))
  const versions = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion))
  const candidate = createModelPricingVersion(input, versions)
  const current = latestModelSchedule(versions)
  if (current && sameModelSchedule(modelRatesAt(current)!, modelRatesAt(candidate)!)) return undefined
  return saveModelPricingVersionInTransaction(transaction, input, stagedModelId)
}

// Transaction writes are buffered, so keep allocations made by this transaction
// visible to subsequent calls before commit.
const pendingModelVersions = new WeakMap<Transaction, ModelOwnedPricingVersion[]>()

export async function saveModelPricingVersionInTransaction(transaction: Transaction, input: ModelPricingInput, stagedModelId?: string) {
  if (stagedModelId !== input.modelId && !(await modelExistsInTransaction(transaction, input.modelId))) throw new Error("Model not found.")
  const snapshot = await transaction.get(modelVersionsRef().where("modelId", "==", input.modelId))
  const persisted = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion))
  const pending = pendingModelVersions.get(transaction) || []
  const version = createModelPricingVersion(input, [...persisted, ...pending.filter(entry => entry.modelId === input.modelId)])
  pending.push(version)
  pendingModelVersions.set(transaction, pending)
  transaction.create(modelVersionsRef().doc(version.id), version)
  return version
}

/** Call synchronously after a transaction using saveModelPricingVersionInTransaction commits. */
export function modelPricingCommitted() { invalidatePricingCatalog() }

export async function saveModelPricingVersion(input: ModelPricingInput) {
  if (isMemory()) {
    if (!memoryModelExists(input.modelId)) throw new Error("Model not found.")
    // No await between allocation and insertion in the memory backend.
    const versions = [...workspaceState().modelVersions.values()].filter(version => version.modelId === input.modelId)
    const version = createModelPricingVersion(input, versions)
    workspaceState().modelVersions.set(version.id, version)
    appendMemoryAudit({ action: "config.update", resource: "pricing", workspaceId: currentWorkspaceId(), result: "success" })
    modelPricingCommitted()
    return version
  }
  return db().runTransaction(transaction => saveModelPricingVersionInTransaction(transaction, input), modelPricingCommitted)
}

/** Persist a model pricing schedule only when it differs from the active one. */
export async function syncModelPricingVersion(input: ModelPricingInput, discoveryProviderId: string) {
  // A catalog link can take ownership between discovery and this pricing write.
  if (isMemory()) {
    if (memoryModelConfiguration(discoveryProviderId, input.modelId)?.source !== "discovered") return
    const versions = [...workspaceState().modelVersions.values()].filter(version => version.modelId === input.modelId)
    const candidate = createModelPricingVersion(input, versions)
    const current = latestModelSchedule(versions)
    if (current && sameModelSchedule(modelRatesAt(current)!, modelRatesAt(candidate)!)) return undefined
    workspaceState().modelVersions.set(candidate.id, candidate)
    modelPricingCommitted()
    return candidate
  }
  return db().runTransaction(async transaction => {
    if ((await modelInTransaction(transaction, discoveryProviderId, input.modelId))?.source !== "discovered") return
    return saveChangedModelPricingInTransaction(transaction, input)
  }, modelPricingCommitted)
}

function scheduledVersionAt(schedule: ModelSchedule | undefined, atMs: number) {
  if (!schedule) return undefined
  if (schedule.latestMs <= atMs) return schedule.latest
  return schedule.versions && activePricingVersion(schedule.versions, new Date(atMs))
}

/** A consistent point-in-time view for a single catalog response. */
export async function configuredModelTierLookup() {
  const schedules = await loadModelSchedules()
  const now = Date.now()
  return (modelId: string) => scheduledVersionAt(schedules.get(modelId), now)?.serviceTiers?.map(tier => tier.serviceTier) ?? []
}

export async function configuredModelTiers(modelId: string) {
  const state = workspaceState()
  const schedules = state.indexedSchedules ?? await loadModelSchedules(state)
  return scheduledVersionAt(schedules.get(modelId), Date.now())?.serviceTiers?.map(tier => tier.serviceTier) ?? []
}

export function modelRatesAt(version: ModelOwnedPricingVersion | undefined, at = new Date()) {
  if (!version?.promotion || at.getTime() < Date.parse(version.promotion.endsAt)) return version
  return { ...version, ...version.promotion.list, promotion: undefined }
}

export async function getModelOwnedPricingAt(model: { gatewayModelId: string; providerModelId?: string }, at = new Date()) {
  const id = await pricingModelId(model.gatewayModelId, model.providerModelId)
  if (id === undefined) return undefined
  const state = workspaceState()
  const schedules = state.indexedSchedules ?? await loadModelSchedules(state)
  return modelRatesAt(scheduledVersionAt(schedules.get(id), at.getTime()), at)
}

export function activePricingVersion<T extends { effectiveAt: string; version: number }>(versions: T[], at = new Date()) {
  const atMs = at.getTime()
  let selected: T | undefined
  let selectedAt = -Infinity
  for (const version of versions) {
    const effectiveAt = Date.parse(version.effectiveAt)
    if (effectiveAt <= atMs && (effectiveAt > selectedAt || (effectiveAt === selectedAt && version.version > (selected?.version || 0)))) {
      selected = version
      selectedAt = effectiveAt
    }
  }
  return selected
}

function validateServiceTiers(tiers: PricingServiceTier[], standard: PricingRates, contexts: PricingContextTier[]) {
  if (!Array.isArray(tiers)) throw new Error("Service tier pricing must be an array.")
  const seen = new Set<string>()
  return tiers.map(tier => {
    const name = normalizeServiceTier(tier?.serviceTier)
    if (!name || name !== tier.serviceTier || ["default", "standard", "auto"].includes(name) || seen.has(name)) throw new Error("Service tiers must have distinct non-default identifiers.")
    seen.add(name)
    if (tier.source !== undefined && !["catalog", "custom"].includes(tier.source)) throw new Error("Invalid tier pricing source.")
    const multiplier = tier.multiplier
    if (multiplier !== undefined && (typeof multiplier !== "number" || !Number.isFinite(multiplier) || multiplier < 0)) throw new Error("Invalid service tier multiplier.")
    const scale = (rates: PricingRates): PricingRates => ({ inputMicrosPerMillion: Math.round(rates.inputMicrosPerMillion * multiplier!), outputMicrosPerMillion: Math.round(rates.outputMicrosPerMillion * multiplier!), cacheReadMicrosPerMillion: Math.round(rates.cacheReadMicrosPerMillion * multiplier!), cacheCreationMicrosPerMillion: Math.round(rates.cacheCreationMicrosPerMillion * multiplier!) })
    const rates = multiplier !== undefined ? scale(standard) : { inputMicrosPerMillion: tier.inputMicrosPerMillion, outputMicrosPerMillion: tier.outputMicrosPerMillion, cacheReadMicrosPerMillion: tier.cacheReadMicrosPerMillion, cacheCreationMicrosPerMillion: tier.cacheCreationMicrosPerMillion }
    validateRates(rates)
    if (!Array.isArray(tier.contextTiers)) throw new Error("Service tier context pricing must be an array.")
    return { serviceTier: name, ...rates, source: tier.source || "custom" as const, ...(multiplier !== undefined ? { multiplier } : {}), contextTiers: validateTiers(multiplier !== undefined ? contexts.map(context => ({ ...context, ...scale(context) })) : tier.contextTiers) }
  }).sort((a, b) => a.serviceTier.localeCompare(b.serviceTier))
}

export function publicPricingJob(job: PricingJob): PricingJob {
  return { id: job.id, versionId: job.versionId, ...(job.modelId ? { modelId: job.modelId } : {}), status: job.status, totalEvents: job.totalEvents, processedEvents: job.processedEvents, ...(job.startedAt ? { startedAt: job.startedAt } : {}), ...(job.completedAt ? { completedAt: job.completedAt } : {}), ...(job.error ? { error: job.error } : {}), updatedAt: job.updatedAt }
}

export async function listProviderPricingJobs(providerId: string) {
  const ids = new Set((await listProviderModels(providerId)).map(model => model.id))
  const jobs: PricingJob[] = []
  if (isMemory()) {
    for (const job of workspaceState().jobs.values()) if (job.modelId && ids.has(job.modelId)) jobs.push(job)
  } else {
    const models = [...ids]
    const snapshots = await Promise.all(Array.from({ length: Math.ceil(models.length / 100) }, (_, i) => jobsRef().where("modelId", "in", models.slice(i * 100, (i + 1) * 100)).orderBy("updatedAt", "desc").limit(50).get()))
    for (const snapshot of snapshots) jobs.push(...snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }) as PricingJob))
  }
  return jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 50).map(publicPricingJob)
}

export async function listPricingJobs() {
  const state = workspaceState()
  if (isMemory()) return [...state.jobs.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 50).map(publicPricingJob)
  const now = Date.now()
  if (state.pricingJobsCache && state.pricingJobsCache.expiresAt > now) return state.pricingJobsCache.value
  if (state.pricingJobsPromise) return state.pricingJobsPromise
  const generation = state.pricingJobsGeneration
  const promise = jobsRef().orderBy("updatedAt", "desc").limit(50).get().then((snapshot) => {
    const value = snapshot.docs.map((doc) => publicPricingJob({ ...doc.data(), id: doc.id } as PricingJob))
    if (generation === state.pricingJobsGeneration) state.pricingJobsCache = { value, expiresAt: Date.now() + pricingJobsTtlMs }
    return value
  }).finally(() => {
    if (state.pricingJobsPromise === promise) state.pricingJobsPromise = undefined
  })
  state.pricingJobsPromise = promise
  return promise
}

async function getStoredPricingJob(jobId: string) {
  if (isMemory()) return workspaceState().jobs.get(jobId)
  const snapshot = await jobsRef().doc(jobId).get()
  return snapshot.exists ? { ...snapshot.data(), id: snapshot.id } as StoredPricingJob : undefined
}

export async function getPricingJob(jobId: string) {
  const job = await getStoredPricingJob(jobId)
  return job && publicPricingJob(job)
}

function isActiveRepricingJob(job: StoredPricingJob | undefined): job is StoredPricingJob {
  return job?.status === "queued" || job?.status === "running"
}

async function readPricingJobInTransaction(transaction: Transaction, jobId: string) {
  const snapshot = await transaction.get(jobsRef().doc(jobId))
  return snapshot.exists ? { ...snapshot.data(), id: snapshot.id } as StoredPricingJob : undefined
}

/** Conditional terminal/progress write: a superseded job is never resurrected.
 * The start claim also validates the generation selected before the job read,
 * inside the claim transaction, so a handoff published while the manifest was
 * being read cannot be overtaken by a stale claim. */
async function updateActivePricingJob(jobId: string, update: (job: StoredPricingJob) => Partial<StoredPricingJob> | undefined, expectedGeneration?: number) {
  const updatedAt = new Date().toISOString()
  if (isMemory()) {
    const state = workspaceState()
    if (expectedGeneration !== undefined && expectedGeneration !== state.workerGeneration) return undefined
    const job = state.jobs.get(jobId)
    if (!isActiveRepricingJob(job)) return undefined
    const patch = update(job)
    if (!patch) return undefined
    const next = { ...job, ...patch, updatedAt }
    state.jobs.set(jobId, next)
    invalidatePricingJobs()
    return next
  }
  const next = await db().runTransaction(async transaction => {
    if (expectedGeneration !== undefined && expectedGeneration !== workspaceState().workerGeneration) return undefined
    const job = await readPricingJobInTransaction(transaction, jobId)
    if (!isActiveRepricingJob(job)) return undefined
    const patch = update(job)
    if (!patch) return undefined
    const next = { ...job, ...patch, updatedAt }
    transaction.set(jobsRef().doc(jobId), next)
    return next
  })
  if (next) invalidatePricingJobs()
  return next
}

/** Atomic event/checkpoint fence for the SQLite worker transaction. The event
 * write and the checkpoint advance commit together, and only while the job is
 * still queued/running at exactly the expected checkpoint. */
export async function assertRepricingJobFence(transaction: Transaction, jobId: string, index: number) {
  const job = await readPricingJobInTransaction(transaction, jobId)
  if (!isActiveRepricingJob(job) || (job.repricingCheckpoint ?? 0) !== index) throw new RepricingJobFenceError()
  transaction.set(jobsRef().doc(jobId), { ...job, repricingCheckpoint: index + 1, processedEvents: index + 1, updatedAt: new Date().toISOString() })
}

/** Memory-backend equivalent. Callers run these synchronously around the
 * in-memory event write, so no other request can interleave. */
export function assertRepricingJobFenceMemory(jobId: string, index: number) {
  const job = workspaceState().jobs.get(jobId)
  if (!isActiveRepricingJob(job) || (job.repricingCheckpoint ?? 0) !== index) throw new RepricingJobFenceError()
}

export function recordRepricingJobProgressMemory(jobId: string, index: number) {
  const state = workspaceState()
  const job = state.jobs.get(jobId)
  if (!isActiveRepricingJob(job)) throw new RepricingJobFenceError()
  state.jobs.set(jobId, { ...job, repricingCheckpoint: index + 1, processedEvents: index + 1, updatedAt: new Date().toISOString() })
  invalidatePricingJobs()
}

interface RepricingJobEntry { job: StoredPricingJob; manifest?: RepricingManifest }

function validManifestShape(manifest: unknown): manifest is RepricingManifest {
  if (!manifest || typeof manifest !== "object") return false
  const value = manifest as RepricingManifest
  if (value.kind !== "model") return false
  if (!Array.isArray(value.frozenTargets) || !Array.isArray(value.frozenVersions) || typeof value.frozenCutoff !== "string" || !Number.isFinite(Date.parse(value.frozenCutoff))) return false
  if (!value.frozenTargets.every(target => typeof target.eventId === "string" && !!target.eventId && typeof target.modelId === "string" && !!target.modelId)) return false
  if (!value.frozenVersions.every(version => typeof version.modelId === "string" && !!version.modelId && typeof version.versionId === "string" && !!version.versionId)) return false
  if (new Set(value.frozenTargets.map(target => target.eventId)).size !== value.frozenTargets.length || new Set(value.frozenVersions.map(version => version.modelId)).size !== value.frozenVersions.length) return false
  return value.frozenTargets.every(target => value.frozenVersions.some(version => version.modelId === target.modelId))
}

/** Plan the atomic handoff of active repricing jobs for one model. The newest
 * committed request wins that model; older active requests for the same model
 * are superseded. An ambiguous or malformed manifest fails closed. */
function planRepricingSupersession(modelId: string, entries: RepricingJobEntry[]): StoredPricingJob[] {
  const updatedAt = new Date().toISOString()
  const superseded: StoredPricingJob[] = []
  for (const { job, manifest } of entries) {
    if (!isActiveRepricingJob(job)) continue
    if (!manifest) {
      // Without the manifest there is no proof of which frozen targets this
      // job owns, so it cannot be superseded safely.
      if (job.modelId !== undefined && job.modelId !== modelId) continue
      throw new Error("Cannot safely supersede a repricing job without its manifest.")
    }
    if (!validManifestShape(manifest)) {
      if (job.modelId !== undefined && job.modelId !== modelId) continue
      throw new Error("Cannot safely supersede a repricing job with an invalid manifest.")
    }
    if (manifest.frozenVersions.length !== 1 || manifest.frozenTargets.some(target => target.modelId !== manifest.frozenVersions[0]!.modelId)) {
      if (job.modelId !== undefined && job.modelId !== modelId) continue
      throw new Error("Cannot safely supersede a mixed model repricing job.")
    }
    const owner = manifest.frozenVersions[0]!
    if (job.modelId !== undefined && job.modelId !== owner.modelId) throw new Error("Cannot safely supersede a repricing job whose manifest does not cover its model.")
    if (owner.modelId !== modelId) continue
    if (job.modelId !== owner.modelId || job.versionId !== owner.versionId) throw new Error("Cannot safely supersede a repricing job whose manifest does not cover its model.")
    const checkpoint = job.repricingCheckpoint ?? 0
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > manifest.frozenTargets.length) throw new Error("Cannot safely supersede a repricing job with an invalid checkpoint.")
    superseded.push({ ...job, status: "superseded", completedAt: updatedAt, updatedAt })
  }
  return superseded
}

/** Stage a model reprice request and atomically supersede active work for that
 * model in memory. The model and version are revalidated synchronously
 * immediately before the handoff, so an awaited read cannot leave a stale
 * request to commit later. */
export function stageSupersedingRepricingJobInMemory(modelId: string, versionId: string, prepared: Awaited<ReturnType<typeof prepareRepricingTargets>>, pendingVersions: ModelOwnedPricingVersion[] = []) {
  const state = workspaceState()
  if (!memoryModelExists(modelId)) throw new Error("Local model not found.")
  if (![...state.modelVersions.values()].some(version => version.modelId === modelId && version.id === versionId)
    && !pendingVersions.some(version => version.modelId === modelId && version.id === versionId)) throw new Error("Model pricing version not found.")
  const entries = [...state.jobs.values()].filter(isActiveRepricingJob).map(job => ({ job, manifest: state.manifests.get(job.id) }))
  const superseded = planRepricingSupersession(modelId, entries)
  for (const job of superseded) state.jobs.set(job.id, job)
  stageRepricingJob(modelId, versionId, prepared)
}

/** Same handoff, in the caller's commit transaction. The new request and the
 * old job's terminal status commit together or not at all. */
export async function stageSupersedingRepricingJobInTransaction(transaction: Transaction, modelId: string, versionId: string, prepared: Awaited<ReturnType<typeof prepareRepricingTargets>>) {
  // Authoritative validation at the write boundary. The preceding standalone
  // reads are advisory: a concurrent delete or version change must never leave
  // a queued job pointing at a missing model or version.
  if (!(await modelExistsInTransaction(transaction, modelId))) throw new Error("Local model not found.")
  const persistedVersions = await transaction.get(modelVersionsRef().where("modelId", "==", modelId))
  const pendingVersions = pendingModelVersions.get(transaction) || []
  if (!persistedVersions.docs.some(doc => doc.id === versionId)
    && !pendingVersions.some(version => version.modelId === modelId && version.id === versionId)) throw new Error("Model pricing version not found.")
  const snapshot = await transaction.get(jobsRef().where("status", "in", ["queued", "running"]))
  const entries = await Promise.all(snapshot.docs.map(async doc => {
    const job = { ...doc.data(), id: doc.id } as StoredPricingJob
    const manifest = await transaction.get(manifestsRef().doc(job.id))
    return { job, manifest: manifest.exists ? manifest.data() as RepricingManifest : undefined }
  }))
  const superseded = planRepricingSupersession(modelId, entries)
  for (const job of superseded) transaction.set(jobsRef().doc(job.id), job)
  stageRepricingJob(modelId, versionId, prepared, transaction)
}

export async function createModelRepricingJob(modelId: string, versionId: string) {
  if (!modelId || !versionId) throw new Error("Model and pricing version are required.")
  if (!(await listModels()).some(model => model.id === modelId)) throw new Error("Local model not found.")
  if (!(await listModelPricingVersions(modelId)).some(version => version.id === versionId)) throw new Error("Model pricing version not found.")
  const prepared = await prepareRepricingTargets(modelId)
  if (isMemory()) {
    stageSupersedingRepricingJobInMemory(modelId, versionId, prepared)
    repricingCommitted()
  } else {
    // Publish the new generation synchronously in the transaction's
    // after-commit callback, before the queue can run a stale worker claim.
    await db().runTransaction(async transaction => { await stageSupersedingRepricingJobInTransaction(transaction, modelId, versionId, prepared) }, () => repricingCommitted())
  }
  return (await getPricingJob(prepared.id))!
}

export async function prepareRepricingTargets(modelId: string) {
  const cutoff = new Date().toISOString()
  const { listUsageEvents } = await import("./analytics")
  const targets: RepricingTarget[] = (await listUsageEvents(undefined, cutoff)).filter(event => (event.providerModelId === modelId || event.pricingModelId === modelId) && event.sharedUsage?.role !== "consumer").map(event => ({ eventId: event.id, modelId }))
  return { targets, cutoff, id: crypto.randomUUID() }
}

export function stageRepricingJob(modelId: string, versionId: string, prepared: Awaited<ReturnType<typeof prepareRepricingTargets>>, transaction?: Transaction) {
  const { targets, cutoff, id } = prepared
  const job: StoredPricingJob = { id, modelId, versionId, status: "queued", totalEvents: targets.length, processedEvents: 0, repricingCheckpoint: 0, updatedAt: cutoff }
  const manifest: RepricingManifest = { kind: "model", frozenTargets: targets, frozenVersions: [{ modelId, versionId }], frozenCutoff: cutoff }
  if (transaction) { transaction.create(manifestsRef().doc(id), manifest); transaction.create(jobsRef().doc(id), job) }
  else { workspaceState().manifests.set(id, manifest); workspaceState().jobs.set(id, job) }
}

export function repricingCommitted() {
  invalidatePricingJobs()
  scheduleRepricingJobs()
}

function pendingRepricingJobs() {
  return isMemory() ? Promise.resolve([...workspaceState().jobs.values()]) : jobsRef().get().then(snapshot => snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as StoredPricingJob)))
}

export function scheduleRepricingJobs() {
  const generation = ++workspaceState().workerGeneration
  void scheduleWorkspaceTask(`model-repricing:${generation}`, runPendingRepricingJobs)
}

export async function runPendingRepricingJobs() {
  const state = workspaceState()
  if (state.runningJobs.has("worker")) return
  state.runningJobs.add("worker")
  try {
    const processPending = async (): Promise<void> => {
      const generation = state.workerGeneration
      const jobs = (await pendingRepricingJobs()).filter(job => job.status === "queued" || job.status === "running").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id))
      // A handoff or enqueue changes the durable order. Stop using the stale
      // snapshot immediately and select again, so an earlier continuation is
      // never processed after a later queued request.
      await jobs.reduce<Promise<void>>((previous, job) => previous.then(() => generation !== state.workerGeneration ? undefined : runPricingJob(job.id, generation)), Promise.resolve())
      if (generation !== state.workerGeneration) await processPending()
    }
    await processPending()
  } finally { state.runningJobs.delete("worker") }
}

async function runPricingJob(jobId: string, generation?: number) {
  const fresh = () => generation === undefined || generation === workspaceState().workerGeneration
  if (!fresh()) return
  let job = await getStoredPricingJob(jobId)
  // A handoff or enqueue may have committed while reading this job. Return to
  // the selector so the durable order is chosen again.
  if (!fresh() || !isActiveRepricingJob(job)) return
  try {
    const manifest = isMemory() ? workspaceState().manifests.get(jobId) : (await manifestsRef().doc(jobId).get()).data() as RepricingManifest | undefined
    if (!validManifestShape(manifest)) throw new Error("Invalid repricing job manifest.")
    const targets = manifest.frozenTargets
    const versions = manifest.frozenVersions
    if (versions.length !== 1 || job.modelId !== versions[0]?.modelId || job.versionId !== versions[0]?.versionId || targets.some(target => target.modelId !== job!.modelId)) throw new Error("Invalid model repricing job manifest.")
    const checkpoint = job.repricingCheckpoint ?? 0
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > targets.length) throw new Error("Invalid repricing checkpoint.")
    await waitAtRepricingClaimGate()
    // Status and progress writes are conditional on the job still being the
    // active request. The claim also verifies the generation selected before
    // the manifest read, inside the transaction that marks the job running.
    job = await updateActivePricingJob(job.id, current => (current.repricingCheckpoint ?? 0) === checkpoint
      ? { status: "running", totalEvents: targets.length, processedEvents: checkpoint, startedAt: current.startedAt || new Date().toISOString() }
      : undefined, generation)
    if (!job) return
    const { repriceExactUsageEvent } = await import("./analytics")
    const versionsByModel = new Map(versions.map(version => [version.modelId, version.versionId]))
    for (let index = checkpoint; index < targets.length; index++) {
      // Pause at the top of the loop, before repricing the next target, when
      // the workspace budget is exhausted. Only committed checkpoints count
      // toward the budget (incremented below), so a crashed or failed event
      // is never charged. The budget carries across jobs, so a successor
      // job pauses before its first target; with no successor, no target
      // remains and no pause occurs.
      const state = workspaceState()
      if (state.repricingPaceBudget >= (repricingPaceConfig?.batchSize ?? repricingPaceBatchSize)) {
        state.repricingPaceBudget = 0
        await paceRepricingBatch()
      }
      const target = targets[index]!
      await repriceExactUsageEvent({ ...target, versionId: versionsByModel.get(target.modelId)!, fence: { jobId: job.id, index } })
      invalidatePricingJobs()
      state.repricingPaceBudget += 1
    }
    await updateActivePricingJob(job.id, current => (current.repricingCheckpoint ?? 0) === targets.length
      ? { status: "completed", completedAt: new Date().toISOString() }
      : undefined)
  } catch (error) {
    if (error instanceof RepricingJobFenceError) return
    await updateActivePricingJob(jobId, () => ({ status: "failed", error: error instanceof Error ? error.message : "Unable to reprice usage.", completedAt: new Date().toISOString() }))
  }
}

export function resetModelPricingForTests() {
  workspaceStates().clear()
}
