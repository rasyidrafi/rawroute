import { isLiveTarget, modelUnavailable, routingModelCatalog, type RoutingModelOption } from "../contracts/catalog"
import { listSharedModelsForRecipient } from "./model-shares"
import { listAliases, listCombos, listModels, listProviders } from "./store"

async function budgetCatalog(requested?: Set<string>): Promise<RoutingModelOption[]> {
  const [providers, models, aliases, combos] = await Promise.all([
    listProviders(), listModels(), listAliases(), listCombos(),
  ])
  // Grants are not selectable directly. Only resolve owners for referenced shares.
  const selectedCombos = requested ? combos.filter(combo => requested.has(combo.combo)) : combos
  // A combo may route through any alias, including an alias of a shared model.
  const selectedAliases = requested && !selectedCombos.length ? aliases.filter(alias => requested.has(alias.alias)) : aliases
  // Model-only catalogs need neither a target index nor discovery response metadata.
  if (!selectedAliases.length && !selectedCombos.length) {
    const byId = new Map(providers.map(provider => [provider.id, provider]))
    const options: RoutingModelOption[] = []
    for (const model of models) {
      const id = model.gatewayModelId || model.id
      if (requested && !requested.has(id)) continue
      const provider = byId.get(model.providerId)
      const unavailableReason = !model.enabled ? "Model disabled"
        : modelUnavailable(model) ? "Model no longer available in the upstream catalog"
        : !provider?.enabled || isLiveTarget(provider, model) ? "Provider unavailable" : undefined
      options.push({ id, name: model.name || id, provider: provider?.name || "Unknown provider", kind: "model", available: !unavailableReason, unavailableReason, members: [] })
    }
    return options
  }
  const needsShares = selectedAliases.some(alias => alias.sharedModelId) || selectedCombos.some(combo => combo.members.some(member => member.sharedModelId))
  const shares = needsShares ? await listSharedModelsForRecipient() : []
  return routingModelCatalog(providers, models, selectedAliases, selectedCombos, shares)
    .map(({ id, name, provider, kind, available, unavailableReason, members }) => ({ id, name, provider, kind, available, unavailableReason, members }))
}

export async function budgetModelOptions(): Promise<RoutingModelOption[]> {
  return (await budgetCatalog())
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
}

export async function validateBudgetModelIds(modelIds: string[], savedIds: string[]) {
  // Existing unavailable selections remain editable until explicitly removed.
  const pending = new Set(modelIds)
  for (const id of savedIds) pending.delete(id)
  if (!pending.size) return true
  for (const model of await budgetCatalog(pending)) {
    if (model.available) pending.delete(model.id)
  }
  return !pending.size
}
