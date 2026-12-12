import "../../apps/console/src/server/composition"
import { afterEach, expect, test } from "bun:test"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { createWorkspace, identity, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, applyCatalog, deleteModel, getProvider, listProviderModels, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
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
    await applyCatalog(id, link, entries.slice(0, 1))
    const [one] = await listProviderModels(id)
    expect(one.linked?.catalogId).toBe("vendor/one")
    expect((await getProvider(id))?.catalogLink?.lastSyncedAt).toBeTruthy()
    await expect(deleteModel(id, one.id)).rejects.toThrow("disable")
    await saveModelEditor(id, one.id, { name: "Override", upstreamModel: "alternate" }, { protocolOverride: "openai-responses" })
    await applyCatalog(id, { action: "toggle", ids: [one.id], enabled: false }, [])
    await upsertModel(id, { name: "Manual", gatewayModelId: "local/manual", upstreamModel: "two", enabled: false })
    expect((await applyCatalog(id, sync, entries)).conflicts).toBe(1)
    expect(await listProviderModels(id)).toHaveLength(2)
    expect(await listProviderModels(id)).toContainEqual(expect.objectContaining({ id: one.id, name: "Override", enabled: false, protocolOverride: "openai-responses", upstreamModel: "alternate" }))
    expect((await getProvider(id))?.enabledModelCount).toBe(0)
    await applyCatalog(id, { action: "reset", modelId: one.id }, entries)
    await applyCatalog(id, { action: "unlink" }, [])
    expect((await getProvider(id))?.catalogLink).toBeUndefined()
    expect(await listProviderModels(id)).toContainEqual(expect.objectContaining({ id: one.id, name: "One", enabled: false, source: "custom" }))
    await deleteModel(id, one.id)
    await expect(applyCatalog(id, sync, entries)).rejects.toThrow("changed")
  })
})
