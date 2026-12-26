import { expect, setSystemTime, test } from "bun:test"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { cleanupWorkspacePricing, commitMemoryModelPricing, configuredModelTiers, getModelOwnedPricingAt, listActiveModelPriceSummaries, modelPricingCommitted, saveModelPricingVersion } from "./model-pricing"
import { deleteModel, upsertModel, upsertProvider } from "./store"

test("warm pricing reads follow effective dates, promotion expiry and committed changes", async () => {
  const id = "pricing-boundaries"
  const modelId = "__proto__"
  const start = "2030-01-01T00:00:00.000Z"
  const endsAt = "2030-02-01T00:00:00.000Z"
  const rates = { inputMicrosPerMillion: 0, outputMicrosPerMillion: 2, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
  const list = { ...rates, inputMicrosPerMillion: 10, outputMicrosPerMillion: 20 }
  const version = { ...rates, id: "v2", modelId, version: 2, createdAt: start, updatedAt: start, effectiveAt: start, promotion: { endsAt, list, discounts: {} }, contextTiers: [], serviceTiers: [{ ...rates, serviceTier: "priority", contextTiers: [] }] }
  try {
    await runInWorkspace({ id }, async () => {
      setSystemTime(new Date("2029-12-31"))
      commitMemoryModelPricing([version, { ...version, id: "v1", version: 1, inputMicrosPerMillion: 1, serviceTiers: [] }])
      modelPricingCommitted()
      const summaries = () => listActiveModelPriceSummaries([modelId, "missing", modelId])
      expect(Object.keys(await summaries())).toEqual([])
      expect(await configuredModelTiers(modelId)).toEqual([])
      setSystemTime(new Date(start))
      expect((await summaries())[modelId]).toEqual({ inputMicrosPerMillion: 0, outputMicrosPerMillion: 2, listInputMicrosPerMillion: 10, listOutputMicrosPerMillion: 20, promotionEndsAt: endsAt })
      expect(await configuredModelTiers(modelId)).toEqual(["priority"])
      setSystemTime(new Date(endsAt))
      expect((await summaries())[modelId]).toEqual({ inputMicrosPerMillion: 10, outputMicrosPerMillion: 20 })
      commitMemoryModelPricing([{ ...version, id: "v3", version: 3, promotion: undefined, serviceTiers: [] }])
      modelPricingCommitted()
      expect(await configuredModelTiers(modelId)).toEqual([])
      expect((await summaries())[modelId]).toEqual({ inputMicrosPerMillion: 0, outputMicrosPerMillion: 2 })
    })
  } finally {
    setSystemTime()
    cleanupWorkspacePricing(id)
  }
})

test("SQLite pricing follows catalog changes even when the pricing history is unchanged", async () => {
  const { STORAGE_BACKEND, SQLITE_PATH } = process.env
  await closeLocalDatabase()
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.SQLITE_PATH = ":memory:"
  try {
    await runInWorkspace({ id: "pricing-catalog" }, async () => {
      const owner = await upsertProvider({ name: "Owner", prefix: "owner", baseUrl: "https://example.com/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true })
      const first = await upsertModel(owner.id, { name: "First", gatewayModelId: "owner/shared", upstreamModel: "shared" })
      const rates = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
      const original = await saveModelPricingVersion({ modelId: first.id, rates, contextTiers: [], serviceTiers: [] })
      const lookup = async (gatewayModelId: string, providerModelId?: string) => (await getModelOwnedPricingAt({ gatewayModelId, providerModelId }))?.modelId
      expect(await lookup("owner/shared")).toBe(first.id)
      const later = new Date(Date.parse(original.effectiveAt) + 1000)
      setSystemTime(later)
      try {
        const updated = await saveModelPricingVersion({ modelId: first.id, rates: { ...rates, inputMicrosPerMillion: 2 }, contextTiers: [], serviceTiers: [] })
        expect((await getModelOwnedPricingAt(first, later))?.id).toBe(updated.id)
        expect((await getModelOwnedPricingAt(first, new Date(original.effectiveAt)))?.id).toBe(original.id)
      } finally {
        setSystemTime()
      }
      expect(await lookup("shared")).toBe(first.id)
      const second = await upsertModel(owner.id, { name: "Second", gatewayModelId: "owner/other", upstreamModel: "shared" })
      expect(await lookup("shared")).toBeUndefined()
      expect(await lookup("owner/shared", second.id)).toBeUndefined()
      await upsertModel(owner.id, { originalId: first.id, gatewayModelId: "owner/renamed" })
      expect(await lookup("owner/shared")).toBeUndefined()
      expect(await lookup("owner/renamed")).toBe(first.id)
      await deleteModel(owner.id, first.id)
      expect(await lookup("owner/renamed", first.id)).toBeUndefined()
      expect(await lookup("owner/renamed")).toBeUndefined()
    })
  } finally {
    cleanupWorkspacePricing("pricing-catalog")
    await closeLocalDatabase()
    if (STORAGE_BACKEND === undefined) delete process.env.STORAGE_BACKEND
    else process.env.STORAGE_BACKEND = STORAGE_BACKEND
    if (SQLITE_PATH === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = SQLITE_PATH
  }
})
