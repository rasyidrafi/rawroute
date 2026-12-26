import { realtimeCatalog } from "../../../../../codex/realtime-access"
import { ensureCodexProvider } from "../../../../../codex/oauth"
import { codexDiscoveryStatus } from "../../../../../codex/model-discovery"
import { codexRemovalBlockersByModel } from "../../../../../codex/model-removal"
import type { Model } from "../../../../../../contracts/domain"
import { scheduleCodexModelRefresh } from "../../../../../codex/model-refresh"
import { jsonError } from "@rawroute/observability/contracts/http"

import { recordLog } from "../../../../../logging"
import { listActiveModelPriceSummaries } from "../../../../../model-pricing"
import { deleteProvider, getProvider, listProviderApiKeys, listProviderModels } from "../../../../../store"

function modelDetail(value: Model & { unprefixed?: unknown }, removalBlockers?: string[]) {
  if (!removalBlockers && !Object.hasOwn(value, "unprefixed")) return value
  const { unprefixed, ...rest } = value
  void unprefixed
  const detail: Model & { removalBlockers?: string[] } = rest
  if (removalBlockers) detail.removalBlockers = removalBlockers
  return detail
}

function maskApiKey(key: string): string {
  return key ? "__unchanged__" : ""
}

export async function GET(_request: Request, params: { providerId: string }) {
  const { providerId } = params
  const provider = providerId === "codex" ? await ensureCodexProvider() : await getProvider(providerId)
  if (!provider) return jsonError("Provider not found.", 404)
  const resolvedId = provider.id || providerId
  const [storedApiKeys, models] = await Promise.all([
    listProviderApiKeys(resolvedId),
    listProviderModels(resolvedId),
  ])
  const apiKeys = provider.prefix === "codex" ? storedApiKeys.filter((apiKey) => apiKey.credentialKind === "codex-oauth") : storedApiKeys
  const discover = provider.prefix === "codex" && !provider.catalogLink
  if (discover) scheduleCodexModelRefresh()
  const [prices, discovery, blockers] = await Promise.all([
    listActiveModelPriceSummaries(models.map(model => model.id)),
    discover ? codexDiscoveryStatus() : undefined,
    codexRemovalBlockersByModel(models),
  ])
  return Response.json({
    realtimeModels: provider.prefix === "codex" ? realtimeCatalog(provider, models, apiKeys) : undefined,
    discovery,
    provider,
    apiKeys: apiKeys.map((apiKey) => ({ ...apiKey, key: maskApiKey(apiKey.key) })),
    prices,
    models: models.map(model => modelDetail(model, blockers.get(model.id))),
  })
}

export async function DELETE(_request: Request, params: { providerId: string }) {
  const { providerId } = params
  try {
    const provider = await getProvider(providerId)
    if (provider?.prefix === "codex") throw new Error("The Codex provider is fixed and cannot be deleted.")
    await deleteProvider(providerId)
    recordLog("admin.provider.deleted", { providerId }, { level: "info" })
    return Response.json({ ok: true })
  } catch (error) {
    recordLog("admin.provider.delete.failed", { providerId, error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
    return jsonError(error instanceof Error ? error.message : "Unable to delete provider.", 400)
  }
}
