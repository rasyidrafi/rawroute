import { createHash } from "node:crypto"
import { getSqliteDatabase, type SqliteDatabase, type Transaction } from "@rawroute/platform/server/database"

import { findModelsDevCanonicalModels } from "./models-dev"
import { listModels, listProviderModels, listProviders, modelExistsInTransaction } from "./store"
import type { CanonicalModelSummary, Model, ModelOwnedPricingVersion, ModelPricingGroup, ModelPricingVersion, PricingCanonicalSource, PricingJob, PricingRates, PricingContextTier, PricingServiceTier } from "../contracts/domain"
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
    state = { groups: new Map(), versions: new Map(), modelVersions: new Map(), jobs: new Map(), manifests: new Map(), runningJobs: new Set(), workerGeneration: 0, pricingCacheGeneration: 0, pricingAdminGeneration: 0, pricingJobsGeneration: 0 }
    states.set(workspaceId, state)
  }
  return state
}

const pricingCatalogTtlMs = 60_000
const pricingAdminTtlMs = 5_000
const pricingJobsTtlMs = 2_000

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
    const current = latestModelSchedule(schedules.get(id) || [])
    return current ? [[id, { inputMicrosPerMillion: current.inputMicrosPerMillion, outputMicrosPerMillion: current.outputMicrosPerMillion }]] : []
  }))
}

export type ModelPricingInput = { modelId: string; rates: PricingRates; contextTiers: PricingContextTier[]; serviceTiers: PricingServiceTier[] }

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
  return { id: crypto.randomUUID(), modelId: input.modelId, version: versions.reduce((max, entry) => Math.max(max, entry.version), 0) + 1, effectiveAt: now, createdAt: now, updatedAt: now, ...input.rates, contextTiers, serviceTiers } satisfies ModelOwnedPricingVersion
}

function sameModelSchedule(left: ModelOwnedPricingVersion, right: ModelOwnedPricingVersion) {
  const schedule = (version: ModelOwnedPricingVersion) => ({ inputMicrosPerMillion: version.inputMicrosPerMillion, outputMicrosPerMillion: version.outputMicrosPerMillion, cacheReadMicrosPerMillion: version.cacheReadMicrosPerMillion, cacheCreationMicrosPerMillion: version.cacheCreationMicrosPerMillion, contextTiers: version.contextTiers, serviceTiers: version.serviceTiers })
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
  const all = [...workspaceState().modelVersions.values()]
  return inputs.flatMap(input => {
    const versions = all.filter(version => version.modelId === input.modelId)
    const next = createModelPricingVersion(input, versions)
    const current = latestModelSchedule(versions)
    return current && sameModelSchedule(current, next) ? [] : [next]
  })
}

export function commitMemoryModelPricing(versions: ModelOwnedPricingVersion[]) {
  for (const version of versions) workspaceState().modelVersions.set(version.id, version)
}

export async function saveChangedModelPricingInTransaction(transaction: Transaction, input: ModelPricingInput, stagedModelId?: string) {
  const snapshot = await transaction.get(modelVersionsRef().where("modelId", "==", input.modelId))
  const versions = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as ModelOwnedPricingVersion))
  const candidate = createModelPricingVersion(input, versions)
  const current = latestModelSchedule(versions)
  if (current && sameModelSchedule(current, candidate)) return undefined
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

export async function configuredModelTiers(modelId:string) {
  return activePricingVersion((await loadModelSchedules()).get(modelId) || [])?.serviceTiers?.map(t=>t.serviceTier) || []
}

export async function getModelOwnedPricingAt(model: { gatewayModelId: string; providerModelId?: string }, at = new Date()) {
  const models = await listPricingModels()
  const exact = model.providerModelId ? models.find(candidate => candidate.id === model.providerModelId) : models.find(candidate => candidate.gatewayModelId === model.gatewayModelId)
  if (model.providerModelId && !exact) return undefined
  const matches = exact ? [] : models.filter(candidate => candidate.upstreamModel === model.gatewayModelId || candidate.gatewayModelId.endsWith(`/${model.gatewayModelId}`))
  const target = exact || (matches.length === 1 ? matches[0] : undefined)
  if (!target) return undefined
  const versions = (await loadModelSchedules()).get(target.id) || []
  return versions.filter(version => Date.parse(version.effectiveAt) <= at.getTime()).sort((a, b) => b.effectiveAt.localeCompare(a.effectiveAt) || b.version - a.version)[0]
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

async function writeJob(job: StoredPricingJob) {
  if (isMemory()) workspaceState().jobs.set(job.id, job)
  else await jobsRef().doc(job.id).set(job)
  invalidatePricingJobs()
}

async function updatePricingJob(jobId: string, update: Partial<StoredPricingJob>, knownCurrent?: StoredPricingJob) {
  const current = knownCurrent?.id === jobId ? knownCurrent : await getStoredPricingJob(jobId)
  if (!current) return
  const next = { ...current, ...update, updatedAt: new Date().toISOString() }
  await writeJob(next)
  return next
}

export async function createModelRepricingJob(modelId: string, versionId: string) {
  if (!modelId || !versionId) throw new Error("Model and pricing version are required.")
  if (!(await listModels()).some(model => model.id === modelId)) throw new Error("Local model not found.")
  if (!(await listModelPricingVersions(modelId)).some(version => version.id === versionId)) throw new Error("Model pricing version not found.")
  const prepared = await prepareRepricingTargets(modelId)
  if (isMemory()) stageRepricingJob(modelId, versionId, prepared)
  else await db().runTransaction(async tx => { stageRepricingJob(modelId, versionId, prepared, tx) })
  repricingCommitted()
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
      await jobs.reduce<Promise<void>>((previous, job) => previous.then(() => runPricingJob(job.id)), Promise.resolve())
      if (generation !== state.workerGeneration) await processPending()
    }
    await processPending()
  } finally { state.runningJobs.delete("worker") }
}

async function runPricingJob(jobId: string) {
  let job = await getStoredPricingJob(jobId)
  if (!job || (job.status !== "queued" && job.status !== "running")) return
  try {
    const manifest = isMemory() ? workspaceState().manifests.get(jobId) : (await manifestsRef().doc(jobId).get()).data() as RepricingManifest | undefined
    const targets = manifest?.frozenTargets
    const versions = manifest?.frozenVersions
    if (!Array.isArray(targets) || !Array.isArray(versions) || typeof manifest?.frozenCutoff !== "string" || !Number.isFinite(Date.parse(manifest.frozenCutoff))) throw new Error("Repricing job manifest missing.")
    if (!targets.every(target => typeof target.eventId === "string" && !!target.eventId && typeof target.modelId === "string" && !!target.modelId) || !versions.every(version => typeof version.modelId === "string" && !!version.modelId && typeof version.versionId === "string" && !!version.versionId) || new Set(targets.map(target => target.eventId)).size !== targets.length || new Set(versions.map(version => version.modelId)).size !== versions.length || targets.some(target => !versions.some(version => version.modelId === target.modelId))) throw new Error("Invalid repricing job manifest.")
    if (manifest.kind === "model" && (versions.length !== 1 || job.modelId !== versions[0]?.modelId || job.versionId !== versions[0]?.versionId || targets.some(target => target.modelId !== job!.modelId))) throw new Error("Invalid model repricing job manifest.")
    if (manifest.kind !== "model" && manifest.kind !== "migrated") throw new Error("Unknown repricing job type.")
    if (manifest.kind === "migrated" && (!job.groupId || !job.versionId)) throw new Error("Invalid migrated repricing job.")
    const checkpoint = job.repricingCheckpoint ?? 0
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > targets.length) throw new Error("Invalid repricing checkpoint.")
    job = (await updatePricingJob(job.id, { status: "running", totalEvents: targets.length, processedEvents: checkpoint, startedAt: job.startedAt || new Date().toISOString() }, job))!
    const { repriceExactUsageEvent } = await import("./analytics")
    const versionsByModel = new Map(versions.map(version => [version.modelId, version.versionId]))
    for (let index = checkpoint; index < targets.length; index++) {
      const target = targets[index]!
      await repriceExactUsageEvent({ ...target, versionId: versionsByModel.get(target.modelId)!, migrationProven: manifest.kind === "migrated" || target.migrationProven === true })
      job = (await updatePricingJob(job.id, { repricingCheckpoint: index + 1, processedEvents: index + 1 }, job))!
    }
    await updatePricingJob(job.id, { status: "completed", completedAt: new Date().toISOString() }, job)
  } catch (error) {
    await updatePricingJob(jobId, { status: "failed", error: error instanceof Error ? error.message : "Unable to reprice usage.", completedAt: new Date().toISOString() })
  }
}

export function resetModelPricingForTests() {
  workspaceStates().clear()
}
