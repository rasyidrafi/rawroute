import { jsonError } from "@rawroute/observability/contracts/http"
import { applyProviderCatalog, catalogProviders } from "../../../../../../catalog-sync"
import type { CatalogAction } from "../../../../../../catalog-plan"
import { clearModelsDevCanonicalCache } from "../../../../../../models-dev"
import { getProvider } from "../../../../../../store"

export async function GET(_request: Request, params: { providerId: string }) {
  const provider = await getProvider(params.providerId)
  if (!provider || provider.prefix === "codex") return jsonError("Provider not found.", 404)
  return Response.json({ providers: await catalogProviders(), link: provider.catalogLink ?? null })
}

export async function POST(request: Request, params: { providerId: string }) {
  const provider = await getProvider(params.providerId)
  if (!provider || provider.prefix === "codex") return jsonError("Provider not found.", 404)
  const body: unknown = await request.json().catch(() => null)
  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Catalog action is required.")
    const value = body as Record<string, unknown>
    let action: CatalogAction
    if ((value.action === "preview" || value.action === "link") && typeof value.providerId === "string" && value.providerId.trim() && typeof value.autoEnable === "boolean" && (value.autoDelete === undefined || typeof value.autoDelete === "boolean") && Object.keys(value).every(key => ["action", "providerId", "autoEnable", "autoDelete"].includes(key))) {
      action = { action: value.action, providerId: value.providerId.trim(), autoEnable: value.autoEnable, autoDelete: value.autoDelete === true }
    } else if (value.action === "settings" && typeof value.autoEnable === "boolean" && typeof value.autoDelete === "boolean" && Object.keys(value).every(key => ["action", "autoEnable", "autoDelete"].includes(key))) {
      if (!provider.catalogLink) throw new Error("Provider has no linked catalog.")
      action = { action: "settings", autoEnable: value.autoEnable, autoDelete: value.autoDelete }
    } else if (value.action === "toggle" && Array.isArray(value.ids) && value.ids.length && value.ids.every(id => typeof id === "string" && id) && typeof value.enabled === "boolean") {
      action = { action: "toggle", ids: value.ids, enabled: value.enabled }
    } else if (value.action === "sync" && Object.keys(value).length === 1) {
      if (!provider.catalogLink) throw new Error("Provider has no linked catalog.")
      clearModelsDevCanonicalCache()
      action = { action: "sync", providerId: provider.catalogLink.providerId, autoEnable: provider.catalogLink.autoEnable, autoDelete: provider.catalogLink.autoDelete ?? false }
    } else if (value.action === "prune" && Object.keys(value).length === 1) {
      if (!provider.catalogLink) throw new Error("Provider has no linked catalog.")
      clearModelsDevCanonicalCache()
      action = { action: "prune" }
    } else if (value.action === "unlink" && Object.keys(value).length === 1) {
      action = { action: "unlink" }
    } else if (value.action === "reset" && typeof value.modelId === "string" && value.modelId.trim() && Object.keys(value).every(key => ["action", "modelId"].includes(key))) {
      action = { action: "reset", modelId: value.modelId.trim() }
    } else throw new Error("Invalid catalog action.")
    return Response.json(await applyProviderCatalog(provider, action))
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to update catalog.", 400)
  }
}
