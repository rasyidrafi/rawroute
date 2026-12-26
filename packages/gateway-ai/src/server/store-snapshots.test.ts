import { expect, test } from "bun:test"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { getProviderApiKey, listAllProviderApiKeys, listModels, listProviderApiKeys, listProviderModels, upsertModel, upsertProvider, upsertProviderApiKey } from "./store"

test("provider groups follow the current SQLite snapshot and isolate returned arrays", async () => {
  const { STORAGE_BACKEND, SQLITE_PATH } = process.env
  await closeLocalDatabase()
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.SQLITE_PATH = ":memory:"
  try {
    await runInWorkspace({ id: "provider-snapshots" }, async () => {
      const make = (prefix: string) => upsertProvider({ name: prefix, prefix, baseUrl: "https://example.com/v1", protocol: "openai-chat", authType: "bearer", enabled: true })
      const a = await make("alpha")
      const b = await make("beta")
      for (const provider of [a, b]) {
        for (const name of ["first", "second"]) {
          await upsertModel(provider.id, { name, gatewayModelId: `${provider.prefix}/${name}`, upstreamModel: name })
        }
      }
      const low = await upsertProviderApiKey(a.id, { name: "low", key: "fixture-low", priority: 1 })
      const high = await upsertProviderApiKey(a.id, { name: "high", key: "fixture-high", priority: 2 })
      await listAllProviderApiKeys()
      await listModels()
      ;(await listProviderModels(a.id)).pop()
      ;(await listProviderApiKeys(a.id)).reverse()
      expect((await listProviderModels(a.id)).map(row => row.gatewayModelId).sort()).toEqual(["alpha/first", "alpha/second"])
      expect((await listProviderApiKeys(a.id)).map(row => row.id)).toEqual([high.id, low.id])
      expect(await getProviderApiKey(b.id, high.id)).toBeUndefined()
      expect(await listProviderApiKeys(b.id)).toEqual([])
      await upsertProvider({ originalId: a.id, prefix: "renamed" })
      await upsertProviderApiKey(a.id, { originalId: low.id, priority: 3 })
      await listAllProviderApiKeys()
      await listModels()
      expect((await listProviderModels(a.id)).map(row => row.gatewayModelId).sort()).toEqual(["renamed/first", "renamed/second"])
      expect((await listProviderModels(b.id)).map(row => row.gatewayModelId).sort()).toEqual(["beta/first", "beta/second"])
      expect((await listProviderApiKeys(a.id)).map(row => row.id)).toEqual([low.id, high.id])
    })
  } finally {
    await closeLocalDatabase()
    if (STORAGE_BACKEND === undefined) delete process.env.STORAGE_BACKEND
    else process.env.STORAGE_BACKEND = STORAGE_BACKEND
    if (SQLITE_PATH === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = SQLITE_PATH
  }
})
