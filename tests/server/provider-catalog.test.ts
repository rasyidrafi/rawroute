import "../../apps/console/src/server/composition"
import { afterEach, expect, test } from "bun:test"
import { closeLocalDatabase, getDatabase } from "@rawroute/platform/server/database"
import { createWorkspace, identity, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, applyCatalog, deleteModel, getProvider, listAliases, listCombos, listProviderModels, upsertAlias, upsertCombo, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { buildModelsDevCanonicalModels } from "../../packages/gateway-ai/src/server/models-dev"
import { saveModelEditor } from "../../packages/gateway-ai/src/server/model-configurations"

const original = { ...process.env }
afterEach(async () => {
  await closeLocalDatabase()
  process.env.STORAGE_BACKEND = original.STORAGE_BACKEND ?? "memory"
  if (original.SQLITE_PATH === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = original.SQLITE_PATH
})

for (const backend of ["memory", "sqlite"]) test(backend + ": linked catalog persists local edits, disabled rows and gateway IDs", async () => {
  process.env.STORAGE_BACKEND = backend
  process.env.SQLITE_PATH = ":memory:"
  _resetMemoryBackend()
  identity.reset()
  await identity.readMeta()
  await resetWorkspacesForTests()
  const owner = await createWorkspace("Catalog owner")
  const entries = buildModelsDevCanonicalModels({ vendor: { models: { one: { name: "One", cost: { text: { input: { price: 2 }, output: { price: 3 } } } }, two: { name: "Two" } } } })
  await runInWorkspace(owner, async () => {
    const { id } = await upsertProvider({ prefix: "local", name: "Local", baseUrl: "https://example.test", protocol: "openai-chat" })
    const link = { action: "link", providerId: "vendor", autoEnable: true } as const
    const sync = { ...link, action: "sync" } as const
    expect((await applyCatalog(id, { ...link, action: "preview" }, entries)).added).toBe(2)
    expect(await listProviderModels(id)).toHaveLength(0)
    const subscriberPerk = { dailyTokens: 10_000_000, endsAt: "2099-12-18T00:00:00.000Z" }
    await applyCatalog(id, link, entries.slice(0, 1).map(entry => ({ ...entry, subscriberPerk })))
    const [one] = await listProviderModels(id)
    expect(one.linked?.catalogId).toBe("vendor/one")
    expect(one.linked?.subscriberPerk).toEqual(subscriberPerk)
    expect((await getProvider(id))?.catalogLink?.lastSyncedAt).toBeTruthy()
    await expect(deleteModel(id, one.id)).rejects.toThrow("disable")
    await saveModelEditor(id, one.id, { name: "Override", upstreamModel: "alternate" }, { protocolOverride: "openai-responses" })
    await applyCatalog(id, { action: "toggle", ids: [one.id], enabled: false }, [])
    await upsertModel(id, { name: "Manual", gatewayModelId: "local/manual", upstreamModel: "two", enabled: false })
    expect((await applyCatalog(id, sync, entries)).conflicts).toBe(1)
    expect(await listProviderModels(id)).toHaveLength(2)
    expect((await listProviderModels(id)).find(model => model.id === one.id)?.linked?.subscriberPerk).toBeUndefined()
    expect(await listProviderModels(id)).toContainEqual(expect.objectContaining({ id: one.id, name: "Override", enabled: false, protocolOverride: "openai-responses", upstreamModel: "alternate" }))
    expect((await getProvider(id))?.enabledModelCount).toBe(0)
    await applyCatalog(id, { action: "reset", modelId: one.id }, entries)
    await applyCatalog(id, sync, entries.slice(1))
    const unlisted = (await listProviderModels(id)).find(model => model.id === one.id)!
    expect(unlisted.linked?.listed).toBe(false)
    await deleteModel(id, one.id)
    expect((await listProviderModels(id)).some(model => model.id === one.id)).toBe(false)
    expect((await getProvider(id))?.modelCount).toBe(1)
    await applyCatalog(id, sync, entries)
    const restored = (await listProviderModels(id)).find(model => model.linked?.catalogId === "vendor/one")!
    await expect(deleteModel(id, restored.id)).rejects.toThrow("disable")
    await applyCatalog(id, { action: "toggle", ids: [restored.id], enabled: false }, [])
    await applyCatalog(id, { action: "unlink" }, [])
    expect((await getProvider(id))?.catalogLink).toBeUndefined()
    expect(await listProviderModels(id)).toContainEqual(expect.objectContaining({ id: restored.id, name: "One", enabled: false, source: "custom" }))
    await deleteModel(id, restored.id)
    await expect(applyCatalog(id, sync, entries)).rejects.toThrow("changed")
  })
})

for (const backend of ["memory", "sqlite"]) test(backend + ": catalog settings drive auto-delete on sync and manual prune", async () => {
  process.env.STORAGE_BACKEND = backend
  process.env.SQLITE_PATH = ":memory:"
  _resetMemoryBackend()
  identity.reset()
  await identity.readMeta()
  await resetWorkspacesForTests()
  const owner = await createWorkspace("Catalog cleanup owner")
  const entries = buildModelsDevCanonicalModels({ vendor: { models: {
    keep: { name: "Keep" },
    drop: { name: "Drop" },
    aliased: { name: "Aliased" },
    enabledGone: { name: "Enabled gone" },
  } } })
  await runInWorkspace(owner, async () => {
    const { id } = await upsertProvider({ prefix: "local", name: "Local", baseUrl: "https://example.test", protocol: "openai-chat" })
    await applyCatalog(id, { action: "link", providerId: "vendor", autoEnable: false, autoDelete: false }, entries)
    await applyCatalog(id, { action: "settings", autoEnable: true, autoDelete: true }, [])
    expect((await getProvider(id))?.catalogLink).toMatchObject({ autoEnable: true, autoDelete: true })
    const linked = await listProviderModels(id)
    const byCatalogId = (catalogId: string) => linked.find(model => model.linked?.catalogId === catalogId)!
    const keep = byCatalogId("vendor/keep")
    const drop = byCatalogId("vendor/drop")
    const aliased = byCatalogId("vendor/aliased")
    const enabledGone = byCatalogId("vendor/enabledGone")
    await applyCatalog(id, { action: "toggle", ids: [aliased.id, enabledGone.id], enabled: true }, [])
    await upsertAlias({ alias: "aliased-route", name: "Aliased route", targetModelId: aliased.gatewayModelId })
    const remaining = entries.filter(entry => entry.id === "vendor/keep")
    const synced = await applyCatalog(id, { action: "sync", providerId: "vendor", autoEnable: true, autoDelete: true }, remaining)
    expect(synced.deleted).toBe(1)
    const afterSync = await listProviderModels(id)
    expect(afterSync.some(model => model.id === drop.id)).toBe(false)
    expect(afterSync.find(model => model.id === aliased.id)).toMatchObject({ enabled: true, linked: { listed: false } })
    const { DELETE } = await import("../../packages/gateway-ai/src/server/routes/api/admin/providers/by-provider/models/by-model/index")
    const response = await DELETE(new Request("http://localhost"), { providerId: id, modelId: encodeURIComponent(aliased.id) })
    expect(response.status).toBe(409)
    expect((await listProviderModels(id)).find(model => model.id === aliased.id)).toMatchObject({ linked: { listed: false } })
    expect(afterSync.find(model => model.id === enabledGone.id)).toMatchObject({ enabled: true, linked: { listed: false } })
    expect((await getProvider(id))?.modelCount).toBe(3)
    await applyCatalog(id, { action: "settings", autoEnable: true, autoDelete: false }, [])
    await applyCatalog(id, { action: "toggle", ids: [aliased.id, enabledGone.id], enabled: false }, [])
    const syncedWithoutDelete = await applyCatalog(id, { action: "sync", providerId: "vendor", autoEnable: true, autoDelete: false }, remaining)
    expect(syncedWithoutDelete.deleted).toBe(0)
    expect(await listProviderModels(id)).toHaveLength(3)
    const pruned = await applyCatalog(id, { action: "prune" }, remaining)
    expect(pruned.deleted).toBe(1)
    const afterPrune = await listProviderModels(id)
    expect(afterPrune.map(model => model.id).sort()).toEqual([keep.id, aliased.id].sort())
    expect(afterPrune.find(model => model.id === aliased.id)).toMatchObject({ enabled: false, linked: { listed: false } })
    expect((await getProvider(id))?.modelCount).toBe(2)
    await upsertCombo({ combo: "fallback", name: "Fallback", members: [{ modelId: aliased.gatewayModelId }] })
    await upsertProvider({ originalId: id, prefix: "renamed" })
    const renamed = (await listProviderModels(id)).find(model => model.id === aliased.id)!
    expect((await listAliases())[0]!.targetModelId).toBe(renamed.gatewayModelId)
    expect((await listCombos())[0]!.members[0]!.modelId).toBe(renamed.gatewayModelId)
  })
})

for (const backend of ["memory", "sqlite"]) test(backend + ": linked discount expires without a sync", async () => {
  const { getModelOwnedPricingAt } = await import("../../packages/gateway-ai/src/server/model-pricing")
  process.env.STORAGE_BACKEND = backend
  process.env.SQLITE_PATH = ":memory:"
  _resetMemoryBackend()
  identity.reset()
  await identity.readMeta()
  await resetWorkspacesForTests()
  const owner = await createWorkspace("Promo owner")
  const end = Date.now() + 60_000
  const entries = buildModelsDevCanonicalModels({ bynara: { models: { sol: {
    cost: { text: { input: { price: 1, cache: { read: 0.1 } }, output: { price: 3 } } },
    x_promotion: { ends_at: new Date(end).toISOString(), list: { input: 2, output: 5, cache_read: 0.2 }, discount_percent: { input: 50, output: 40, cache_read: 50 } },
  } } } })
  await runInWorkspace(owner, async () => {
    const { id } = await upsertProvider({ prefix: "promo", name: "Promo", baseUrl: "https://example.test", protocol: "openai-chat" })
    await applyCatalog(id, { action: "link", providerId: "bynara", autoEnable: false }, entries)
    const [model] = await listProviderModels(id)
    expect(model.linked?.promotion?.discounts.output).toBe(40)
    const key = { gatewayModelId: model.gatewayModelId, providerModelId: model.id }
    expect((await getModelOwnedPricingAt(key, new Date(end - 1)))?.inputMicrosPerMillion).toBe(1_000_000)
    expect(await getModelOwnedPricingAt(key, new Date(end))).toMatchObject({
      inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 5_000_000, cacheReadMicrosPerMillion: 200_000,
    })
  })
})

test("SQLite catalog sync saves only changed prices without rewriting unchanged models or IDs", async () => {
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.SQLITE_PATH = ":memory:"
  _resetMemoryBackend()
  identity.reset()
  await identity.readMeta()
  await resetWorkspacesForTests()
  const owner = await createWorkspace("Catalog pricing")
  await runInWorkspace(owner, async () => {
    const { id } = await upsertProvider({ prefix: "local", name: "Local", baseUrl: "https://example.test", protocol: "openai-chat" })
    const link = { action: "link", providerId: "vendor", autoEnable: true } as const
    const sync = { ...link, action: "sync" } as const
    const entries = buildModelsDevCanonicalModels({ vendor: { models: { one: { name: "One" }, two: { name: "Two" } } } })
      .map((entry, i) => ({ ...entry, pricingInput: { pricing: { inputMicrosPerMillion: i + 1 }, contextTiers: [], serviceTiers: [] } }))
    await applyCatalog(id, link, entries)
    const db = getDatabase()
    db.run(`CREATE TEMP TRIGGER reject_rewrite BEFORE INSERT ON rawroute_documents
      WHEN NEW.collection_path LIKE '%/models' OR NEW.collection_path LIKE '%/gatewayIds'
      BEGIN SELECT RAISE(ABORT, 'unexpected catalog rewrite'); END`)
    const prices = () => db.query("SELECT json_extract(data, '$.inputMicrosPerMillion') FROM rawroute_documents WHERE collection_path LIKE '%/modelOwnedPricingVersions' ORDER BY 1").values().flat()
    await applyCatalog(id, sync, entries)
    expect(prices()).toEqual([1, 2])
    entries[0].pricingInput.pricing.inputMicrosPerMillion = 9
    await applyCatalog(id, sync, entries)
    await applyCatalog(id, sync, entries)
    expect(prices()).toEqual([1, 2, 9])
  })
})
