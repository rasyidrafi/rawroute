import { expect, spyOn, test } from "bun:test"
import { configurePlatformServer, createWorkspace, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { resetAnalyticsForTests, setBudgetBypassEnabled } from "./analytics"
import { activeShareRecipients, listSharedModelsForRecipient, resetModelSharesForTests, setModelShareTargets } from "./model-shares"
import { _resetMemoryBackend, upsertModel, upsertProvider } from "./store"
import * as store from "./store"
import * as analytics from "./analytics"

test("recipient lists use each owner's current catalog and unlimited mode", async () => {
  const previous = process.env.STORAGE_BACKEND
  process.env.STORAGE_BACKEND = "memory"
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  try {
    _resetMemoryBackend()
    resetAnalyticsForTests()
    resetModelSharesForTests()
    await resetWorkspacesForTests()
    const recipient = await createWorkspace("Recipient")
    const a = await createWorkspace("Alpha")
    const b = await createWorkspace("Beta")
    for (const owner of [b, a]) {
      await runInWorkspace(owner, async () => {
        const provider = await upsertProvider({ name: owner.name, prefix: "custom", baseUrl: "https://example.test", protocol: "openai-chat", authType: "none", enabled: true })
        for (const name of ["third", "second", "first"]) {
          const model = await upsertModel(provider.id, { name, gatewayModelId: `custom/${name}`, upstreamModel: name, enabled: true })
          await setModelShareTargets(model.id, [recipient.id], name === "first" ? [] : [recipient.id])
        }
      })
    }
    const owned = await runInWorkspace(a, () => store.listModels())
    const modelIds = new Set(owned.map(model => model.id))
    expect((await runInWorkspace(a, () => activeShareRecipients(modelIds))).size).toBe(3)
    expect((await runInWorkspace(b, () => activeShareRecipients(modelIds))).size).toBe(0)
    await runInWorkspace(b, () => setBudgetBypassEnabled(true))
    const models = spyOn(store, "listModels")
    const providers = spyOn(store, "listProviders")
    const budget = spyOn(analytics, "getBudgetWindow")
    try {
      const views = await runInWorkspace(recipient, listSharedModelsForRecipient)
      expect(models).toHaveBeenCalledTimes(2)
      expect(providers).toHaveBeenCalledTimes(2)
      expect(budget).toHaveBeenCalledTimes(2)
      expect(views.map(v => [v.providerName, v.sourceModelName, v.status])).toEqual([
        ["Alpha", "first", "active"], ["Alpha", "second", "paused"], ["Alpha", "third", "paused"],
        ["Beta", "first", "active"], ["Beta", "second", "active"], ["Beta", "third", "active"],
      ])
    } finally {
      models.mockRestore()
      providers.mockRestore()
      budget.mockRestore()
    }
    await runInWorkspace(a, () => setBudgetBypassEnabled(true))
    expect((await runInWorkspace(recipient, listSharedModelsForRecipient)).map(v => v.status)).toEqual(Array(6).fill("active"))
    await runInWorkspace(a, () => setModelShareTargets(owned[0].id, []))
    const names = await runInWorkspace(a, () => activeShareRecipients(modelIds))
    expect(names.has(owned[0].id)).toBe(false)
    expect(names.get(owned[1].id)).toEqual([recipient.name])
  } finally {
    resetModelSharesForTests()
    resetAnalyticsForTests()
    _resetMemoryBackend()
    await resetWorkspacesForTests()
    if (previous === undefined) delete process.env.STORAGE_BACKEND
    else process.env.STORAGE_BACKEND = previous
  }
})
