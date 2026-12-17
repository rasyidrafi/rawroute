import { createHash } from "node:crypto"
import { getSqliteDatabase, type SqliteDatabase, type Transaction } from "@rawroute/platform/server/database"

import { findModelsDevCanonicalModels } from "./models-dev"
import { listModels, listProviderModels, listProviders, memoryModelExists, modelExistsInTransaction } from "./store"
import type { CanonicalModelSummary, Model, ModelOwnedPricingVersion, ModelPricingGroup, ModelPricingVersion, PricingCanonicalSource, PricingJob, PricingRates, PricingContextTier, PricingServiceTier } from "../contracts/domain"
import { isFixedCatalogModel } from "../contracts/catalog"
import { normalizeServiceTier } from "../contracts/service-tier"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { appendMemoryAudit } from "@rawroute/platform/server/audit"
import { collectionPrefix, isMemoryBackend } from "@rawroute/platform/server/storage-config"
import { scheduleWorkspaceTask } from "@rawroute/platform/server/background-tasks"

let localDatabase: SqliteDatabase | undefined
type ProviderRows = Awaited<ReturnType<typeof listProviders>>
type RepricingTarget = { eventId: string; modelId: string; migrationProven?: boolean }
type RepricingManifest = { kind: "model" | "migrated"; frozenCutoff: string; frozenTargets: RepricingTarget[]; frozenVersions: Array<{ modelId: string; versionId: string }> }
type StoredPricingJob = PricingJob & { repricingCheckpoint?: number }
export type RepricingFence = { jobId: string; index: number }

// A worker may only write an event and its job checkpoint while that job is
// still the workspace's active request. A newer committed request supersedes
// it atomically; this error then aborts the stale worker without touching the
// event, the job status or its progress.
export class RepricingJobFenceError extends Error {
  constructor() { super("Repricing job is no longer active.") }
}
type PricingCatalog = {
  groups: ModelPricingGroup[]
  versions: ModelPricingVersion[]
  models: Model[]
  providers: ProviderRows
  modelById: Map<string, Model>
  modelByGatewayId: Map<string, Model>
  groupByModelId: Map<string, ModelPricingGroup>
  versionsByGroup: Map<string, ModelPricingVersion[]>
}
type PricingAdminData = Awaited<ReturnType<typeof buildPricingAdminData>>

interface PricingWorkspaceState {
  groups: Map<string, ModelPricingGroup>
  versions: Map<string, ModelPricingVersion>
  modelVersions: Map<string, ModelOwnedPricingVersion>
  jobs: Map<string, StoredPricingJob>
  manifests: Map<string, RepricingManifest>
  runningJobs: Set<string>
  workerGeneration: number
  // Events processed since the last pacing pause; carries across jobs so a
  // sequence of small jobs is paced as well as one large job. Process-local:
  // after a restart the budget simply restarts, at the cost of one extra batch.
  repricingPaceBudget: number
  pricingCatalogCache?: PricingCatalog & { expiresAt: number }
  pricingCatalogPromise?: Promise<PricingCatalog>
  modelSchedules?: Map<string, ModelOwnedPricingVersion[]>
  modelSchedulesPromise?: Promise<Map<string, ModelOwnedPricingVersion[]>>
  pricingAdminCache?: { value: PricingAdminData; expiresAt: number }
  pricingAdminPromise?: Promise<PricingAdminData>
  pricingJobsCache?: { value: PricingJob[]; expiresAt: number }
  pricingJobsPromise?: Promise<PricingJob[]>
  pricingCacheGeneration: number
  pricingAdminGeneration: number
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
          && !candidate.pricingCatalogPromise
          && !candidate.modelSchedulesPromise
          && !candidate.pricingAdminPromise
          && !candidate.pricingJobsPromise
          )
        if (!evictable) break
        states.delete(evictable[0])
      }
    }
    state = { groups: new Map(), versions: new Map(), modelVersions: new Map(), jobs: new Map(), manifests: new Map(), runningJobs: new Set(), workerGeneration: 0, repricingPaceBudget: 0, pricingCacheGeneration: 0, pricingAdminGeneration: 0, pricingJobsGeneration: 0 }
    states.set(workspaceId, state)
  }
  return state
}

const pricingCatalogTtlMs = 60_000
const pricingAdminTtlMs = 5_000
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
let repricingClaimRelease: (() => void) | undefined
export function setRepricingClaimGateForTests(gate?: RepricingClaimGate) {
  repricingClaimGateIdle = gate?.idle
  if (!gate) repricingClaimRelease = undefined
}
export function releaseRepricingClaimForTests() {
  repricingClaimGateIdle = undefined
  const release = repricingClaimRelease
  repricingClaimRelease = undefined
  release?.()
}
async function waitAtRepricingClaimGate() {
  const idle = repricingClaimGateIdle
  if (!idle) return
  repricingClaimGateIdle = undefined
  await new Promise<void>(resolve => { repricingClaimRelease = resolve; idle() })
}

export function getModelPricingGeneration() { return workspaceState().pricingCacheGeneration }
export function cleanupWorkspacePricing(workspaceId: string) { workspaceStates().delete(workspaceId) }

function isMemory() { return isMemoryBackend() }
function prefix() { return collectionPrefix() }
function db() {
  return localDatabase ||= getSqliteDatabase()
}
function workspaceRef() { return db().collection(`${prefix()}_workspaces`).doc(currentWorkspaceId()) }
function groupsRef() { return workspaceRef().collection("modelPricingGroups") }
function versionsRef() { return workspaceRef().collection("modelPricingVersions") }
function modelVersionsRef() { return workspaceRef().collection("modelOwnedPricingVersions") }
function jobsRef() { return workspaceRef().collection("modelPricingJobs") }
function manifestsRef() { return workspaceRef().collection("modelPricingJobManifests") }
function ownershipRef() { return workspaceRef().collection("modelPricingEventOwnership") }
function stableGroupId(key: string) { return `fixed-${createHash("sha1").update(key).digest("hex").slice(0, 20)}` }
function invalidatePricingAdmin() {
  const state = workspaceState()
  state.pricingAdminGeneration += 1
  state.pricingAdminCache = undefined
  state.pricingAdminPromise = undefined
}
function invalidatePricingJobs() {
  const state = workspaceState()
  state.pricingJobsGeneration += 1
  state.pricingJobsCache = undefined
  state.pricingJobsPromise = undefined
  invalidatePricingAdmin()
}
function invalidatePricingCatalog() {
  const state = workspaceState()
  state.pricingCacheGeneration += 1
  state.pricingCatalogCache = undefined
  state.pricingCatalogPromise = undefined
  state.modelSchedules = undefined
  state.modelSchedulesPromise = undefined
  invalidatePricingAdmin()
}

function modelGroupKey(model: Model, providerPrefixes: Map<string, string>) {
  const prefix = providerPrefixes.get(model.providerId)?.trim()
  if (!prefix) return model.gatewayModelId.trim()
  const prefixPath = `${prefix}/`
  return model.gatewayModelId.startsWith(prefixPath) ? model.gatewayModelId.slice(prefixPath.length).trim() : model.gatewayModelId.trim()
}

function modelGroupLabel(model: Model, providerPrefixes: Map<string, string>) {
  return model.name.trim() || modelGroupKey(model, providerPrefixes)
}

async function listPricingModels() {
  return listModels()
}

type CanonicalLinkInput = { id: string; source: PricingCanonicalSource; name?: string; provider?: string } | null

function applyCanonicalLink(group: ModelPricingGroup, canonical: CanonicalLinkInput | undefined) {
  if (canonical === undefined) return group
  const next = { ...group }
  delete next.canonicalModelId
  delete next.canonicalSource
  delete next.canonicalModelName
  delete next.canonicalProvider
  if (canonical?.id.trim()) {
    next.canonicalModelId = canonical.id.trim()
    next.canonicalSource = canonical.source
    if (canonical.name?.trim()) next.canonicalModelName = canonical.name.trim()
    if (canonical.provider?.trim()) next.canonicalProvider = canonical.provider.trim()
  }
  return next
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

async function readGroups() {
  if (isMemory()) return [...workspaceState().groups.values()]
  const snapshot = await groupsRef().get()
  return snapshot.docs.map((doc) => ({ ...doc.data(), id: doc.id } as ModelPricingGroup))
}

async function readVersions(groupId?: string) {
  if (isMemory()) {
    const versions = [...workspaceState().versions.values()]
    return groupId ? versions.filter((version) => version.groupId === groupId) : versions
  }
  const reference = groupId ? versionsRef().where("groupId", "==", groupId) : versionsRef()
  const snapshot = await reference.get()
  return snapshot.docs.map((doc) => ({ ...doc.data(), id: doc.id } as ModelPricingVersion))
}

async function writeGroupChanges(groups: ModelPricingGroup[], deleteIds: string[] = []) {
  if (!groups.length && !deleteIds.length) return
  if (isMemory()) {
    for (const group of groups) workspaceState().groups.set(group.id, group)
    for (const id of deleteIds) workspaceState().groups.delete(id)
    appendMemoryAudit({ action: "config.update", resource: "pricing", workspaceId: currentWorkspaceId(), result: "success" })
  } else {
    const operations: Array<{ type: "set"; group: ModelPricingGroup } | { type: "delete"; id: string }> = [
      ...groups.map((group) => ({ type: "set" as const, group })),
      ...deleteIds.map((id) => ({ type: "delete" as const, id })),
    ]
    for (let offset = 0; offset < operations.length; offset += 450) {
      const batch = db().batch()
      for (const operation of operations.slice(offset, offset + 450)) {
        if (operation.type === "set") batch.set(groupsRef().doc(operation.group.id), operation.group)
        else batch.delete(groupsRef().doc(operation.id))
      }
      await batch.commit()
    }
  }
  invalidatePricingCatalog()
}

async function writeGroup(group: ModelPricingGroup) { return writeGroupChanges([group]) }
async function writeGroups(groups: ModelPricingGroup[]) { return writeGroupChanges(groups) }

async function writeVersion(version: ModelPricingVersion) {
  if (isMemory()) {
    workspaceState().versions.set(version.id, version)
    appendMemoryAudit({ action: "config.update", resource: "pricing", workspaceId: currentWorkspaceId(), result: "success" })
  }
  else await versionsRef().doc(version.id).set(version)
  invalidatePricingCatalog()
}

function sameStringMembers(left: string[] | undefined, right: string[] | undefined) {
  const leftValues = left || []
  const rightValues = right || []
  if (leftValues.length !== rightValues.length) return false
  const members = new Set(leftValues)
  if (members.size !== leftValues.length) return false
  for (const value of rightValues) if (!members.has(value)) return false
  return true
}

function samePricingGroupDefinition(left: ModelPricingGroup, right: ModelPricingGroup) {
  return left.id === right.id
    && left.name === right.name
    && left.kind === right.kind
    && left.groupKey === right.groupKey
    && left.createdAt === right.createdAt
    && left.canonicalModelId === right.canonicalModelId
    && left.canonicalSource === right.canonicalSource
    && left.canonicalModelName === right.canonicalModelName
    && left.canonicalProvider === right.canonicalProvider
    && sameStringMembers(left.memberModelIds, right.memberModelIds)
    && sameStringMembers(left.excludedModelIds, right.excludedModelIds)
    && sameStringMembers(left.addedModelIds, right.addedModelIds)
}

async function reconcileModelPricingGroups(existing: ModelPricingGroup[], models: Model[], providers: ProviderRows) {
  const providerPrefixes = new Map(providers.map((provider) => [provider.id, provider.prefix]))
  const existingById = new Map<string, ModelPricingGroup>(existing.map((group) => [group.id, group]))
  const nextById = new Map(existingById)
  const customAssigned = new Set<string>()
  const fixedAddedOwner = new Map<string, string>()
  for (const group of existing) {
    if (group.kind === "custom") {
      for (const modelId of group.memberModelIds) customAssigned.add(modelId)
    } else {
      for (const modelId of group.addedModelIds || []) {
        if (!fixedAddedOwner.has(modelId)) fixedAddedOwner.set(modelId, group.id)
      }
    }
  }
  const grouped = new Map<string, Model[]>()
  for (const model of models) {
    const key = modelGroupKey(model, providerPrefixes)
    const entries = grouped.get(key)
    if (entries) entries.push(model)
    else grouped.set(key, [model])
  }
  const validModelIds = new Set(models.map((model) => model.id))
  const now = new Date().toISOString()
  const writes: ModelPricingGroup[] = []
  const deletes: string[] = []
  for (const [key, groupedModels] of grouped) {
    const id = stableGroupId(key)
    const current = existingById.get(id)
    const availableIds = new Set(groupedModels.map((model) => model.id))
    const addedModelIds = [...new Set(current?.addedModelIds || [])].filter((modelId) => validModelIds.has(modelId) && !availableIds.has(modelId) && !customAssigned.has(modelId) && (!fixedAddedOwner.has(modelId) || fixedAddedOwner.get(modelId) === id))
    const excluded = [...new Set([
      ...(current?.excludedModelIds || []),
      ...groupedModels.map((model) => model.id).filter((modelId) => customAssigned.has(modelId)),
      ...groupedModels.map((model) => model.id).filter((modelId) => fixedAddedOwner.has(modelId) && fixedAddedOwner.get(modelId) !== id),
    ])].filter((modelId) => availableIds.has(modelId))
    const excludedIds = new Set(excluded)
    const memberModelIds = [...groupedModels.map((model) => model.id).filter((modelId) => !excludedIds.has(modelId)), ...addedModelIds]
    // Drop empty fixed groups whose natural models all belong to other groups so
    // sync never resurrects deleted groups, unless they carry explicit
    // configuration (a custom name or canonical link).
    const assignedElsewhere = (modelId: string) => customAssigned.has(modelId) || (fixedAddedOwner.has(modelId) && fixedAddedOwner.get(modelId) !== id)
    if (!memberModelIds.length && groupedModels.every((model) => assignedElsewhere(model.id))) {
      if (!current) continue
      const configured = Boolean(current.canonicalModelId) || current.name.trim() !== modelGroupLabel(groupedModels[0], providerPrefixes)
      if (!configured) {
        nextById.delete(id)
        deletes.push(id)
        continue
      }
    }
    const candidate: ModelPricingGroup = {
      ...current,
      id,
      name: current?.name?.trim() || modelGroupLabel(groupedModels[0], providerPrefixes),
      kind: "fixed",
      groupKey: key,
      memberModelIds,
      excludedModelIds: excluded,
      addedModelIds,
      createdAt: current?.createdAt || now,
      updatedAt: current?.updatedAt || now,
    }
    if (current && samePricingGroupDefinition(current, candidate)) {
      nextById.set(id, current)
      continue
    }
    candidate.updatedAt = now
    nextById.set(id, candidate)
    writes.push(candidate)
  }
  // A fixed group can outlive its final natural model after a rename or
  // deletion. Its former automatic members must not remain assigned here.
  const modelsById = new Map(models.map(model => [model.id, model]))
  for (const current of existing) {
    if (current.kind !== "fixed" || !current.groupKey || grouped.has(current.groupKey)) continue
    const addedModelIds = [...new Set(current.addedModelIds || [])].filter(id => validModelIds.has(id) && !customAssigned.has(id) && fixedAddedOwner.get(id) === current.id)
    const addedIds = new Set(addedModelIds)
    const excludedModelIds = current.excludedModelIds.filter(id => validModelIds.has(id))
    const formerModels = current.memberModelIds.flatMap(id => {
      const model = modelsById.get(id)
      return model && !addedIds.has(id) ? [model] : []
    })
    // Older groups have no label provenance. Only discard an empty group when
    // its label can still be identified as automatic; otherwise retain it.
    const automaticLabel = current.name.trim() === current.groupKey || formerModels.some(model => current.name.trim() === modelGroupLabel(model, providerPrefixes))
    if (!addedModelIds.length && !excludedModelIds.length && !current.canonicalModelId && automaticLabel) {
      nextById.delete(current.id)
      deletes.push(current.id)
      continue
    }
    const candidate = { ...current, memberModelIds: addedModelIds, addedModelIds, excludedModelIds }
    if (!samePricingGroupDefinition(current, candidate)) {
      candidate.updatedAt = now
      nextById.set(current.id, candidate)
      writes.push(candidate)
    }
  }
  await writeGroupChanges(writes, deletes)
  return [...nextById.values()]
}

export async function syncModelPricingGroups() {
  const [models, providers, existing] = await Promise.all([listPricingModels(), listProviders(), readGroups()])
  const groups = await reconcileModelPricingGroups(existing, models, providers)
  // Model capabilities can change without changing any group membership.
  invalidatePricingCatalog()
  return groups
}

export async function listPricingGroups() { return (await readGroups()).sort((a, b) => a.name.localeCompare(b.name)) }
export async function listPricingVersions(groupId?: string) {
  return (await readVersions(groupId)).filter((version) => !groupId || version.groupId === groupId).sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt))
}

export async function listModelPricingVersions(modelId: string) {
  const versions = isMemory() ? [...workspaceState().modelVersions.values()] : (await modelVersionsRef().where("modelId", "==", modelId).get()).docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion))
  return versions.filter(version => version.modelId === modelId).sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt))
}

async function loadModelSchedules(): Promise<Map<string, ModelOwnedPricingVersion[]>> {
  const state = workspaceState()
  if (state.modelSchedules) return state.modelSchedules
  if (state.modelSchedulesPromise) return state.modelSchedulesPromise
  const generation = state.pricingCacheGeneration
  const promise = (async () => {
    const versions = isMemory() ? [...state.modelVersions.values()] : (await modelVersionsRef().get()).docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion))
    const schedules = new Map<string, ModelOwnedPricingVersion[]>()
    for (const version of versions) {
      const entries = schedules.get(version.modelId) || []
      entries.push(version)
      schedules.set(version.modelId, entries)
    }
    if (state.pricingCacheGeneration !== generation) return loadModelSchedules()
    state.modelSchedules = schedules
    return schedules
  })().finally(() => {
    if (state.modelSchedulesPromise === promise) state.modelSchedulesPromise = undefined
  })
  state.modelSchedulesPromise = promise
  return promise
}

export async function listActiveModelPriceSummaries(modelIds: string[]) {
  const schedules = await loadModelSchedules()
  return Object.fromEntries(modelIds.flatMap(id => {
    const current = modelRatesAt(latestModelSchedule(schedules.get(id) || []))
    if (!current) return []
    const promotion = current.promotion && Date.parse(current.promotion.endsAt) > Date.now() ? current.promotion : undefined
    return [[id, {
      inputMicrosPerMillion: current.inputMicrosPerMillion,
      outputMicrosPerMillion: current.outputMicrosPerMillion,
      ...(promotion ? {
        listInputMicrosPerMillion: promotion.list.inputMicrosPerMillion,
        listOutputMicrosPerMillion: promotion.list.outputMicrosPerMillion,
        promotionEndsAt: promotion.endsAt,
      } : {}),
    }]]
  }))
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

function latestModelSchedule(versions: ModelOwnedPricingVersion[]) {
  return versions.filter(version => Date.parse(version.effectiveAt) <= Date.now()).sort((a, b) => b.effectiveAt.localeCompare(a.effectiveAt) || b.version - a.version)[0]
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
    if (!(await listPricingModels()).some(model => model.id === input.modelId)) throw new Error("Model not found.")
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
export async function syncModelPricingVersion(input: ModelPricingInput) {
  if (isMemory()) {
    if (!(await listPricingModels()).some(model => model.id === input.modelId)) throw new Error("Model not found.")
    const versions = [...workspaceState().modelVersions.values()].filter(version => version.modelId === input.modelId)
    const candidate = createModelPricingVersion(input, versions)
    const current = latestModelSchedule(versions)
    if (current && sameModelSchedule(modelRatesAt(current)!, modelRatesAt(candidate)!)) return undefined
    workspaceState().modelVersions.set(candidate.id, candidate)
    modelPricingCommitted()
    return candidate
  }
  return db().runTransaction(transaction => saveChangedModelPricingInTransaction(transaction, input), modelPricingCommitted)
}

export async function configuredModelTiers(modelId:string) {
  return activePricingVersion((await loadModelSchedules()).get(modelId) || [])?.serviceTiers?.map(t=>t.serviceTier) || []
}

export function modelRatesAt(version: ModelOwnedPricingVersion | undefined, at = new Date()) {
  if (!version?.promotion || at.getTime() < Date.parse(version.promotion.endsAt)) return version
  return { ...version, ...version.promotion.list, promotion: undefined }
}

export async function getModelOwnedPricingAt(model: { gatewayModelId: string; providerModelId?: string }, at = new Date()) {
  const models = await listPricingModels()
  const exact = model.providerModelId ? models.find(candidate => candidate.id === model.providerModelId) : models.find(candidate => candidate.gatewayModelId === model.gatewayModelId)
  if (model.providerModelId && !exact) return undefined
  const matches = exact ? [] : models.filter(candidate => candidate.upstreamModel === model.gatewayModelId || candidate.gatewayModelId.endsWith(`/${model.gatewayModelId}`))
  const target = exact || (matches.length === 1 ? matches[0] : undefined)
  if (!target) return undefined
  const versions = (await loadModelSchedules()).get(target.id) || []
  return modelRatesAt(activePricingVersion(versions, at), at)
}

export function activePricingVersion<T extends Pick<ModelPricingVersion,"effectiveAt"|"version">>(versions: T[], at = new Date()) {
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

async function buildPricingAdminData() {
  const catalog = await loadPricingCatalog()

  const providerPrefixes = new Map(catalog.providers.map((provider) => [provider.id, provider.prefix]))
  const canonicalIds = new Set(catalog.groups
    .filter((group) => group.canonicalSource !== "custom")
    .map((group) => group.canonicalModelId)
    .filter((id): id is string => Boolean(id)))
  const [jobs, canonicalModels] = await Promise.all([
    listPricingJobs(),
    canonicalIds.size ? findModelsDevCanonicalModels(canonicalIds).catch(() => []) : Promise.resolve([]),
  ])
  const canonicalById = new Map<string, CanonicalModelSummary>()
  for (const model of canonicalModels) {
    if (canonicalIds.has(model.id)) canonicalById.set(model.id, model)
  }

  const modelRows = catalog.models.map((model) => ({ id: model.id, name: model.name, groupKey: modelGroupKey(model, providerPrefixes), gatewayModelId: model.gatewayModelId, upstreamModel: model.upstreamModel, providerId: model.providerId, enabled: model.enabled }))
  return {
    groups: catalog.groups.map((group) => {
      const versions = catalog.versionsByGroup.get(group.id) || []
      return {
        ...group,
        canonicalModel: group.canonicalModelId ? canonicalById.get(group.canonicalModelId) || null : null,
        versions: [...versions].sort((a, b) => b.version - a.version),
        currentVersion: activePricingVersion(versions) || null,
      }
    }),
    models: modelRows,
    ungroupedModels: modelRows.filter((model) => !catalog.groupByModelId.has(model.id)),
    jobs,
  }
}

export async function getPricingAdminData() {
  const state = workspaceState()
  const now = Date.now()
  if (state.pricingAdminCache && state.pricingAdminCache.expiresAt > now) return state.pricingAdminCache.value
  if (state.pricingAdminPromise) return state.pricingAdminPromise

  const generation = state.pricingAdminGeneration
  const promise = buildPricingAdminData().then((value) => {
    if (generation === state.pricingAdminGeneration) state.pricingAdminCache = { value, expiresAt: Date.now() + pricingAdminTtlMs }
    return value
  }).finally(() => {
    if (state.pricingAdminPromise === promise) state.pricingAdminPromise = undefined
  })
  state.pricingAdminPromise = promise
  return promise
}

export async function createPricingGroup(name: string, modelIds: string[], canonical?: CanonicalLinkInput) {
  const models = await listPricingModels()
  const requestedIds = new Set(modelIds)
  if (models.some((model) => requestedIds.has(model.id) && isFixedCatalogModel(model))) throw new Error("Fixed catalog models keep catalog pricing.")
  const validIds = new Set(models.map((model) => model.id))
  const normalizedIds = [...new Set(modelIds)].filter((id) => validIds.has(id))
  const groups = await listPricingGroups()
  const assigned = new Set<string>()
  for (const group of groups) for (const modelId of group.memberModelIds) assigned.add(modelId)
  if (normalizedIds.some((id) => assigned.has(id))) throw new Error("A model can belong to only one pricing group.")
  const now = new Date().toISOString()
  const group = applyCanonicalLink({ id: crypto.randomUUID(), name: name.trim() || models.find((model) => model.id === normalizedIds[0])?.name || "", kind: "custom", memberModelIds: normalizedIds, excludedModelIds: [], createdAt: now, updatedAt: now }, canonical)
  if (!group.name) throw new Error("Pricing group name is required.")
  await writeGroup(group)
  return group
}

export async function updatePricingGroup(groupId: string, modelIds: string[], canonical?: CanonicalLinkInput, name?: string) {
  const groups = await listPricingGroups()
  const current = groups.find((group) => group.id === groupId)
  if (!current) throw new Error("Pricing group not found.")
  const [models, providers] = await Promise.all([listPricingModels(), listProviders()])
  const requestedIds = new Set(modelIds)
  if (models.some((model) => requestedIds.has(model.id) && isFixedCatalogModel(model))) throw new Error("Fixed catalog models keep catalog pricing.")
  const providerPrefixes = new Map(providers.map((provider) => [provider.id, provider.prefix]))
  const validIds = new Set(models.map((model) => model.id))
  const normalizedIds = [...new Set(modelIds)].filter((id) => validIds.has(id))
  const normalizedIdSet = new Set(normalizedIds)
  const otherAssigned = new Set<string>()
  for (const group of groups) {
    if (group.id === groupId) continue
    for (const modelId of group.memberModelIds) otherAssigned.add(modelId)
  }
  if (normalizedIds.some((id) => otherAssigned.has(id))) throw new Error("A model can belong to only one pricing group.")

  const naturalIdsByGroup = new Map<string, Set<string>>()
  for (const model of models) {
    const naturalGroupId = stableGroupId(modelGroupKey(model, providerPrefixes))
    let ids = naturalIdsByGroup.get(naturalGroupId)
    if (!ids) naturalIdsByGroup.set(naturalGroupId, ids = new Set())
    ids.add(model.id)
  }
  const now = new Date().toISOString()
  const naturalIds = current.kind === "fixed"
    ? naturalIdsByGroup.get(current.id) || new Set<string>()
    : new Set<string>()
  const addedModelIds = current.kind === "fixed" ? normalizedIds.filter((id) => !naturalIds.has(id)) : []
  const excludedModelIds = current.kind === "fixed" ? [...naturalIds].filter((id) => !normalizedIdSet.has(id)) : []
  const candidate = applyCanonicalLink({
    ...current,
    name: name?.trim() || current.name,
    memberModelIds: normalizedIds,
    excludedModelIds,
    ...(current.kind === "fixed" ? { addedModelIds } : {}),
    updatedAt: current.updatedAt,
  }, canonical)
  const next = samePricingGroupDefinition(current, candidate) ? current : { ...candidate, updatedAt: now }
  const writes: ModelPricingGroup[] = next === current ? [] : [next]

  // A removed manual assignment can return to its natural fixed group.
  const releasedIds = new Set(current.memberModelIds.filter((id) => !normalizedIdSet.has(id)))
  for (const fixed of groups) {
    if (fixed.kind !== "fixed" || fixed.id === groupId) continue
    const natural = naturalIdsByGroup.get(fixed.id)
    if (!natural) continue
    const nextExcluded = fixed.excludedModelIds.filter((id) => !(releasedIds.has(id) && natural.has(id)))
    if (nextExcluded.length !== fixed.excludedModelIds.length) writes.push({ ...fixed, excludedModelIds: nextExcluded, updatedAt: now })
  }
  await writeGroups(writes)
  return next
}

export async function deletePricingGroup(groupId: string) {
  const groups = await listPricingGroups()
  const group = groups.find((entry) => entry.id === groupId)
  if (!group) return
  if (group.kind === "fixed") {
    const configuredModelIds = new Set((await listPricingModels()).map((model) => model.id))
    if (group.memberModelIds.some((modelId) => configuredModelIds.has(modelId))) throw new Error("Only empty fixed pricing groups can be deleted.")
  }
  const released = new Set(group.memberModelIds)
  const now = new Date().toISOString()
  const writes: ModelPricingGroup[] = []
  for (const fixed of groups) {
    if (fixed.kind !== "fixed") continue
    const excludedModelIds = fixed.excludedModelIds.filter((modelId) => !released.has(modelId))
    if (excludedModelIds.length !== fixed.excludedModelIds.length) writes.push({ ...fixed, excludedModelIds, updatedAt: now })
  }
  await writeGroupChanges(writes, [groupId])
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

export async function savePricingVersion(input: { groupId: string; rates: PricingRates; contextTiers: PricingContextTier[]; serviceTiers?: PricingServiceTier[]; mode: "new" | "replace" }) {
  if (input.mode === "replace") throw new Error("Group pricing replacement is no longer supported. Reprice a local model instead.")
  const group = (await listPricingGroups()).find((entry) => entry.id === input.groupId)
  if (!group) throw new Error("Pricing group not found.")
  const members = await listPricingModels()
  if (group.memberModelIds.some((modelId) => members.some((model) => model.id === modelId && isFixedCatalogModel(model)))) throw new Error("Fixed catalog models keep catalog pricing.")
  validateRates(input.rates)
  const contextTiers = validateTiers(input.contextTiers)
  const versions = await listPricingVersions(group.id)
  const current = activePricingVersion(versions)
  const serviceTiers = validateServiceTiers(input.serviceTiers === undefined ? current?.serviceTiers || [] : input.serviceTiers, input.rates, contextTiers)
  const now = new Date().toISOString()
  const version: ModelPricingVersion = { id: crypto.randomUUID(), groupId: group.id, version: (versions.reduce((max, entry) => Math.max(max, entry.version), 0) || 0) + 1, effectiveAt: now, createdAt: now, updatedAt: now, ...input.rates, contextTiers, serviceTiers }
  await writeVersion(version)
  return { version, job: null as PricingJob | null }
}

export async function getPricingForModelAt(model: { gatewayModelId: string; providerModelId?: string }, at = new Date()) {
  const catalog = await loadPricingCatalog()
  const exact = model.providerModelId ? catalog.modelById.get(model.providerModelId) : catalog.modelByGatewayId.get(model.gatewayModelId)
  if (model.providerModelId && !exact) return undefined
  // Some providers expose the upstream model name without the configured
  // provider prefix (for example `gpt-5.6-luna` while RawRoute stores
  // `codex/gpt-5.6-luna`). Resolve that spelling only when it maps to one
  // configured model; ambiguous suffixes must remain unpriced rather than
  // guessing between providers.
  const suffixMatches = catalog.models.filter((candidate) => candidate.id !== exact?.id && (
    candidate.upstreamModel === model.gatewayModelId || candidate.gatewayModelId.endsWith(`/${model.gatewayModelId}`)
  ))
  const candidates = exact
    ? [exact]
    : suffixMatches.length === 1 ? suffixMatches : []
  for (const target of candidates) {
    const group = catalog.groupByModelId.get(target.id)
    if (!group) continue
    const version = activePricingVersion(catalog.versionsByGroup.get(group.id) || [], at)
    if (version) return { ...version, groupId: group.id, pricingGroupId: group.id, pricingVersionId: version.id }
  }
  return undefined
}

function indexPricingCatalog(groups: ModelPricingGroup[], versions: ModelPricingVersion[], models: Model[], providers: ProviderRows): PricingCatalog {
  const modelById = new Map(models.map((model) => [model.id, model]))
  const modelByGatewayId = new Map(models.map((model) => [model.gatewayModelId, model]))
  const groupByModelId = new Map<string, ModelPricingGroup>()
  for (const group of groups) {
    for (const modelId of group.memberModelIds) groupByModelId.set(modelId, group)
  }
  const versionsByGroup = new Map<string, ModelPricingVersion[]>()
  for (const version of versions) {
    const entries = versionsByGroup.get(version.groupId)
    if (entries) entries.push(version)
    else versionsByGroup.set(version.groupId, [version])
  }
  return { groups, versions, models, providers, modelById, modelByGatewayId, groupByModelId, versionsByGroup }
}

async function loadPricingCatalog() {
  const state = workspaceState()
  if (state.pricingCatalogCache && state.pricingCatalogCache.expiresAt > Date.now()) return state.pricingCatalogCache
  if (!state.pricingCatalogPromise) {
    const promise = (async () => {
      let generation = state.pricingCacheGeneration
      const [initialGroups, versions, models, providers] = await Promise.all([readGroups(), readVersions(), listPricingModels(), listProviders()])
      let groups = initialGroups
      if (!groups.length) {
        groups = await reconcileModelPricingGroups(groups, models, providers)
        generation = state.pricingCacheGeneration
      }
      return { catalog: indexPricingCatalog(groups, versions, models, providers), generation }
    })().then(({ catalog, generation }) => {
      if (generation === state.pricingCacheGeneration) state.pricingCatalogCache = { ...catalog, expiresAt: Date.now() + pricingCatalogTtlMs }
      return catalog
    }).finally(() => {
      if (state.pricingCatalogPromise === promise) state.pricingCatalogPromise = undefined
    })
    state.pricingCatalogPromise = promise
  }
  return state.pricingCatalogPromise
}

export function publicPricingJob(job: PricingJob): PricingJob {
  return { id: job.id, groupId: job.groupId, versionId: job.versionId, ...(job.modelId ? { modelId: job.modelId } : {}), status: job.status, totalEvents: job.totalEvents, processedEvents: job.processedEvents, ...(job.startedAt ? { startedAt: job.startedAt } : {}), ...(job.completedAt ? { completedAt: job.completedAt } : {}), ...(job.error ? { error: job.error } : {}), updatedAt: job.updatedAt }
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
type SupersessionPlan = {
  superseded: StoredPricingJob[]
  continuations: Array<{ job: StoredPricingJob; manifest: RepricingManifest }>
  extraTargets: RepricingTarget[]
}

function validManifestShape(manifest: unknown): manifest is RepricingManifest {
  if (!manifest || typeof manifest !== "object") return false
  const value = manifest as RepricingManifest
  if (!Array.isArray(value.frozenTargets) || !Array.isArray(value.frozenVersions) || typeof value.frozenCutoff !== "string" || !Number.isFinite(Date.parse(value.frozenCutoff))) return false
  if (!value.frozenTargets.every(target => typeof target.eventId === "string" && !!target.eventId && typeof target.modelId === "string" && !!target.modelId)) return false
  if (!value.frozenVersions.every(version => typeof version.modelId === "string" && !!version.modelId && typeof version.versionId === "string" && !!version.versionId)) return false
  if (new Set(value.frozenTargets.map(target => target.eventId)).size !== value.frozenTargets.length || new Set(value.frozenVersions.map(version => version.modelId)).size !== value.frozenVersions.length) return false
  return value.frozenTargets.every(target => value.frozenVersions.some(version => version.modelId === target.modelId))
}

/** Plan the atomic handoff of active repricing jobs for one model. The newest
 * committed request wins that model; other models in a mixed legacy manifest
 * continue from the old checkpoint with only their unprocessed targets. A
 * continuation keeps the old job's queue timestamp so unaffected jobs keep
 * their relative position; an ambiguous tie fails closed. */
function planRepricingSupersession(modelId: string, newJob: { id: string; cutoff: string }, entries: RepricingJobEntry[]): SupersessionPlan {
  const updatedAt = new Date().toISOString()
  const superseded: StoredPricingJob[] = []
  const continuations: SupersessionPlan["continuations"] = []
  const extraTargets: RepricingTarget[] = []
  for (const { job, manifest } of entries) {
    if (job.id === newJob.id || !isActiveRepricingJob(job)) continue
    if (!manifest) {
      // Without the manifest there is no proof of which frozen targets this
      // job owns, so it cannot be superseded or handed off safely.
      if (job.modelId !== undefined && job.modelId !== modelId) continue
      throw new Error("Cannot safely supersede a repricing job without its manifest.")
    }
    if (!validManifestShape(manifest)) {
      if (job.modelId !== undefined && job.modelId !== modelId) continue
      throw new Error("Cannot safely supersede a repricing job with an invalid manifest.")
    }
    const coversModel = manifest.frozenVersions.some(version => version.modelId === modelId) || manifest.frozenTargets.some(target => target.modelId === modelId)
    if (!coversModel) {
      if (job.modelId === modelId) throw new Error("Cannot safely supersede a repricing job whose manifest does not cover its model.")
      continue
    }
    const checkpoint = job.repricingCheckpoint ?? 0
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > manifest.frozenTargets.length) throw new Error("Cannot safely supersede a repricing job with an invalid checkpoint.")
    if (manifest.kind !== "model" && manifest.kind !== "migrated") throw new Error("Cannot safely supersede an unknown repricing job type.")
    if (manifest.kind === "model" && manifest.frozenTargets.some(target => target.modelId !== modelId)) throw new Error("Cannot safely supersede a mixed model repricing job.")
    for (const target of manifest.frozenTargets) if (target.modelId === modelId) extraTargets.push({ eventId: target.eventId, modelId, ...(manifest.kind === "migrated" || target.migrationProven ? { migrationProven: true } : {}) })
    const remainingTargets = manifest.frozenTargets.slice(checkpoint).filter(target => target.modelId !== modelId)
    // A running job's updatedAt is its latest progress write, not its original
    // queue position. A continuation cannot safely inherit that timestamp, so
    // an affected model must wait for the mixed job to finish rather than risk
    // handing old-version work to a position after newer requests.
    if (remainingTargets.length && job.status === "running") throw new Error("This model shares a running repricing job with other models. Wait for it to finish, then retry.")
    superseded.push({ ...job, status: "superseded", completedAt: updatedAt, updatedAt })
    if (!remainingTargets.length) continue
    if (manifest.kind !== "migrated" || !job.groupId || !job.versionId) throw new Error("Cannot safely hand off unaffected repricing targets.")
    const remainingVersions = manifest.frozenVersions.filter(version => remainingTargets.some(target => target.modelId === version.modelId))
    if (remainingVersions.length !== new Set(remainingTargets.map(target => target.modelId)).size) throw new Error("Cannot safely hand off repricing targets without their pricing versions.")
    if (typeof job.updatedAt !== "string" || !job.updatedAt) throw new Error("Cannot safely hand off repricing targets without their queue position.")
    continuations.push({
      job: { id: crypto.randomUUID(), groupId: job.groupId, versionId: job.versionId, ...(remainingVersions.length === 1 ? { modelId: remainingVersions[0]!.modelId } : {}), status: "queued", totalEvents: remainingTargets.length, processedEvents: 0, repricingCheckpoint: 0, updatedAt: job.updatedAt },
      manifest: { kind: "migrated", frozenCutoff: manifest.frozenCutoff, frozenTargets: remainingTargets, frozenVersions: remainingVersions },
    })
  }
  // A continuation reuses its predecessor's timestamp, which is exact while
  // that timestamp is unique among the jobs that stay active. With a tie the
  // replacement id cannot reproduce the predecessor's tie order, so refuse
  // the handoff instead of silently reordering overlapping work.
  const supersededIds = new Set(superseded.map(job => job.id))
  const remainingActive = entries.filter(entry => isActiveRepricingJob(entry.job) && entry.job.id !== newJob.id && !supersededIds.has(entry.job.id))
  const continuationTimestamps = new Set<string>()
  for (const continuation of continuations) {
    const timestamp = continuation.job.updatedAt
    if (remainingActive.some(entry => entry.job.updatedAt === timestamp) || continuationTimestamps.has(timestamp) || timestamp === newJob.cutoff) throw new Error("Cannot preserve repricing queue order for unaffected targets.")
    continuationTimestamps.add(timestamp)
  }
  return { superseded, continuations, extraTargets }
}

function mergeRepricingTargets(prepared: RepricingTarget[], extra: RepricingTarget[]) {
  const byEvent = new Map(prepared.map(target => [target.eventId, target]))
  for (const target of extra) {
    const existing = byEvent.get(target.eventId)
    if (existing) { if (target.migrationProven && !existing.migrationProven) byEvent.set(target.eventId, { ...existing, migrationProven: true }) }
    else byEvent.set(target.eventId, target)
  }
  return [...byEvent.values()]
}

/** Stage a model reprice request and atomically supersede active work for that
 * model in memory. Other-model legacy targets continue as a new job. The model
 * and version are revalidated synchronously immediately before the handoff, so
 * an awaited read cannot leave a stale request to commit later. */
export function stageSupersedingRepricingJobInMemory(modelId: string, versionId: string, prepared: Awaited<ReturnType<typeof prepareRepricingTargets>>, pendingVersions: ModelOwnedPricingVersion[] = []) {
  const state = workspaceState()
  if (!memoryModelExists(modelId)) throw new Error("Local model not found.")
  if (![...state.modelVersions.values()].some(version => version.modelId === modelId && version.id === versionId)
    && !pendingVersions.some(version => version.modelId === modelId && version.id === versionId)) throw new Error("Model pricing version not found.")
  const entries = [...state.jobs.values()].filter(isActiveRepricingJob).map(job => ({ job, manifest: state.manifests.get(job.id) }))
  const plan = planRepricingSupersession(modelId, prepared, entries)
  for (const job of plan.superseded) state.jobs.set(job.id, job)
  for (const continuation of plan.continuations) { state.jobs.set(continuation.job.id, continuation.job); state.manifests.set(continuation.job.id, continuation.manifest) }
  stageRepricingJob(modelId, versionId, { ...prepared, targets: mergeRepricingTargets(prepared.targets, plan.extraTargets) })
}

/** Same handoff, in the caller's commit transaction. The new request, the old
 * job's terminal status and any continuation commit together or not at all. */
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
  const plan = planRepricingSupersession(modelId, prepared, entries)
  for (const job of plan.superseded) transaction.set(jobsRef().doc(job.id), job)
  for (const continuation of plan.continuations) { transaction.create(jobsRef().doc(continuation.job.id), continuation.job); transaction.create(manifestsRef().doc(continuation.job.id), continuation.manifest) }
  stageRepricingJob(modelId, versionId, { ...prepared, targets: mergeRepricingTargets(prepared.targets, plan.extraTargets) }, transaction)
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
  const ownership = isMemory() ? new Set<string>() : new Set((await ownershipRef().where("modelId", "==", modelId).get()).docs.map(doc => doc.id))
  const targets: RepricingTarget[] = (await listUsageEvents(undefined, cutoff)).filter(event => (event.providerModelId === modelId || event.pricingModelId === modelId || ownership.has(event.id)) && event.sharedUsage?.role !== "consumer").map(event => ({ eventId: event.id, modelId, ...(ownership.has(event.id) ? { migrationProven: true } : {}) }))
  return { targets, cutoff, id: crypto.randomUUID() }
}

export function stageRepricingJob(modelId: string, versionId: string, prepared: Awaited<ReturnType<typeof prepareRepricingTargets>>, transaction?: Transaction) {
  const { targets, cutoff, id } = prepared
  const job: StoredPricingJob = { id, modelId, groupId: "", versionId, status: "queued", totalEvents: targets.length, processedEvents: 0, repricingCheckpoint: 0, updatedAt: cutoff }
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
    if (manifest.kind === "model" && (versions.length !== 1 || job.modelId !== versions[0]?.modelId || job.versionId !== versions[0]?.versionId || targets.some(target => target.modelId !== job!.modelId))) throw new Error("Invalid model repricing job manifest.")
    if (manifest.kind !== "model" && manifest.kind !== "migrated") throw new Error("Unknown repricing job type.")
    if (manifest.kind === "migrated" && (!job.groupId || !job.versionId)) throw new Error("Invalid migrated repricing job.")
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
      await repriceExactUsageEvent({ ...target, versionId: versionsByModel.get(target.modelId)!, migrationProven: manifest.kind === "migrated" || target.migrationProven === true, fence: { jobId: job.id, index } })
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
