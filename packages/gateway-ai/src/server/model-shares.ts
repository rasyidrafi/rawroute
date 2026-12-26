import { configuredModelTierLookup, configuredModelTiers } from "./model-pricing"
import { createHash } from "node:crypto"

import { getSqliteDatabase, type SqliteDatabase, type Transaction } from "@rawroute/platform/server/database"
import { listModels, listProviders, memoryModelConfiguration, modelInTransaction } from "./store"
import { collectionPrefix, isMemoryBackend } from "@rawroute/platform/server/storage-config"
import type { Model, ModelShare, Provider, SharedModelView } from "../contracts/domain"
import { currentWorkspaceId, runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { getWorkspace, listWorkspaces } from "@rawroute/platform/server/runtime"
import { appendMemoryAudit } from "@rawroute/platform/server/audit"
import { attachWorkspaceActivity } from "@rawroute/platform/server/workspace-activity"
import { isLiveTarget, modelUnavailable } from "../contracts/catalog"
import { getBudgetWindow } from "./analytics"

let localDatabase: SqliteDatabase | undefined
declare global { var __rawrouteModelShares: Map<string, ModelShare> | undefined }

function db() { return localDatabase ||= getSqliteDatabase() }
function prefix() { return collectionPrefix() }
function sharesRef() { return db().collection(`${prefix()}_model_shares`) }
function memoryShares() { return globalThis.__rawrouteModelShares ||= new Map<string, ModelShare>() }

export function memoryModelHasActiveShare(modelId: string) {
  const workspaceId = currentWorkspaceId()
  return [...memoryShares().values()].some(share => share.ownerWorkspaceId === workspaceId && share.sourceModelId === modelId && share.status === "active")
}

export async function modelHasActiveShareInTransaction(transaction: Transaction, modelId: string) {
  const snapshot = await transaction.get(sharesRef().where("ownerWorkspaceId", "==", currentWorkspaceId()).where("sourceModelId", "==", modelId))
  return snapshot.docs.some(doc => doc.data()?.status === "active")
}
function shareId(ownerWorkspaceId: string, sourceModelId: string, recipientWorkspaceId: string) {
  return `share-${createHash("sha256").update(`${ownerWorkspaceId}:${sourceModelId}:${recipientWorkspaceId}`).digest("hex").slice(0, 24)}`
}

let sharesCache: { value: ModelShare[]; expiresAt: number } | undefined
let sharesInflight: Promise<ModelShare[]> | undefined
let sharesGeneration = 0

function invalidateSharesCache() {
  sharesGeneration++
  sharesCache = undefined
  sharesInflight = undefined
}

async function loadShares() {
  if (isMemoryBackend()) return [...memoryShares().values()]
  const snapshot = await sharesRef().get()
  return snapshot.docs.map((document) => {
    const share = { ...document.data(), id: document.id } as ModelShare
    if (typeof share.onlyDuringUnlimited !== "boolean") throw new Error("Model sharing requires the offline model-share-conditions migration.")
    return share
  })
}

async function readShares() {
  if (sharesCache && sharesCache.expiresAt > Date.now()) return sharesCache.value
  if (sharesInflight) return sharesInflight
  const generation = sharesGeneration
  const promise = loadShares().then((value) => {
    if (generation === sharesGeneration) sharesCache = { value, expiresAt: Date.now() + 60_000 }
    return value
  }).finally(() => {
    if (sharesInflight === promise) sharesInflight = undefined
  })
  sharesInflight = promise
  return promise
}

async function readShare(id: string) {
  if (isMemoryBackend()) return memoryShares().get(id)
  const snapshot = await sharesRef().doc(id).get()
  if (!snapshot.exists) return undefined
  const share = { ...snapshot.data(), id: snapshot.id } as ModelShare
  if (typeof share.onlyDuringUnlimited !== "boolean") throw new Error("Model sharing requires the offline model-share-conditions migration.")
  return share
}

async function writeShares(shares: ModelShare[]) {
  if (!shares.length) return
  if (isMemoryBackend()) {
    for (const share of shares) {
      const model = memoryModelConfiguration(share.sourceProviderId, share.sourceModelId)
      if (share.status === "active" && model?.gatewayModelId !== share.sourceGatewayModelId) throw new Error("Model changed while updating sharing. Try again.")
    }
    for (const share of shares) memoryShares().set(share.id, share)
    appendMemoryAudit({ resource: "model-sharing", action: "config.update", workspaceId: currentWorkspaceId(), result: "success" })
    invalidateSharesCache()
    return
  }
  await db().runTransaction(async transaction => {
    const models = await Promise.all(shares.map(share => share.status === "active" ? modelInTransaction(transaction, share.sourceProviderId, share.sourceModelId) : undefined))
    shares.forEach((share, index) => {
      if (share.status === "active" && models[index]?.gatewayModelId !== share.sourceGatewayModelId) throw new Error("Model changed while updating sharing. Try again.")
      const { id, ...data } = share
      transaction.set(sharesRef().doc(id), data)
    })
  }, invalidateSharesCache)
}

function eligibleSource(model: Model | undefined, provider: Provider | undefined) {
  if (!model || !provider || !model.enabled || modelUnavailable(model) || isLiveTarget(provider, model) || provider.enabled === false) return undefined
  return { model, provider }
}

async function activeSource(share: ModelShare, includeTiers=true) {
  const owner = await getWorkspace(share.ownerWorkspaceId)
  if (!owner || owner.status !== "active") return undefined
  return runInWorkspace(owner, async () => {
    const [models, providers] = await Promise.all([listModels(), listProviders()])
    const entry = models.find((model) => model.id === share.sourceModelId)
    const source = eligibleSource(entry, entry && providers.find((provider) => provider.id === entry.providerId))
    if (!source) return undefined
    const paused = share.onlyDuringUnlimited && !(await getBudgetWindow()).bypassLimits
    return { owner, ...source, paused, configuredTiers:includeTiers ? await configuredModelTiers(source.model.id) : undefined }
  })
}

function viewFor(share: ModelShare, source: Awaited<ReturnType<typeof activeSource>>) : SharedModelView {
  const ownerName = source?.owner.name || share.ownerWorkspaceId
  const gatewayModelId = source?.model.gatewayModelId || share.sourceGatewayModelId
  return {
    id: share.id,
    ownerWorkspaceId: share.ownerWorkspaceId,
    ownerWorkspaceName: ownerName,
    sourceProviderId: share.sourceProviderId,
    sourceModelId: share.sourceModelId,
    sourceGatewayModelId: gatewayModelId,
    configuredTiers:source?.configuredTiers, defaultEffort:source?.model.requestDefaults?.reasoning?.effort, defaultTier:source?.model.requestDefaults?.serviceTier,
    sourceModelName: source?.model.name || gatewayModelId,
    providerName: source?.provider.name || "Unavailable provider",
    providerProtocol: source?.provider.protocol,
    qualifiedModelId: `${share.ownerWorkspaceId}/${gatewayModelId}`,
    status: share.status === "active" && source ? source.paused ? "paused" : "active" : share.status === "revoked" ? "revoked" : "unavailable",
  }
}

function firstById<T extends { id: string }>(rows: T[]) {
  const index = new Map<string, T>()
  for (const row of rows) if (!index.has(row.id)) index.set(row.id, row)
  return index
}

export async function listSharedModelsForRecipient(recipientWorkspaceId = currentWorkspaceId()) {
  const shares = (await readShares()).filter((share) => share.recipientWorkspaceId === recipientWorkspaceId)
  const byOwner = Map.groupBy(shares.filter(share => share.status === "active"), share => share.ownerWorkspaceId)
  const sources = new Map<ModelShare, Awaited<ReturnType<typeof activeSource>>>()
  await Promise.all(Array.from(byOwner, async ([ownerId, grants]) => {
    // A single grant needs no catalog indexes.
    if (grants.length === 1) {
      sources.set(grants[0], await activeSource(grants[0]))
      return
    }
    const owner = await getWorkspace(ownerId)
    if (owner?.status !== "active") return
    await runInWorkspace(owner, async () => {
      const [models, providers] = await Promise.all([listModels(), listProviders()])
      const modelsById = firstById(models)
      const providersById = firstById(providers)
      const eligible: { share: ModelShare; model: Model; provider: Provider }[] = []
      for (const share of grants) {
        const model = modelsById.get(share.sourceModelId)
        const source = eligibleSource(model, model && providersById.get(model.providerId))
        if (source) eligible.push({ share, ...source })
      }
      if (!eligible.length) return
      const [tiers, window] = await Promise.all([
        configuredModelTierLookup(),
        eligible.some(({ share }) => share.onlyDuringUnlimited) ? getBudgetWindow() : undefined,
      ])
      for (const { share, model, provider } of eligible) {
        const paused = share.onlyDuringUnlimited && !window?.bypassLimits
        sources.set(share, { owner, model, provider, paused, configuredTiers: tiers(model.id) })
      }
    })
  }))
  const views = shares.map(share => viewFor(share, sources.get(share)))
  return views.sort((left, right) => left.ownerWorkspaceName.localeCompare(right.ownerWorkspaceName) || left.sourceModelName.localeCompare(right.sourceModelName))
}

/** Provider detail needs only active recipient names, not a full share view per model. */
export async function activeShareRecipients(modelIds: Set<string>) {
  const owner = currentWorkspaceId()
  const recipients = new Map<string, string[]>()
  let names: Map<string, string> | undefined
  for (const share of await readShares()) {
    if (share.ownerWorkspaceId !== owner || share.status !== "active" || !modelIds.has(share.sourceModelId)) continue
    if (!names) {
      names = new Map()
      for (const workspace of await listWorkspaces()) names.set(workspace.id, workspace.name)
    }
    const name = names.get(share.recipientWorkspaceId) || share.recipientWorkspaceId
    const group = recipients.get(share.sourceModelId)
    if (group) group.push(name)
    else recipients.set(share.sourceModelId, [name])
  }
  for (const group of recipients.values()) group.sort((a, b) => a.localeCompare(b))
  return recipients
}

export async function listModelSharesForSourceModel(sourceModelId: string, ownerWorkspaceId = currentWorkspaceId()) {
  const shares = (await readShares()).filter((share) => share.ownerWorkspaceId === ownerWorkspaceId && share.sourceModelId === sourceModelId)
  if (!shares.length) return []
  const workspaces = new Map((await listWorkspaces()).map((workspace) => [workspace.id, workspace]))
  return shares.map((share) => ({ ...share, recipientWorkspaceName: workspaces.get(share.recipientWorkspaceId)?.name || share.recipientWorkspaceId }))
    .sort((left, right) => left.recipientWorkspaceName.localeCompare(right.recipientWorkspaceName))
}

export async function listShareTargets(sourceModelId: string) {
  const ownerWorkspaceId = currentWorkspaceId()
  const [workspaces, shares] = await Promise.all([listWorkspaces(), listModelSharesForSourceModel(sourceModelId, ownerWorkspaceId)])
  const byRecipient = new Map(shares.map(share => [share.recipientWorkspaceId, share]))
  return workspaces.filter((workspace) => workspace.status === "active" && workspace.id !== ownerWorkspaceId)
    .map((workspace) => ({ id: workspace.id, name: workspace.name, shared: byRecipient.get(workspace.id)?.status === "active", onlyDuringUnlimited: byRecipient.get(workspace.id)?.onlyDuringUnlimited === true }))
}

export async function setModelShareTargets(sourceModelId: string, recipientWorkspaceIds: string[], unlimitedOnlyWorkspaceIds: string[] = []) {
  const ownerWorkspaceId = currentWorkspaceId()
  const [models, providers, workspaces, current] = await Promise.all([listModels(), listProviders(), listWorkspaces(), listModelSharesForSourceModel(sourceModelId, ownerWorkspaceId)])
  const model = models.find((entry) => entry.id === sourceModelId)
  const provider = model ? providers.find((entry) => entry.id === model.providerId) : undefined
  if (!model || !provider) throw new Error("Model not found.")
  const activeWorkspaceIds = new Set(workspaces.filter((workspace) => workspace.status === "active").map((workspace) => workspace.id))
  const recipients = [...new Set(recipientWorkspaceIds.filter((id): id is string => typeof id === "string"))]
  if (recipients.some((id) => id === ownerWorkspaceId)) throw new Error("A model cannot be shared with its own workspace.")
  if (recipients.some((id) => !activeWorkspaceIds.has(id))) throw new Error("One or more target workspaces are unavailable.")
  const selected = new Set(recipients)
  const conditional = new Set(unlimitedOnlyWorkspaceIds)
  if ([...conditional].some(id => typeof id !== "string" || !selected.has(id))) throw new Error("Unlimited Mode conditions must refer to selected workspaces.")
  const now = new Date().toISOString()
  const currentByRecipient = new Map(current.map((share) => [share.recipientWorkspaceId, share]))
  if ((!model.enabled || modelUnavailable(model) || isLiveTarget(provider, model) || !provider.enabled) && recipients.some(id => {
    const existing = currentByRecipient.get(id)
    return existing?.status !== "active" || Boolean(existing.onlyDuringUnlimited) !== conditional.has(id)
  })) throw new Error("Only available enabled models on enabled providers can be shared.")
  const writes: ModelShare[] = []
  for (const recipientWorkspaceId of new Set([...currentByRecipient.keys(), ...selected])) {
    if (!activeWorkspaceIds.has(recipientWorkspaceId)) continue
    // A recipient deletion must drain this owner-side write too. Attach before
    // queuing persistence, so a stale active-workspace snapshot cannot recreate
    // a grant after the recipient's cleanup has completed.
    attachWorkspaceActivity(recipientWorkspaceId)
    const existing = currentByRecipient.get(recipientWorkspaceId)
    const status = selected.has(recipientWorkspaceId) ? "active" as const : "revoked" as const
    const onlyDuringUnlimited = conditional.has(recipientWorkspaceId)
    if (existing?.status === status && existing.onlyDuringUnlimited === onlyDuringUnlimited && existing.sourceGatewayModelId === model.gatewayModelId && existing.sourceProviderId === provider.id) continue
    writes.push({
      id: existing?.id || shareId(ownerWorkspaceId, model.id, recipientWorkspaceId),
      ownerWorkspaceId,
      recipientWorkspaceId,
      sourceProviderId: provider.id,
      sourceModelId: model.id,
      sourceGatewayModelId: model.gatewayModelId,
      status,
      onlyDuringUnlimited,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    })
  }
  await writeShares(writes)
  return listModelSharesForSourceModel(sourceModelId, ownerWorkspaceId)
}

export async function getSharedModelForRecipient(shareIdValue: string, recipientWorkspaceId = currentWorkspaceId()) {
  const share = await readShare(shareIdValue)
  if (!share || share.recipientWorkspaceId !== recipientWorkspaceId) return undefined
  return viewFor(share, share.status === "active" ? await activeSource(share) : undefined)
}

export async function resolveSharedModelForRecipient(shareIdValue: string, recipientWorkspaceId = currentWorkspaceId()) {
  const share = await readShare(shareIdValue)
  if (!share || share.recipientWorkspaceId !== recipientWorkspaceId || share.status !== "active") return undefined
  const source = await activeSource(share,false)
  if (!source || source.paused) return undefined
  return { share, ...source }
}

export function resetModelSharesForTests() { memoryShares().clear(); invalidateSharesCache() }

export async function cleanupWorkspaceModelShares(workspaceId: string) {
  const shares = (await readShares()).filter(share => share.ownerWorkspaceId === workspaceId || share.recipientWorkspaceId === workspaceId)
  if (isMemoryBackend()) {
    for (const share of shares) memoryShares().delete(share.id)
  } else {
    const batch = db().batch()
    for (const share of shares) batch.delete(sharesRef().doc(share.id))
    await batch.commit()
  }
  invalidateSharesCache()
}
