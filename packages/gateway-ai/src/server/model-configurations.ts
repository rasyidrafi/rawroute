import { stageAudit, appendMemoryAudit } from "@rawroute/platform/server/audit"
import { getSqliteDatabase } from "@rawroute/platform/server/database"
import { isMemoryBackend } from "@rawroute/platform/server/storage-config"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"

import { cleanReasoningEffort, normalizeModelDefaultPayload } from "../contracts/combo-reasoning"
import { isFixedCatalogModel, modelUnavailable } from "../contracts/catalog"
import { protocolPaths, type Model } from "../contracts/domain"
import type { ModelConfigurationPatch, ModelConfigurationTarget, ModelEditorIdentity, ReviewedModelConfiguration } from "../contracts/model-editor"
import { configuredModelTiers, prepareRepricingTargets, stageSupersedingRepricingJobInMemory, stageSupersedingRepricingJobInTransaction, repricingCommitted, activeMemoryModelPricingId, activeModelPricingIdInTransaction, commitMemoryModelPricing, modelPricingCommitted, prepareMemoryModelPricing, saveChangedModelPricingInTransaction } from "./model-pricing"
import { bumpRoutingRevision, commitMemoryModelConfigurations, invalidateRoutingCaches, memoryModelConfiguration, memoryModelRoutingReferences, memoryProviderConfiguration, modelInTransaction, modelRoutingReferencesInTransaction, prepareMemoryModelIdentity, providerInTransaction, sqliteUpsertModelInTransaction, stageModelConfiguration } from "./store"
import { gatewayModelId } from "./model-identifiers"
import { memoryModelHasActiveShare, modelHasActiveShareInTransaction } from "./model-shares"

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function keys(value: Record<string, unknown>, allowed: string[]) {
  const permitted = new Set(allowed)
  if (Object.keys(value).some(key => !permitted.has(key))) throw new Error("Unexpected model configuration field.")
}

function normalizePatch(patch: ModelConfigurationPatch): ModelConfigurationPatch {
  if (!object(patch)) throw new Error("Model configuration is required.")
  keys(patch, ["catalogReference", "requestDefaults", "pricing", "protocolOverride"])
  const result: ModelConfigurationPatch = {}
  if (patch.protocolOverride !== undefined) {
    if (patch.protocolOverride !== null && (typeof patch.protocolOverride !== "string" || !Object.hasOwn(protocolPaths, patch.protocolOverride))) throw new Error("Invalid upstream protocol.")
    result.protocolOverride = patch.protocolOverride as ModelConfigurationPatch["protocolOverride"]
  }
  if (patch.catalogReference !== undefined) {
    const reference = patch.catalogReference
    if (reference === null) result.catalogReference = null
    else {
      if (!object(reference)) throw new Error("Catalog reference is invalid.")
      keys(reference, ["id", "source", "name", "provider"])
      if (typeof reference.id !== "string" || !reference.id.trim() || !["models.dev", "custom"].includes(reference.source as string) || (reference.name !== undefined && typeof reference.name !== "string") || (reference.provider !== undefined && typeof reference.provider !== "string")) throw new Error("Catalog reference is invalid.")
      result.catalogReference = { id: reference.id.trim(), source: reference.source as "models.dev" | "custom", ...(typeof reference.name === "string" && reference.name.trim() ? { name: reference.name.trim() } : {}), ...(typeof reference.provider === "string" && reference.provider.trim() ? { provider: reference.provider.trim() } : {}) }
    }
  }
  if (patch.requestDefaults !== undefined) {
    const defaults = patch.requestDefaults
    if (defaults === null) result.requestDefaults = null
    else {
      if (!object(defaults)) throw new Error("Request defaults are invalid.")
      keys(defaults, ["reasoning", "payload", "serviceTier"])
      const serviceTier=defaults.serviceTier
      if(serviceTier != null && (typeof serviceTier !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(serviceTier))) throw new Error("Invalid service tier.")
      let reasoning: NonNullable<Model["requestDefaults"]>["reasoning"] | null | undefined
      if (defaults.reasoning === null) reasoning = null
      else if (defaults.reasoning !== undefined) {
        if (!object(defaults.reasoning)) throw new Error("Reasoning defaults are invalid.")
        keys(defaults.reasoning, ["mode", "effort"])
        const mode = defaults.reasoning.mode
        if (mode !== "inherit" && mode !== "override") throw new Error("Reasoning defaults are invalid.")
        const effort = cleanReasoningEffort(defaults.reasoning.effort)
        if (mode === "override" && !effort || mode !== "override" && defaults.reasoning.effort !== undefined) throw new Error("Reasoning defaults are invalid.")
        reasoning = { mode, ...(effort ? { effort } : {}) }
      }
      const payload = defaults.payload === null ? null : normalizeModelDefaultPayload(defaults.payload)
      result.requestDefaults = { ...(serviceTier !== undefined ? {serviceTier}:{}), ...(defaults.reasoning !== undefined ? { reasoning } : {}), ...(defaults.payload !== undefined ? { payload: payload ?? null } : {}) }
    }
  }
  if (patch.pricing !== undefined) {
    if (!object(patch.pricing)) throw new Error("Pricing schedule is invalid.")
    keys(patch.pricing, ["rates", "contextTiers", "serviceTiers"])
    result.pricing = patch.pricing as unknown as ModelConfigurationPatch["pricing"]
  }
  return result
}

/** A fixed catalog link owns the catalog identity and its pricing schedule;
 * only local request defaults remain editable through the editor. */
function assertFixedCatalogPatch(model: Model, patch: ModelConfigurationPatch) {
  if (!isFixedCatalogModel(model)) return
  if (patch.catalogReference !== undefined || patch.pricing !== undefined || patch.protocolOverride !== undefined)
    throw new Error("Catalog and pricing follow the fixed catalog link.")
}

function applyPatch(model: Model, patch: ModelConfigurationPatch): Model {
  assertFixedCatalogPatch(model, patch)
  const next = { ...model }
  // Once discovery confirms the model is gone, its stale fixed link no longer
  // applies: drop it so the record edits (and deletes) like any other model.
  if (model.fixedCatalogLink && modelUnavailable(model)) delete next.fixedCatalogLink
  if (next.linked && patch.pricing) next.linked = { ...next.linked, followPricing: false }
  if (patch.protocolOverride === null) delete next.protocolOverride
  else if (patch.protocolOverride) next.protocolOverride = patch.protocolOverride
  if (patch.catalogReference !== undefined) {
    if (patch.catalogReference === null) delete next.catalogReference
    else next.catalogReference = patch.catalogReference
  }
  if (patch.requestDefaults !== undefined) {
    if (patch.requestDefaults === null) delete next.requestDefaults
    else {
      const defaults = { ...model.requestDefaults }
      if (patch.requestDefaults.reasoning === null) delete defaults.reasoning
      else if (patch.requestDefaults.reasoning !== undefined) defaults.reasoning = patch.requestDefaults.reasoning
      if (patch.requestDefaults.serviceTier === null) delete defaults.serviceTier
      else if(patch.requestDefaults.serviceTier !== undefined) defaults.serviceTier=patch.requestDefaults.serviceTier
      if (patch.requestDefaults.payload === null) delete defaults.payload
      else if (patch.requestDefaults.payload !== undefined) defaults.payload = patch.requestDefaults.payload
      if (Object.keys(defaults).length) next.requestDefaults = defaults
      else delete next.requestDefaults
    }
  }
  return next
}

function normalizeIdentity(identity: ModelEditorIdentity, prefix: string, existing?: Model) {
  if (!object(identity)) throw new Error("Model identity is required.")
  keys(identity, ["name", "upstreamModel", "gatewayModelId", "enabled"])
  if (existing?.source === "discovered" && !modelUnavailable(existing) && Object.keys(identity).some(key => key !== "enabled")) throw new Error("Discovered model identity is managed automatically.")
  const result: Partial<Model> = {}
  for (const field of ["name", "upstreamModel"] as const) {
    const value = identity[field]
    if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new Error("Model fields are incomplete.")
    if (typeof value === "string") result[field] = value.trim()
    if (!existing && value === undefined) throw new Error("Model fields are incomplete.")
  }
  if (identity.gatewayModelId !== undefined) {
    if (typeof identity.gatewayModelId !== "string") throw new Error("Gateway model ID is required.")
    result.gatewayModelId = gatewayModelId(prefix, identity.gatewayModelId)
  } else if (!existing) throw new Error("Gateway model ID is required.")
  if (identity.enabled !== undefined && typeof identity.enabled !== "boolean") throw new Error("Model enabled value must be a boolean.")
  result.enabled = identity.enabled
  return result
}

/** Add or edit identity and configuration in a single commit. */
export async function saveModelEditor(providerId: string, modelId: string | undefined, identity: ModelEditorIdentity, input: ModelConfigurationPatch, repriceFromVersion?: string | null) {
  const workspaceId = currentWorkspaceId()
  if (typeof providerId !== "string" || !providerId || modelId !== undefined && (typeof modelId !== "string" || !modelId)) throw new Error("Model target is invalid.")
  const patch = normalizePatch(input)
  if (repriceFromVersion !== undefined && (!modelId || repriceFromVersion !== null && typeof repriceFromVersion !== "string")) throw new Error("Select a model before repricing.")
  const tier=patch.requestDefaults?.serviceTier
  if (tier && !(patch.pricing?.serviceTiers.map(t=>t.serviceTier) ?? (modelId ? await configuredModelTiers(modelId):[])).includes(tier)) throw new Error("Select a configured service tier.")
  const job = repriceFromVersion !== undefined && modelId ? await prepareRepricingTargets(modelId) : undefined
  const audit = { action: "config.update", resource: "model", result: "success", workspaceId } as const
  if (isMemoryBackend()) {
    const provider = memoryProviderConfiguration(providerId)
    if (!provider) throw new Error("Provider is missing.")
    const existing = modelId ? memoryModelConfiguration(providerId, modelId) : undefined
    if (modelId && !existing) throw new Error("Local model not found.")
    if (provider.prefix === "codex" && patch.protocolOverride) throw new Error("Codex manages its upstream protocol.")
    const normalized = normalizeIdentity(identity, provider.prefix, existing)
    if (existing && normalized.gatewayModelId && normalized.gatewayModelId !== existing.gatewayModelId && (memoryModelRoutingReferences(existing) || memoryModelHasActiveShare(existing.id))) throw new Error("Remove this model from aliases, fallback routes and shared workspaces before changing its gateway ID.")
    const prepared = prepareMemoryModelIdentity(providerId, { ...normalized, originalId: modelId })
    const model = applyPatch(prepared.model, patch)
    const versions = patch.pricing ? prepareMemoryModelPricing([{ modelId: model.id, ...patch.pricing }]) : []
    const activeVersionId = activeMemoryModelPricingId(model.id)
    if (job && activeVersionId !== repriceFromVersion) throw new Error("Pricing changed since this editor opened.")
    const repriceVersionId = versions[0]?.id ?? activeVersionId
    if (job && !repriceVersionId) throw new Error("Add pricing before repricing history.")
    if (job) stageSupersedingRepricingJobInMemory(model.id, repriceVersionId, job, versions)
    prepared.commit(model)
    commitMemoryModelPricing(versions)
    appendMemoryAudit(audit)
    invalidateRoutingCaches()
    modelPricingCommitted()
    if (job) repricingCommitted()
    return model
  }
  return getSqliteDatabase().runTransaction(async transaction => {
    const provider = await providerInTransaction(transaction, providerId)
    if (!provider) throw new Error("Provider is missing.")
    const existing = modelId ? await modelInTransaction(transaction, providerId, modelId) : undefined
    if (modelId && !existing) throw new Error("Local model not found.")
    if (provider.prefix === "codex" && patch.protocolOverride) throw new Error("Codex manages its upstream protocol.")
    const normalized = normalizeIdentity(identity, provider.prefix, existing)
    if (existing && normalized.gatewayModelId && normalized.gatewayModelId !== existing.gatewayModelId && ((await modelRoutingReferencesInTransaction(transaction, existing)) || (await modelHasActiveShareInTransaction(transaction, existing.id)))) throw new Error("Remove this model from aliases, fallback routes and shared workspaces before changing its gateway ID.")
    const saved = await sqliteUpsertModelInTransaction(transaction, providerId, { ...normalized, originalId: modelId })
    const model = applyPatch(saved, patch)
    stageModelConfiguration(transaction, model)
    let activeVersionId: string | null = null
    if (job) {
      activeVersionId = await activeModelPricingIdInTransaction(transaction, model.id)
      if (activeVersionId !== repriceFromVersion) throw new Error("Pricing changed since this editor opened.")
    }
    const version = patch.pricing ? await saveChangedModelPricingInTransaction(transaction, { modelId: model.id, ...patch.pricing }, model.id) : undefined
    if (job) {
      const repriceVersionId = version?.id ?? activeVersionId
      if (!repriceVersionId) throw new Error("Add pricing before repricing history.")
      await stageSupersedingRepricingJobInTransaction(transaction, model.id, repriceVersionId, job)
    }
    stageAudit(transaction, audit)
    return model
  }, () => { invalidateRoutingCaches(); modelPricingCommitted(); if (job) repricingCommitted() })
}

/** Apply one reviewed patch to existing local model documents, atomically. */
export async function saveModelConfigurations(targets: ModelConfigurationTarget[], input: ModelConfigurationPatch) {
  const patch = normalizePatch(input)
  return saveConfigurations(targets, targets?.map(() => patch))
}

export async function saveReviewedModelConfigurations(targets: ReviewedModelConfiguration[]) {
  if (!Array.isArray(targets) || !targets.length) throw new Error("Select at least one model.")
  const patches = targets.map(target => {
    if (!object(target)) throw new Error("Model target is invalid.")
    keys(target, ["providerId", "modelId", "expected", "patch"])
    if (!object(target.expected)) throw new Error("Reviewed state is required.")
    keys(target.expected, ["catalogReference", "pricingVersionId"])
    const reference = target.expected.catalogReference
    if (reference !== null) {
      if (!object(reference)) throw new Error("Reviewed catalog reference is invalid.")
      keys(reference, ["source", "id"])
      if (!['models.dev', 'custom'].includes(reference.source as string) || typeof reference.id !== "string" || !reference.id) throw new Error("Reviewed catalog reference is invalid.")
    }
    if (target.expected.pricingVersionId !== null && (typeof target.expected.pricingVersionId !== "string" || !target.expected.pricingVersionId)) throw new Error("Reviewed pricing version is invalid.")
    return normalizePatch(target.patch)
  })
  return saveConfigurations(targets.map(({ providerId, modelId }) => ({ providerId, modelId })), patches, targets.map(target => target.expected))
}

function checkReviewedState(model: Model, versionId: string | null, expected: ReviewedModelConfiguration["expected"]) {
  const reference = model.catalogReference
  if ((reference?.id ?? null) !== (expected.catalogReference?.id ?? null) || (reference?.source ?? null) !== (expected.catalogReference?.source ?? null) || versionId !== expected.pricingVersionId) throw new Error("Model changed since review. Review the selection again.")
}

async function saveConfigurations(targets: ModelConfigurationTarget[], patches: ModelConfigurationPatch[], expected?: ReviewedModelConfiguration["expected"][]) {
  if (patches.some(patch => patch.protocolOverride !== undefined)) throw new Error("Edit upstream protocol on an individual model.")
  const workspaceId = currentWorkspaceId()
  if (!Array.isArray(targets) || !targets.length) throw new Error("Select at least one model.")
  const seen = new Set<string>()
  for (const target of targets) {
    if (!object(target)) throw new Error("Model target is invalid.")
    keys(target, ["providerId", "modelId"])
    if (typeof target.providerId !== "string" || !target.providerId || typeof target.modelId !== "string" || !target.modelId || seen.has(target.modelId)) throw new Error("Model target is invalid or duplicated.")
    seen.add(target.modelId)
  }
  const audit = { action: "config.update", resource: "model", result: "success", workspaceId } as const
  if (isMemoryBackend()) {
    const models: Model[] = []
    for (const [index, target] of targets.entries()) {
      const model = memoryModelConfiguration(target.providerId, target.modelId)
      if (!model) throw new Error("Local model not found.")
      if (expected) checkReviewedState(model, activeMemoryModelPricingId(model.id), expected[index])
      models.push(applyPatch(model, patches[index]))
    }
    const versions = prepareMemoryModelPricing(models.flatMap((model, index) => patches[index].pricing ? [{ modelId: model.id, ...patches[index].pricing! }] : []))
    commitMemoryModelConfigurations(models)
    commitMemoryModelPricing(versions)
    appendMemoryAudit(audit)
    invalidateRoutingCaches()
    modelPricingCommitted()
    return models
  }
  return getSqliteDatabase().runTransaction(async transaction => {
    const models = await Promise.all(targets.map(async (target, index) => {
      const model = await modelInTransaction(transaction, target.providerId, target.modelId)
      if (!model) throw new Error("Local model not found.")
      if (expected) checkReviewedState(model, await activeModelPricingIdInTransaction(transaction, model.id), expected[index])
      return applyPatch(model, patches[index])
    }))
    await Promise.all(models.map(async (next, index) => {
      stageModelConfiguration(transaction, next)
      if (patches[index].pricing) await saveChangedModelPricingInTransaction(transaction, { modelId: next.id, ...patches[index].pricing! })
    }))
    bumpRoutingRevision(transaction)
    stageAudit(transaction, audit)
    return models
  }, () => { invalidateRoutingCaches(); modelPricingCommitted() })
}
