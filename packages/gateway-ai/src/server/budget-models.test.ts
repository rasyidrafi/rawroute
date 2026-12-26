import { expect, mock, spyOn, test } from "bun:test"
import { routingModelCatalog } from "../contracts/catalog"
import type { Model, ModelAlias, ModelCombo, Provider, SharedModelView } from "../contracts/domain"
import { budgetModelOptions, validateBudgetModelIds } from "./budget-models"
import * as pricing from "./model-pricing"
import * as shares from "./model-shares"
import { GET } from "./routes/api/admin/combos/index"
import * as store from "./store"

function catalog() {
  const base: Provider = {
    id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true,
    baseUrl: "https://example.test", authType: "none", headers: {}, createdAt: "2025-01-01",
    apiKeyCount: 0, enabledApiKeyCount: 0, modelCount: 0, enabledModelCount: 0,
  }
  const providers = [base, { ...base, id: "off", enabled: false }, { ...base, id: "live", prefix: "codex" }]
  const models: Model[] = ["z", "a", "disabled", "off", "missing", "live", "stale"].map(id => ({
    id, name: "Same", gatewayModelId: `p/${id}`, upstreamModel: id === "live" ? "gpt-realtime" : id,
    providerId: ["off", "missing", "live"].includes(id) ? id : "p", enabled: id !== "disabled", createdAt: "2025-01-01",
    ...(id === "stale" ? { source: "discovered" as const, discovery: { stale: true, accountIds: [] } } : {}),
  }))
  const aliases: ModelAlias[] = []
  const combos: ModelCombo[] = []
  const shared = [{ id: "grant", status: "active", ownerWorkspaceName: "Owner" }] as SharedModelView[]
  const sharedRead = spyOn(shares, "listSharedModelsForRecipient").mockResolvedValue(shared)
  const spies = [sharedRead, spyOn(store, "listProviders").mockResolvedValue(providers), spyOn(store, "listModels").mockResolvedValue(models),
    spyOn(store, "listAliases").mockResolvedValue(aliases), spyOn(store, "listCombos").mockResolvedValue(combos)]
  return { providers, models, aliases, combos, shared, sharedRead, restore: () => spies.forEach(spy => spy.mockRestore()) }
}

test("budget options match routing availability and name/ID order without reading unrelated grants", async () => {
  const fixture = catalog()
  try {
    const expected = routingModelCatalog(fixture.providers, fixture.models)
      .map(({ id, name, provider, kind, available, unavailableReason, members }) => ({ id, name, provider, kind, available, unavailableReason, members }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    expect(await budgetModelOptions()).toEqual(expected)
    expect(await validateBudgetModelIds(["p/a", "gone"], ["gone"])).toBe(true)
    expect(await validateBudgetModelIds(["p/live", "gone"], ["gone"])).toBe(false)
    expect(await validateBudgetModelIds(["a"], [])).toBe(false)
    expect(fixture.sharedRead).not.toHaveBeenCalled()
  } finally { fixture.restore() }
})

test("budget selection follows grant changes through aliases and combo members", async () => {
  const fixture = catalog()
  try {
    fixture.aliases.push({ id: "1", name: "Alias", alias: "alias", targetModelId: "remote", sharedModelId: "grant", createdAt: "" })
    fixture.combos.push({ id: "2", name: "Combo", combo: "combo", members: [{ modelId: "alias" }], createdAt: "" })
    expect(await validateBudgetModelIds(["combo"], [])).toBe(true)
    fixture.shared[0].status = "paused"
    expect(await validateBudgetModelIds(["combo"], [])).toBe(false)
    expect(await validateBudgetModelIds(["alias"], [])).toBe(false)
    fixture.aliases.length = 0
    fixture.combos[0].members = [{ modelId: "remote", sharedModelId: "grant" }]
    expect((await budgetModelOptions())[0]).toMatchObject({ id: "combo", available: false, members: ["remote (budget: Owner)"] })
    fixture.shared[0].status = "active"
    expect(await validateBudgetModelIds(["combo"], [])).toBe(true)
  } finally { fixture.restore() }
})

test("combo picker keeps store order and reads tiers only for visible models without mutating the store", async () => {
  const fixture = catalog()
  const tiers = mock((id: string) => [id])
  const lookup = spyOn(pricing, "configuredModelTierLookup").mockResolvedValue(tiers)
  try {
    const result = await (await GET()).json() as { models: Model[]; sharedModels: SharedModelView[] }
    expect(result.models.map(model => model.id)).toEqual(["z", "a", "live", "stale"])
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(tiers.mock.calls).toEqual([["z"], ["a"], ["live"], ["stale"]])
    expect(result.models[0]).toMatchObject({ providerName: "Provider", providerProtocol: "openai-chat", configuredTiers: ["z"] })
    expect(result.sharedModels).toEqual(fixture.shared)
    expect(fixture.models[0].configuredTiers).toBeUndefined()
  } finally { lookup.mockRestore(); fixture.restore() }
})
