import type { Provider } from "../contracts/domain"
import type { CatalogAction } from "./catalog-plan"
import { getModelsDevCanonicalModels, getModelsDevProviders } from "./models-dev"
import { applyCatalog } from "./store"

export async function catalogProviders() {
  try { return await getModelsDevProviders() } catch { return [] }
}

export async function applyProviderCatalog(provider: Provider, action: CatalogAction) {
  if (action.action === "unlink" || action.action === "toggle" || action.action === "settings") return applyCatalog(provider.id, action, [])
  const providerId = action.action === "preview" || action.action === "link" ? action.providerId : provider.catalogLink?.providerId
  if (!providerId) throw new Error("Provider has no linked catalog.")
  const updating = action.action !== "preview"
  const entries = (await getModelsDevCanonicalModels(updating ? providerId : undefined)).filter(model => model.provider === providerId)
  if (!entries.length) throw new Error("Catalog provider not found.")
  const resolvedAction: CatalogAction = action.action === "sync"
    ? { action: "sync", providerId, autoEnable: provider.catalogLink!.autoEnable, autoDelete: provider.catalogLink!.autoDelete ?? false }
    : action
  return applyCatalog(provider.id, resolvedAction, entries)
}
