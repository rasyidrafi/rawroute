import { expect, test } from "bun:test"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { cleanupWorkspacePricing, getModelOwnedPricingAt, saveModelPricingVersion } from "./model-pricing"
import { deleteModel, upsertModel, upsertProvider } from "./store"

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
      await saveModelPricingVersion({ modelId: first.id, rates, contextTiers: [], serviceTiers: [] })
      const lookup = async (gatewayModelId: string, providerModelId?: string) => (await getModelOwnedPricingAt({ gatewayModelId, providerModelId }))?.modelId
      expect(await lookup("owner/shared")).toBe(first.id)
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
