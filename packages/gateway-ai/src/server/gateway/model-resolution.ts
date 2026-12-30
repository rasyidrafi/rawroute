import { resolveSharedModelForRecipient } from "../model-shares"
import { listAliases, listModels, listProviderApiKeys, listProviders } from "../store"
import type { AuthType, Model, ModelAlias, Protocol, Provider, ProviderApiKey } from "../../contracts/domain"
import { currentWorkspaceId, runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { attachWorkspaceActivity } from "@rawroute/platform/server/workspace-activity"
import { getWorkspace } from "@rawroute/platform/server/runtime"
import { isLiveTarget, liveModel, liveProvider, modelUnavailable } from "../../contracts/catalog"

export interface ResolvedGatewayModel {
  upstreamModel: string
  upstreamProtocol: Protocol
  pricingGatewayModelId: string
  modelName: string
  aliasName?: string
  aliasTransforms?: import("../../contracts/request-transforms").Rule[]
  providerModelId?: string
  providerId?: string
  providerName?: string
  providerPrefix: string
  promptCacheKey: boolean
  stripPromptCacheOptions?: boolean
  reasoningSummaries: boolean
  reasoningEffort?: string
  reasoningPolicy?: boolean
  serviceTierOverride?: string
  customPayload?: Record<string, unknown>
  requestDefaults?: Model["requestDefaults"]
  upstream?: {
    baseUrl: string
    protocol: Protocol
    providerProtocol?: Protocol
    authType: AuthType
    headers: Record<string, string>
    apiKeys: ProviderApiKey[]
    codex: boolean
  }
  shared?: { id: string; ownerWorkspaceId: string; ownerWorkspaceName: string; consumerWorkspaceId: string; consumerWorkspaceName: string; sourceGatewayModelId: string; sourceModelId: string }
}

export class GatewayModelResolutionError extends Error {
  readonly status: 400 | 503
  readonly code: "model_not_found" | "model_resolver_unavailable"

  constructor(message: string, status: 400 | 503, code: GatewayModelResolutionError["code"]) {
    super(message)
    this.name = "GatewayModelResolutionError"
    this.status = status
    this.code = code
  }
}

function modelGatewayId(model: { gatewayModelId?: string; id: string }) {
  return model.gatewayModelId || model.id
}

// The store replaces its workspace-scoped arrays on refresh or invalidation.
// Aliases can refresh independently of the provider and model snapshots.
const aliasIndexes = new WeakMap<ModelAlias[], Map<string, ModelAlias>>()

function findAlias(aliases: ModelAlias[], model: string) {
  if (aliases.length < 16) return aliases.find(entry => entry.alias === model)
  let index = aliasIndexes.get(aliases)
  if (!index) {
    index = new Map<string, ModelAlias>()
    for (const entry of aliases) {
      if (!index.has(entry.alias)) index.set(entry.alias, entry)
    }
    aliasIndexes.set(aliases, index)
  }
  return index.get(model)
}

// Reuse lookups only while both snapshots match; never cache credentials.
interface RoutingIndex {
  providers: Provider[]
  byProvider: Map<string, Provider>
  exact: Map<string, Model>
  shorthand: Map<string, Model | undefined>
}
const routingIndexes = new WeakMap<Model[], RoutingIndex>()

function routingIndex(models: Model[], providers: Provider[]): RoutingIndex {
  const cached = routingIndexes.get(models)
  if (cached?.providers === providers) return cached
  const byProvider = new Map(providers.map((provider) => [provider.id, provider]))
  const exact = new Map<string, Model>()
  const shorthand = new Map<string, Model | undefined>()
  for (const model of models) {
    const provider = byProvider.get(model.providerId)
    if (!provider || provider.enabled === false || !model.enabled || modelUnavailable(model)) continue
    const gatewayId = modelGatewayId(model)
    if (!exact.has(model.id)) exact.set(model.id, model)
    if (!exact.has(gatewayId)) exact.set(gatewayId, model)
    const slash = gatewayId.lastIndexOf("/")
    const suffix = slash < 0 ? undefined : gatewayId.slice(slash + 1)
    // A single model may match both ways. Only distinct matches are ambiguous.
    if (suffix !== undefined) shorthand.set(suffix, shorthand.has(suffix) ? undefined : model)
    const upstream = model.upstreamModel
    if (upstream !== undefined && upstream !== suffix && !upstream.includes("/")) {
      shorthand.set(upstream, shorthand.has(upstream) ? undefined : model)
    }
  }
  const index = { providers, byProvider, exact, shorthand }
  routingIndexes.set(models, index)
  return index
}

function modelNotFound(model: string): never {
  throw new GatewayModelResolutionError(`Model ${model} is not configured or is unavailable.`, 400, "model_not_found")
}

export async function resolveRealtimeModel(model: string = liveModel): Promise<ResolvedGatewayModel> {
  const [providers, models] = await Promise.all([listProviders(), listModels()])
  const live = liveProvider(providers, models, model)
  if (!live) return modelNotFound(model)
  const { provider, configured } = live
  return {
    upstreamModel: model, upstreamProtocol: provider.protocol, pricingGatewayModelId: "codex/" + model,
    modelName: model, providerModelId: configured?.id, providerId: provider.id, providerName: provider.name,
    providerPrefix: provider.prefix, promptCacheKey: false, reasoningSummaries: false,
    upstream: { baseUrl: provider.baseUrl, protocol: provider.protocol, authType: provider.authType,
      headers: provider.headers || {}, apiKeys: await listProviderApiKeys(provider.id), codex: true },
  }
}

async function resolveProvider(provider: Awaited<ReturnType<typeof listProviders>>[number], target: Awaited<ReturnType<typeof listModels>>[number]) {
  if (isLiveTarget(provider, target)) return modelNotFound(modelGatewayId(target))
  const protocol = provider.prefix === "codex" ? provider.protocol : target.protocolOverride ?? provider.protocol
  let apiKeys = await listProviderApiKeys(provider.id)
  if (provider.prefix === "codex" && target.source === "discovered" && target.discovery?.accountIds.length) {
    // Discovery records workspace credential row IDs, not the upstream account IDs.
    const observed = new Set(target.discovery.accountIds)
    apiKeys = apiKeys.filter(credential => observed.has(credential.id))
  }
  return {
    upstreamModel: target.upstreamModel || modelGatewayId(target),
    upstreamProtocol: protocol,
    pricingGatewayModelId: modelGatewayId(target),
    modelName: target.name.trim() || modelGatewayId(target),
    providerModelId: target.id,
    providerId: provider.id,
    providerName: provider.name,
    providerPrefix: provider.prefix,
    promptCacheKey: protocol !== "anthropic-messages" && provider.supportPromptCacheKey === true,
    stripPromptCacheOptions: protocol !== "anthropic-messages" && provider.stripPromptCacheOptions === true,
    reasoningSummaries: protocol === "openai-responses" && provider.reasoningSummaries === true,
    requestDefaults: target.requestDefaults,
    serviceTierOverride:target.requestDefaults?.serviceTier,
    upstream: {
      baseUrl: provider.baseUrl,
      protocol,
      providerProtocol: provider.protocol,
      authType: provider.authType,
      headers: provider.headers || {},
      apiKeys,
      codex: provider.prefix === "codex",
    },
  }
}

export async function resolveGatewayModel(model: string, sharedModelId?: string): Promise<ResolvedGatewayModel> {
  const [aliases, models, providers] = await Promise.all([listAliases(), listModels(), listProviders()])
  const alias = findAlias(aliases, model)
  const shareId = sharedModelId || alias?.sharedModelId
  if (shareId) {
    const consumerWorkspaceId = currentWorkspaceId()
    const [shared, consumerWorkspace] = await Promise.all([resolveSharedModelForRecipient(shareId, consumerWorkspaceId), getWorkspace(consumerWorkspaceId)])
    if (!shared || !consumerWorkspace) throw new GatewayModelResolutionError("Shared model is no longer available.", 400, "model_not_found")
    attachWorkspaceActivity(shared.owner.id)
    return runInWorkspace(shared.owner, async () => {
      const target = shared.model
      const provider = shared.provider
      const resolved = await resolveProvider(provider, target)
      return {
        ...resolved,
        aliasName: alias ? alias.name.trim() || alias.alias : undefined,
        aliasTransforms: alias?.transforms,
        shared: {
          id: shared.share.id,
          ownerWorkspaceId: shared.owner.id,
          ownerWorkspaceName: shared.owner.name,
          consumerWorkspaceId,
          consumerWorkspaceName: consumerWorkspace.name,
          sourceGatewayModelId: modelGatewayId(target),
          sourceModelId: target.id,
        },
      }
    })
  }

  const index = routingIndex(models, providers)
  const target = alias
    ? index.exact.get(alias.targetModelId)
    : index.exact.get(model) ?? index.shorthand.get(model)
  if (!target) return modelNotFound(model)

  const provider = index.byProvider.get(target.providerId)
  if (!provider || provider.enabled === false) return modelNotFound(model)
  return {
    ...await resolveProvider(provider, target),
    aliasName: alias ? alias.name.trim() || alias.alias : undefined,
    aliasTransforms: alias?.transforms,
  }
}
