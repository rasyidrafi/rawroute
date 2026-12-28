import type { Model, ModelAlias, ModelCombo, Provider, SharedModelView } from "./domain"

/** Partial discovery failures retain known account IDs; confirmed removals do not. */
export function modelUnavailable(model: Pick<Model, "source" | "discovery">) {
  return model.source === "discovered" && model.discovery?.stale === true && model.discovery.accountIds.length === 0
}

// A delisted catalog mapping can still route until its owner removes it.
export function canRemoveManagedModel(model: Pick<Model, "source" | "linked" | "discovery">) {
  return model.source === "linked" ? model.linked?.listed === false : modelUnavailable(model)
}

/** A fixed catalog link locks the catalog identity fields and catalog pricing
 * while the model is still listed. Once a resync confirms the model is gone
 * (stale with no accounts) the link no longer applies: the model becomes a
 * plain editable record that can be edited or deleted. Request defaults are
 * local and stay editable either way. */
export function isFixedCatalogModel(model: Pick<Model, "fixedCatalogLink" | "source" | "discovery"> | null | undefined) {
  return Boolean(model?.fixedCatalogLink?.id) && !modelUnavailable(model!)
}

function enabledProviderIndex(providers: Provider[]) {
  const index = new Map<string, Provider>()
  for (const provider of providers) if (provider.enabled) index.set(provider.id, provider)
  return index
}

function modelGatewayId(model: Model) {
  return model.gatewayModelId || model.id
}

export interface RoutingModelOption {
  id: string
  name: string
  provider: string
  kind: "model" | "alias" | "combo"
  available: boolean
  unavailableReason?: string
  members: string[]
}

export function routingModelCatalog(providers: Provider[], models: Model[], aliases: ModelAlias[] = [], combos: ModelCombo[] = [], sharedModels: SharedModelView[] = []) {
  const providerIndex = new Map<string, Provider>()
  for (const provider of providers) providerIndex.set(provider.id, provider)
  const shares = new Map<string, SharedModelView>()
  for (const share of sharedModels) shares.set(share.id, share)
  const entries: Array<RoutingModelOption & { created: number; owned_by: string; protocol: string }> = []
  // Index only referenced IDs. Both document and gateway IDs resolve to the last matching row.
  const targets = new Map<string, typeof entries[number] | undefined>()
  for (const alias of aliases) targets.set(alias.targetModelId, undefined)
  for (const combo of combos) {
    for (const member of combo.members) if (!member.sharedModelId) targets.set(member.modelId, undefined)
  }
  for (const model of models) {
    const provider = providerIndex.get(model.providerId)
    const id = modelGatewayId(model)
    const stale = model.enabled && modelUnavailable(model)
    const available = Boolean(model.enabled && !stale && provider?.enabled && !isLiveTarget(provider, model))
    const entry: typeof entries[number] = {
      id, name: model.name || id, provider: provider?.name || "Unknown provider", kind: "model", available,
      ...(!available ? { unavailableReason: !model.enabled ? "Model disabled" : stale ? "Model no longer available in the upstream catalog" : "Provider unavailable" } : {}), members: [],
      created: Math.floor(Date.parse(model.createdAt) / 1000), owned_by: provider?.prefix || "rawroute", protocol: (provider?.prefix !== "codex" && model.protocolOverride) || provider?.protocol || "openai-chat",
    }
    entries.push(entry)
    if (targets.size) {
      if (targets.has(id)) targets.set(id, entry)
      if (model.id !== id && targets.has(model.id)) targets.set(model.id, entry)
    }
  }
  const availableAliases = new Set<string>()
  for (const alias of aliases) {
    const target = targets.get(alias.targetModelId)
    const available = alias.sharedModelId ? shares.get(alias.sharedModelId)?.status === "active" : Boolean(target?.available)
    if (combos.length && available) availableAliases.add(alias.alias)
    entries.push({
      id: alias.alias, name: alias.name || alias.alias, provider: "Alias", kind: "alias", available,
      ...(!available ? { unavailableReason: "Target model unavailable" } : {}), members: [alias.targetModelId],
      created: Math.floor(Date.parse(alias.createdAt) / 1000), owned_by: target?.owned_by || "rawroute", protocol: target?.protocol || "openai-chat",
    })
  }
  for (const combo of combos) {
    const available = combo.members.some((member) => member.sharedModelId
      ? shares.get(member.sharedModelId)?.status === "active"
      : targets.get(member.modelId)?.available || availableAliases.has(member.modelId))
    entries.push({
      id: combo.combo, name: combo.name || combo.combo, provider: "Combo", kind: "combo", available,
      ...(!available ? { unavailableReason: "No available members" } : {}),
      members: combo.members.map((member) => {
        const share = member.sharedModelId ? shares.get(member.sharedModelId) : undefined
        return member.sharedModelId ? `${member.modelId} (budget: ${share?.ownerWorkspaceName || "owner workspace"})` : member.modelId
      }),
      created: Math.floor(Date.parse(combo.createdAt) / 1000), owned_by: "rawroute", protocol: "openai-chat",
    })
  }
  return entries
}

export const liveModel = "gpt-live-1.1-codex"
export const liveInputTranscriptionModel = "gpt-4o-mini-transcribe"
export const liveDelegationTool = {
  type: "function",
  name: "delegate_task",
  parameters: {
    type: "object",
    properties: { task: { type: "string" } },
    required: ["task"],
    additionalProperties: false,
  },
} as const
export const standardRealtimeModels: readonly string[] = ["gpt-realtime", "gpt-realtime-mini", "gpt-realtime-1.5", "gpt-realtime-2", "gpt-realtime-2.1", "gpt-realtime-2.1-mini"]
/** Route other model IDs to OpenAI Realtime; the upstream validates availability. */
export function isStandardRealtimeModel(model: string) {
  const id = model.replace(/^codex\//, "")
  return id.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(id) &&
    ![liveModel, "skydive", liveTranscriptionModel, ...audioModels].includes(id)
}
export const realtimeModels: readonly string[] = [liveModel, ...standardRealtimeModels, "skydive"]
export const liveTranscriptionModel = "gpt-live-transcribe"
export const audioModels: readonly string[] = ["codex-transcribe", "codex-speech"]
export const builtInCodexModels = [...realtimeModels, liveTranscriptionModel, ...audioModels]

export function isLiveTarget(provider: Pick<Provider, "prefix"> | undefined, model: Model) {
  return provider?.prefix === "codex" && builtInCodexModels.some(id => model.upstreamModel === id || modelGatewayId(model) === "codex/" + id)
}

// Voice is a transport capability, not a Responses discovery entry.
export function liveProvider(providers: Provider[], models: Model[], model: string = liveModel) {
  if (!builtInCodexModels.includes(model) && !isStandardRealtimeModel(model)) return
  const provider = providers.find(p => p.prefix === "codex" && p.enabled && p.enabledApiKeyCount > 0)
  if (!provider) return
  const configured = models.find(m => m.providerId === provider.id && modelGatewayId(m) === "codex/" + model)
  if (configured && !configured.enabled) return
  return { provider, configured }
}

export function catalogModels(providers: Provider[], models: Model[], aliases: ModelAlias[] = [], combos: ModelCombo[] = [], sharedModels: SharedModelView[] = []) {
  const entries = routingModelCatalog(providers, models, aliases, combos, sharedModels)
    .filter((entry) => entry.available && !builtInCodexModels.some(id => entry.id === "codex/" + id))
    .map(({ id, created, owned_by, protocol }) => ({ id, object: "model" as const, created, owned_by, protocol }))
  for (const id of builtInCodexModels) {
    const live = liveProvider(providers, models, id)
    if (live) entries.push({ id: "codex/" + id, object: "model", created: Math.floor(Date.parse(live.provider.createdAt) / 1000), owned_by: "codex", protocol: audioModels.includes(id) ? "openai-audio" : "openai-realtime" })
  }
  return entries
}

export function catalogLiteLlmModelInfo(providers: Provider[], models: Model[], aliases: ModelAlias[] = []) {
  const enabledProviders = enabledProviderIndex(providers)
  // For sparse aliases, index only requested IDs. For dense aliases, avoid
  // seeding the entire index and treat every missing key as pending instead.
  const pending = aliases.length < models.length / 2 ? null : undefined
  const targets = new Map<string, Model | null | false>()
  if (pending === null) for (const alias of aliases) targets.set(alias.targetModelId, pending)
  const entries: Array<{
    model_name: string
    litellm_params: { model: string }
    model_info: { id: string; db_model: false; mode: "chat" }
  }> = []

  for (const model of models) {
    if (!model.enabled || modelUnavailable(model)) continue
    const provider = enabledProviders.get(model.providerId)
    if (!provider || isLiveTarget(provider, model)) continue
    const gatewayModelId = modelGatewayId(model)
    const chat = provider.protocol === "openai-chat"
    // A non-chat first match still blocks later chat models with that gateway ID.
    if (aliases.length && targets.get(gatewayModelId) === pending) targets.set(gatewayModelId, chat && model)
    if (!chat) continue
    entries.push({
      model_name: gatewayModelId,
      litellm_params: { model: model.upstreamModel },
      model_info: { id: gatewayModelId, db_model: false, mode: "chat" },
    })
  }

  for (const alias of aliases) {
    const target = targets.get(alias.targetModelId)
    if (!target) continue
    entries.push({
      model_name: alias.alias,
      litellm_params: { model: target.upstreamModel },
      model_info: { id: alias.alias, db_model: false, mode: "chat" },
    })
  }
  return entries
}

export type CatalogReviewRow = {
  name: string
  upstreamId: string
  gatewayId?: string
  reason?: string
}

export type CatalogReview = Record<"added" | "matched" | "custom" | "conflicts" | "unlisted", CatalogReviewRow[]>
