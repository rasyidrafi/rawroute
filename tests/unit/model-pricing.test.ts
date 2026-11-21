import { beforeEach, describe, expect, jest, spyOn } from "bun:test"
import { testsInWorkspace } from "../helpers/workspace-test"
const test = testsInWorkspace("pricing-tests")

import { createPricingGroup, deletePricingGroup, getModelOwnedPricingAt, getPricingAdminData, getPricingForModelAt, listModelPricingVersions, listPricingGroups, listPricingVersions, modelPricingCommitted, saveModelPricingVersion, saveModelPricingVersionInTransaction, savePricingVersion, syncModelPricingGroups, updatePricingGroup } from "../../packages/gateway-ai/src/server/model-pricing"
import { closeLocalDatabase, getSqliteDatabase, LocalQuery } from "@rawroute/platform/server/database"
import { getBudgetAdmission, getBudgetRows, getDashboardPayload, listUsageEvents, recordUsageEvent, repriceExactUsageEvent, resetAnalyticsForTests, upsertBudget } from "../../packages/gateway-ai/src/server/analytics"
import { _resetMemoryBackend, createApiKey, deleteModel, upsertAlias, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import type { Provider, UsageEvent } from "../../packages/gateway-ai/src/contracts/domain"
import { getBudgetRequestState, recordGatewayUsage } from "../../packages/gateway-ai/src/server/analytics"

beforeEach(() => {
  process.env.STORAGE_BACKEND = "memory"
  _resetMemoryBackend()
  resetAnalyticsForTests()
})

function provider(id: string): Partial<Provider> {
  return { id, name: id, prefix: id, baseUrl: "https://example.com/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true }
}

describe("model pricing catalog", () => {
  test("reconciles the last natural member on rename and deletion without moving prices", async () => {
    const owner = await upsertProvider(provider("cleanup"))
    const renamed = await upsertModel(owner.id, { name: "old", gatewayModelId: "cleanup/old", upstreamModel: "old" })
    const deleted = await upsertModel(owner.id, { name: "deleted", gatewayModelId: "cleanup/deleted", upstreamModel: "deleted" })
    const original = await syncModelPricingGroups()
    const oldGroup = original.find(group => group.memberModelIds.includes(renamed.id))!
    const deletedGroup = original.find(group => group.memberModelIds.includes(deleted.id))!
    const rates = { inputMicrosPerMillion: 10, outputMicrosPerMillion: 20, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
    const owned = await saveModelPricingVersion({ modelId: renamed.id, rates, contextTiers: [], serviceTiers: [] })
    const legacy = await savePricingVersion({ groupId: oldGroup.id, rates, contextTiers: [], mode: "new" })
    await upsertModel(owner.id, { originalId: renamed.id, gatewayModelId: "cleanup/new" })
    await deleteModel(owner.id, deleted.id)
    const groups = await syncModelPricingGroups()
    expect(groups.find(group => group.id === oldGroup.id)).toBeUndefined()
    expect(groups.find(group => group.id === deletedGroup.id)).toBeUndefined()
    expect(groups.filter(group => group.memberModelIds.includes(renamed.id))).toHaveLength(1)
    expect(groups.flatMap(group => group.memberModelIds)).not.toContain(deleted.id)
    expect((await listModelPricingVersions(renamed.id)).map(version => version.id)).toEqual([owned.id])
    expect(await listPricingVersions(oldGroup.id)).toContainEqual(legacy.version)
  })

  test("retains explicit fixed additions, exclusions and labels without the natural key", async () => {
    const owner = await upsertProvider(provider("manual"))
    const natural = await upsertModel(owner.id, { name: "Natural", gatewayModelId: "manual/natural", upstreamModel: "natural" })
    const added = await upsertModel(owner.id, { name: "Added", gatewayModelId: "manual/added", upstreamModel: "added" })
    const groups = await syncModelPricingGroups()
    const target = groups.find(group => group.memberModelIds.includes(natural.id))!
    const source = groups.find(group => group.memberModelIds.includes(added.id))!
    await updatePricingGroup(source.id, [])
    await updatePricingGroup(target.id, [natural.id, added.id], undefined, "My organization")
    await upsertModel(owner.id, { originalId: natural.id, gatewayModelId: "manual/renamed" })
    const refreshed = await syncModelPricingGroups()
    expect(refreshed.find(group => group.id === target.id)).toMatchObject({ name: "My organization", memberModelIds: [added.id], addedModelIds: [added.id] })
    expect(refreshed.filter(group => group.memberModelIds.includes(natural.id))).toHaveLength(1)
    expect(refreshed.filter(group => group.memberModelIds.includes(added.id))).toHaveLength(1)
    await deleteModel(owner.id, added.id)
    expect((await syncModelPricingGroups()).find(group => group.id === target.id)).toMatchObject({ name: "My organization", memberModelIds: [], addedModelIds: [] })
  })
  test("model schedules remain independent through rename and group reconciliation", async () => {
    const a = await upsertProvider(provider("owner-a"))
    const b = await upsertProvider(provider("owner-b"))
    const first = await upsertModel(a.id, { name: "First", gatewayModelId: "owner-a/shared", upstreamModel: "shared" })
    const second = await upsertModel(b.id, { name: "Second", gatewayModelId: "owner-b/shared", upstreamModel: "shared" })
    const rates = { inputMicrosPerMillion: 10, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
    await syncModelPricingGroups()
    await saveModelPricingVersion({ modelId: first.id, rates, contextTiers: [], serviceTiers: [] })
    expect(await getModelOwnedPricingAt({ gatewayModelId: second.gatewayModelId })).toBeUndefined()
    expect(await getModelOwnedPricingAt({ gatewayModelId: "shared" })).toBeUndefined()
    expect(await getModelOwnedPricingAt({ gatewayModelId: first.gatewayModelId, providerModelId: "deleted-document" })).toBeUndefined()
    await saveModelPricingVersion({ modelId: second.id, rates: { ...rates, inputMicrosPerMillion: 20 }, contextTiers: [], serviceTiers: [] })
    await upsertModel(a.id, { originalId: first.id, gatewayModelId: "owner-a/renamed" })
    await syncModelPricingGroups()
    expect((await getModelOwnedPricingAt({ gatewayModelId: "owner-a/renamed" }))?.inputMicrosPerMillion).toBe(10)
    expect((await getModelOwnedPricingAt({ gatewayModelId: "owner-a/renamed", providerModelId: second.id }))?.inputMicrosPerMillion).toBe(20)
    expect((await getModelOwnedPricingAt({ gatewayModelId: "renamed" }))?.modelId).toBe(first.id)
    expect((await listModelPricingVersions(first.id)).length).toBe(1)
  })
  test("concurrent memory schedule saves allocate distinct versions", async () => {
    const owner = await upsertProvider(provider("memory-owner"))
    const model = await upsertModel(owner.id, { name: "Model", gatewayModelId: "memory-owner/model", upstreamModel: "model" })
    const input = { modelId: model.id, rates: { inputMicrosPerMillion: 1, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] }
    const versions = await Promise.all(Array.from({ length: 12 }, () => saveModelPricingVersion(input)))
    expect(versions.map(version => version.version).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1))
  })
  test("SQLite schedule index shares loads and discards a load superseded by a commit", async () => {
    await closeLocalDatabase()
    const previousPath = process.env.SQLITE_PATH
    process.env.STORAGE_BACKEND = "sqlite"
    process.env.SQLITE_PATH = ":memory:"
    const originalGet = LocalQuery.prototype.get
    let scans = 0
    let block = false
    let captured!: () => void
    let release!: () => void
    const capturedPromise = new Promise<void>(resolve => { captured = resolve })
    const releasePromise = new Promise<void>(resolve => { release = resolve })
    const spy = spyOn(LocalQuery.prototype, "get").mockImplementation(async function (this: LocalQuery, client) {
      const result = await originalGet.call(this, client)
      if (!client && "path" in this && typeof this.path === "string" && this.path.endsWith("/modelOwnedPricingVersions")) {
        scans++
        if (block) { block = false; captured(); await releasePromise }
      }
      return result
    })
    try {
      const owner = await upsertProvider(provider("index-owner"))
      const a = await upsertModel(owner.id, { name: "A", gatewayModelId: "index-owner/a", upstreamModel: "a" })
      const b = await upsertModel(owner.id, { name: "B", gatewayModelId: "index-owner/b", upstreamModel: "b" })
      const rates = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
      await saveModelPricingVersion({ modelId: a.id, rates, contextTiers: [], serviceTiers: [] })
      await saveModelPricingVersion({ modelId: b.id, rates, contextTiers: [], serviceTiers: [] })
      const lookup = (model: typeof a) => getModelOwnedPricingAt({ gatewayModelId: model.gatewayModelId, providerModelId: model.id }, new Date("2100-01-01T00:00:00.000Z"))
      await Promise.all([lookup(a), lookup(b)])
      expect(scans).toBe(1)
      await lookup(b)
      expect(scans).toBe(1)
      modelPricingCommitted()
      block = true
      const stale = lookup(a)
      await capturedPromise
      await saveModelPricingVersion({ modelId: a.id, rates: { ...rates, inputMicrosPerMillion: 9 }, contextTiers: [], serviceTiers: [] })
      expect((await lookup(a))?.inputMicrosPerMillion).toBe(9)
      release()
      expect((await stale)?.inputMicrosPerMillion).toBe(9)
      expect((await lookup(b))?.inputMicrosPerMillion).toBe(1)
      expect(scans).toBe(3)
    } finally {
      release()
      spy.mockRestore()
      await closeLocalDatabase()
      process.env.STORAGE_BACKEND = "memory"
      if (previousPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = previousPath
    }
  })
  test("concurrent sqlite schedule saves serialize allocation and support transaction composition", async () => {
    await closeLocalDatabase()
    const previousPath = process.env.SQLITE_PATH
    process.env.STORAGE_BACKEND = "sqlite"
    process.env.SQLITE_PATH = ":memory:"
    try {
      const owner = await upsertProvider(provider("concurrent-owner"))
      const model = await upsertModel(owner.id, { name: "Model", gatewayModelId: "concurrent-owner/model", upstreamModel: "model" })
      const rates = { inputMicrosPerMillion: 10, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
      const input = { modelId: model.id, rates, contextTiers: [], serviceTiers: [] }
      const saved = await Promise.all(Array.from({ length: 12 }, () => saveModelPricingVersion(input)))
      expect(saved.map(version => version.version).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1))
      const composed = await getSqliteDatabase().runTransaction(async transaction => [await saveModelPricingVersionInTransaction(transaction, input), await saveModelPricingVersionInTransaction(transaction, input)], modelPricingCommitted)
      expect(composed.map(version => version.version)).toEqual([13, 14])
      expect((await listModelPricingVersions(model.id)).length).toBe(14)
      await expect(getSqliteDatabase().runTransaction(async transaction => { await saveModelPricingVersionInTransaction(transaction, input); throw new Error("rollback") })).rejects.toThrow("rollback")
      expect((await saveModelPricingVersion(input)).version).toBe(15)
    } finally {
      await closeLocalDatabase()
      process.env.STORAGE_BACKEND = "memory"
      if (previousPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = previousPath
    }
  })
  test("tier pricing works for any model and multiplier versions preserve previous rates", async () => {
    const upstream = await upsertProvider(provider("tier-editor"))
    const model = await upsertModel(upstream.id, { name: "Tier editor", gatewayModelId: "tier-editor/model", upstreamModel: "model" })
    const group = (await syncModelPricingGroups()).find(entry => entry.memberModelIds.includes(model.id))!
    const rates = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
    const first = await savePricingVersion({ groupId: group.id, rates, contextTiers: [{ ...rates, id: "long", thresholdTokens: 100, inputMicrosPerMillion: 3_000_000 }], serviceTiers: [{ ...rates, serviceTier: "fast", source: "custom", multiplier: 6, contextTiers: [] }], mode: "new" })
    expect(first.version.serviceTiers?.[0]).toMatchObject({ inputMicrosPerMillion: 6_000_000, contextTiers: [{ inputMicrosPerMillion: 18_000_000 }] })
    const second = await savePricingVersion({ groupId: group.id, rates: { ...rates, inputMicrosPerMillion: 2_000_000 }, contextTiers: [], mode: "new" })
    expect(second.version.serviceTiers?.[0]).toMatchObject({ source: "custom", multiplier: 6, inputMicrosPerMillion: 12_000_000 })
    expect(first.version.inputMicrosPerMillion).toBe(1_000_000)
    await saveModelPricingVersion({ modelId: model.id, rates: { ...rates, inputMicrosPerMillion: 2_000_000 }, contextTiers: [], serviceTiers: second.version.serviceTiers || [] })
    const key = await createApiKey("Anthropic tier")
    const standard = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { max_tokens: 10 }, 100, "anthropic-messages")
    const fast = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { max_tokens: 10, speed: "fast" }, 100, "anthropic-messages")
    expect(fast.estimatedCostMicros).toBe(standard.estimatedCostMicros! * 6)
    await expect(savePricingVersion({ groupId: group.id, rates, contextTiers: [], serviceTiers: [{ ...rates, serviceTier: "fast", multiplier: -1, contextTiers: [] }], mode: "new" })).rejects.toThrow("multiplier")
  })
  test("reserves and settles requested tier rates when upstream reports Standard", async () => {
    const upstream = await upsertProvider(provider("tiers"))
    const model = await upsertModel(upstream.id, { id: "astra", name: "Astra", gatewayModelId: "tiers/astra", upstreamModel: "astra" })
    const group = (await syncModelPricingGroups()).find(entry => entry.memberModelIds.includes(model.id))!
    const rates = { inputMicrosPerMillion: 10_000_000, outputMicrosPerMillion: 50_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
    await savePricingVersion({ groupId: group.id, rates, contextTiers: [], serviceTiers: [{ serviceTier: "priority", ...rates, inputMicrosPerMillion: 20_000_000, outputMicrosPerMillion: 100_000_000, contextTiers: [] }], mode: "new" })
    await saveModelPricingVersion({ modelId: model.id, rates, contextTiers: [], serviceTiers: [{ serviceTier: "priority", ...rates, inputMicrosPerMillion: 20_000_000, outputMicrosPerMillion: 100_000_000, contextTiers: [] }] })
    const key = await createApiKey("Tier budgets")
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 100_000_000, enabled: true })
    const payload = { messages: [{ role: "user", content: "hello" }], max_tokens: 100 }
    const standard = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, payload, 100)
    const fast = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { ...payload, service_tier: "priority" }, 100)
    expect(fast.admission!.reservationMicros).toBe(standard.admission!.reservationMicros * 2)
    expect(fast.estimatedCostMicros).toBe(standard.estimatedCostMicros! * 2)
    await expect(getBudgetRequestState(key.id, model.gatewayModelId, model.id, { ...payload, service_tier: "ultrafast" })).rejects.toThrow("without configured pricing")
    await recordGatewayUsage({ gatewayKeyId: key.id, gatewayModelId: model.gatewayModelId, providerModelId: model.id, protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, requestedServiceTier: "priority", metrics: { input: 10000, output: 1000, effectiveServiceTier: "default" } })
    expect((await listUsageEvents()).at(-1)).toMatchObject({ requestedServiceTier: "priority", effectiveServiceTier: "default", pricingServiceTier: "priority", costMicros: 300000, pricingConfidence: "assumed" })
    const version = await saveModelPricingVersion({ modelId: model.id, rates, contextTiers: [], serviceTiers: [{ serviceTier: "priority", ...rates, inputMicrosPerMillion: 30_000_000, outputMicrosPerMillion: 150_000_000, contextTiers: [] }] })
    await repriceExactUsageEvent({ eventId: (await listUsageEvents()).at(-1)!.id, modelId: model.id, versionId: version.id })
    expect((await listUsageEvents()).at(-1)).toMatchObject({ requestedServiceTier: "priority", effectiveServiceTier: "default", pricingServiceTier: "priority", costMicros: 450000, pricingConfidence: "assumed" })
  })
  test("repricing a group without a current version still queues historical repricing", async () => {
    const entry = await upsertProvider(provider("cx"))
    await upsertModel(entry.id, { id: "first", name: "First", gatewayModelId: "cx/first", upstreamModel: "first" })
    const group = (await syncModelPricingGroups())[0]!
    await expect(savePricingVersion({ groupId: group.id, mode: "replace", rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [] })).rejects.toThrow("no longer supported")
  })
  test("groups matching model names across provider prefixes", async () => {
    const firstProvider = await upsertProvider(provider("cx"))
    const secondProvider = await upsertProvider(provider("cxb"))
    const first = await upsertModel(firstProvider.id, { id: "sol", name: "First label", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const second = await upsertModel(secondProvider.id, { id: "sol", name: "Second label", gatewayModelId: "cxb/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const nested = await upsertModel(firstProvider.id, { id: "poolside/laguna", name: "Laguna", gatewayModelId: "cx/poolside/laguna", upstreamModel: "laguna" })
    const nestedSibling = await upsertModel(secondProvider.id, { id: "poolside/laguna", name: "Different label", gatewayModelId: "cxb/poolside/laguna", upstreamModel: "laguna" })
    const deeper = await upsertModel(firstProvider.id, { id: "other/poolside/laguna", name: "Laguna", gatewayModelId: "cx/other/poolside/laguna", upstreamModel: "laguna" })
    const groups = await syncModelPricingGroups()
    const group = groups.find((entry) => entry.name === "First label")
    const nestedGroup = groups.find((entry) => entry.name === "Laguna")
    expect(group?.kind).toBe("fixed")
    expect(group?.memberModelIds.sort()).toEqual([first.id, second.id].sort())
    expect(nestedGroup?.memberModelIds.sort()).toEqual([nested.id, nestedSibling.id].sort())
    expect(groups.find((entry) => entry.memberModelIds.includes(deeper.id))).toMatchObject({ name: "Laguna" })
  })

  test("groups usage aliases by pricing group and keeps unmapped models visible", async () => {
    const firstProvider = await upsertProvider(provider("cx"))
    const secondProvider = await upsertProvider(provider("cxb"))
    const first = await upsertModel(firstProvider.id, { id: "shared", name: "First label", gatewayModelId: "cx/shared", upstreamModel: "shared" })
    const second = await upsertModel(secondProvider.id, { id: "shared", name: "Second label", gatewayModelId: "cxb/shared", upstreamModel: "shared" })
    const group = (await syncModelPricingGroups()).find((entry) => entry.memberModelIds.includes(first.id))!
    await updatePricingGroup(group.id, [first.id], undefined, "Shared pricing")
    await upsertAlias({ alias: "shared-alias", name: "Shared alias", targetModelId: first.gatewayModelId })

    const key = await createApiKey("Grouped models")
    const completedAt = new Date().toISOString()
    const event = (id: string, gatewayModelId: string, providerModelId: string, costMicros: number): UsageEvent => ({
      id,
      gatewayKeyId: key.id,
      providerModelId,
      gatewayModelId,
      protocol: "openai-chat",
      startedAt: completedAt,
      completedAt,
      status: 200,
      durationMs: 1,
      inputTokens: 10,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 10,
      costMicros,
      pricingConfidence: "exact",
      usageAvailable: true,
      usageCompleteness: "complete",
    })
    await recordUsageEvent(event("grouped-model", first.gatewayModelId, first.id, 100))
    await recordUsageEvent(event("grouped-alias", "shared-alias", first.id, 100))
    await recordUsageEvent(event("unmapped-model", second.gatewayModelId, second.id, 50))

    const payload = await getDashboardPayload({ preset: "all" })
    expect(payload.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: "Shared pricing", requests: 2, costMicros: 200 }),
      expect.objectContaining({ model: second.name, requests: 1, costMicros: 50 }),
    ]))
    expect(payload.models.map((model) => model.model)).not.toContain(first.gatewayModelId)
    expect(payload.models.map((model) => model.model)).not.toContain("shared-alias")
    expect(payload.keys[0].models).toEqual(expect.arrayContaining(["Shared pricing", second.name]))
  })

  test("does not rewrite unchanged fixed groups during synchronization", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-06T00:00:00.000Z"))
    try {
      const providerEntry = await upsertProvider(provider("cx"))
      await upsertModel(providerEntry.id, { id: "stable", name: "Stable", gatewayModelId: "cx/stable", upstreamModel: "stable" })
      const first = (await syncModelPricingGroups()).find((group) => group.name === "Stable")!
      jest.advanceTimersByTime(60_000)
      const second = (await syncModelPricingGroups()).find((group) => group.id === first.id)!
      expect(second.updatedAt).toBe(first.updatedAt)
    } finally {
      jest.useRealTimers()
    }
  })

  test("supports fixed-group exclusions and context-aware versions", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const secondProvider = await upsertProvider(provider("cxb"))
    const first = await upsertModel(providerEntry.id, { id: "first", name: "First", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const second = await upsertModel(secondProvider.id, { id: "second", name: "Second", gatewayModelId: "cxb/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const group = (await syncModelPricingGroups()).find((entry) => entry.name === "First")!
    await updatePricingGroup(group.id, [first.id])
    const result = await savePricingVersion({ groupId: group.id, mode: "new", rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 100_000, cacheCreationMicrosPerMillion: 200_000 }, contextTiers: [{ id: "long", thresholdTokens: 32_000, inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 4_000_000, cacheReadMicrosPerMillion: 200_000, cacheCreationMicrosPerMillion: 400_000 }] })
    expect(result.version.contextTiers[0].thresholdTokens).toBe(32_000)
    const data = await getPricingAdminData()
    expect(data.ungroupedModels.map((model) => model.id)).toContain(second.id)
    const pricing = await getPricingForModelAt({ gatewayModelId: first.gatewayModelId, providerModelId: first.id })
    expect(pricing?.pricingVersionId).toBe(result.version.id)
  })

  test("allows deleting an empty fixed group but protects fixed groups with models", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "first", name: "First", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const group = (await syncModelPricingGroups()).find((entry) => entry.memberModelIds.includes(model.id))!

    await expect(deletePricingGroup(group.id)).rejects.toThrow("Only empty fixed pricing groups can be deleted.")
    await updatePricingGroup(group.id, [])
    await expect(deletePricingGroup(group.id)).resolves.toBeUndefined()
    expect((await listPricingGroups()).find((entry) => entry.id === group.id)).toBeUndefined()
  })

  test("keeps a manually added model in another fixed group after refresh", async () => {
    const firstProvider = await upsertProvider(provider("cx"))
    const secondProvider = await upsertProvider(provider("cxb"))
    const first = await upsertModel(firstProvider.id, { id: "first", name: "First", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const second = await upsertModel(secondProvider.id, { id: "second", name: "Second", gatewayModelId: "cxb/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const other = await upsertModel(firstProvider.id, { id: "other", name: "Other", gatewayModelId: "cx/gpt-4.1", upstreamModel: "gpt-4.1" })
    const groups = await syncModelPricingGroups()
    const source = groups.find((group) => group.memberModelIds.includes(second.id))!
    const target = groups.find((group) => group.memberModelIds.includes(other.id))!

    await updatePricingGroup(source.id, [first.id])
    expect((await getPricingAdminData()).ungroupedModels.map((model) => model.id)).toContain(second.id)
    await updatePricingGroup(target.id, [other.id, second.id], undefined, "Shared models")
    await syncModelPricingGroups()

    const refreshed = await getPricingAdminData()
    expect(refreshed.groups.find((group) => group.id === target.id)?.memberModelIds).toContain(second.id)
    expect(refreshed.groups.find((group) => group.id === source.id)?.memberModelIds).not.toContain(second.id)
    expect(refreshed.groups.find((group) => group.id === target.id)?.name).toBe("Shared models")
  })

  test("prunes empty fixed groups whose models all belong to other groups", async () => {
    const providerEntry = await upsertProvider(provider("lcat"))
    const dotted = await upsertModel(providerEntry.id, { id: "dotted", name: "LongCat 2.5", gatewayModelId: "lcat/longcat-2.5", upstreamModel: "LongCat-2.5" })
    const dashed = await upsertModel(providerEntry.id, { id: "dashed", name: "LongCat 2.5", gatewayModelId: "lcat/longcat-2-5", upstreamModel: "longcat-2-5" })
    const groups = await syncModelPricingGroups()
    const kept = groups.find((group) => group.memberModelIds.includes(dotted.id))!
    const zombie = groups.find((group) => group.memberModelIds.includes(dashed.id))!
    await updatePricingGroup(zombie.id, [])
    await updatePricingGroup(kept.id, [dotted.id, dashed.id])
    expect((await syncModelPricingGroups()).find((group) => group.id === zombie.id)).toBeUndefined()
    expect((await syncModelPricingGroups()).find((group) => group.id === kept.id)?.memberModelIds.sort()).toEqual([dotted.id, dashed.id].sort())
    expect((await listPricingGroups()).find((group) => group.id === zombie.id)).toBeUndefined()
    expect((await getPricingAdminData()).ungroupedModels.map((model) => model.id)).not.toContain(dashed.id)
  })

  test("does not keep an empty fixed group for models collected by a custom group", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "solo", name: "Solo", gatewayModelId: "cx/solo", upstreamModel: "solo" })
    const fixed = (await syncModelPricingGroups()).find((group) => group.memberModelIds.includes(model.id))!
    await updatePricingGroup(fixed.id, [])
    const custom = await createPricingGroup("Collected", [model.id])
    expect((await syncModelPricingGroups()).find((group) => group.id === fixed.id)).toBeUndefined()
    await deletePricingGroup(custom.id)
    expect((await syncModelPricingGroups()).find((group) => group.id === fixed.id)?.memberModelIds).toEqual([model.id])
  })

  test("keeps a configured empty fixed group when its models move to a custom group", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "solo", name: "Solo", gatewayModelId: "cx/solo", upstreamModel: "solo" })
    const fixed = (await syncModelPricingGroups()).find((group) => group.memberModelIds.includes(model.id))!
    await updatePricingGroup(fixed.id, [model.id], { id: "custom-solo", source: "custom" }, "Configured Solo")
    await updatePricingGroup(fixed.id, [])
    const custom = await createPricingGroup("Collected", [model.id])
    const emptied = (await syncModelPricingGroups()).find((group) => group.id === fixed.id)
    expect(emptied).toMatchObject({ name: "Configured Solo", canonicalModelId: "custom-solo", canonicalSource: "custom", memberModelIds: [] })
    await deletePricingGroup(custom.id)
    const restored = (await syncModelPricingGroups()).find((group) => group.id === fixed.id)
    expect(restored).toMatchObject({ name: "Configured Solo", canonicalModelId: "custom-solo", canonicalSource: "custom", memberModelIds: [model.id] })
    expect((await listPricingGroups()).find((group) => group.id === fixed.id)).toMatchObject({ name: "Configured Solo", canonicalModelId: "custom-solo" })
  })

  test("keeps an emptied fixed group while its excluded models stay ungrouped", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "solo", name: "Solo", gatewayModelId: "cx/solo", upstreamModel: "solo" })
    const fixed = (await syncModelPricingGroups()).find((group) => group.memberModelIds.includes(model.id))!
    await updatePricingGroup(fixed.id, [])
    const refreshed = (await syncModelPricingGroups()).find((group) => group.id === fixed.id)!
    expect(refreshed.memberModelIds).toEqual([])
    expect(refreshed.excludedModelIds).toEqual([model.id])
    expect((await getPricingAdminData()).ungroupedModels.map((entry) => entry.id)).toContain(model.id)
  })

  test("persists a custom canonical link without fetching the catalog", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "first", name: "First", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const group = (await syncModelPricingGroups()).find((entry) => entry.memberModelIds.includes(model.id))!
    await updatePricingGroup(group.id, [model.id], { id: "vendor/gpt-5.6-sol", source: "custom" })
    const saved = (await getPricingAdminData()).groups.find((entry) => entry.id === group.id)!
    expect(saved.canonicalModelId).toBe("vendor/gpt-5.6-sol")
    expect(saved.canonicalSource).toBe("custom")
    expect(saved.canonicalModel).toBeNull()
  })

  test("replaces current pricing and reprices matching historical events", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "first", name: "First", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const group = (await syncModelPricingGroups()).find((entry) => entry.name === "First")!
    await savePricingVersion({ groupId: group.id, mode: "new", rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [] })
    await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
    const completedAt = new Date(Date.now() - 3_600_000).toISOString()
    const key = await createApiKey("Historical")
    const historical: UsageEvent = { id: "historical", gatewayKeyId: key.id, providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-chat", startedAt: completedAt, completedAt, status: 200, durationMs: 1, inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 100, costMicros: 0, pricingConfidence: "unpriced", usageAvailable: true, usageCompleteness: "complete" }
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })
    await recordUsageEvent(historical)
    const admissionBeforeRepricing = await getBudgetAdmission(key.id, model.gatewayModelId, model.id)
    const replacement = await saveModelPricingVersion({ modelId: model.id, serviceTiers: [], rates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [] })
    await repriceExactUsageEvent({ eventId: (await listUsageEvents()).at(-1)!.id, modelId: model.id, versionId: replacement.id })

    const event = (await listUsageEvents()).find((entry) => entry.id === historical.id)
    expect(event).toMatchObject({ costMicros: 200, pricingConfidence: "exact", pricingModelId: model.id, pricingVersionId: replacement.id })
    expect([...globalThis.__rawrouteAnalyticsMemory!.get("pricing-tests")!.projection.values()].filter(row => row.granularity === "hourly").reduce((total, row) => total + row.costMicros, 0)).toBe(200)
    expect((await getDashboardPayload({ preset: "all" })).summary.costMicros).toBe(200)
    expect((await getBudgetRows()).find((budget) => budget.apiKeyId === key.id)?.spentMicros).toBe(200)
    const admissionAfterRepricing = await getBudgetAdmission(key.id, model.gatewayModelId, model.id)
    expect(admissionAfterRepricing?.key).not.toBe(admissionBeforeRepricing?.key)
  })

  test("repricing removes an inflated complete estimate without inventing exact cache pricing", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "astra", name: "Astra", gatewayModelId: "cx/gpt-6-astra", upstreamModel: "gpt-6-astra" })
    const group = (await syncModelPricingGroups()).find((entry) => entry.name === "Astra")!
    await savePricingVersion({ groupId: group.id, mode: "new", rates: { inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 50_000_000, cacheReadMicrosPerMillion: 1_000_000, cacheCreationMicrosPerMillion: 12_500_000 }, contextTiers: [] })
    const completedAt = new Date().toISOString()
    const key = await createApiKey("Historical Astra")
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })
    await recordUsageEvent({
      id: "inflated-astra",
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: model.gatewayModelId,
      protocol: "openai-responses",
      startedAt: completedAt,
      completedAt,
      status: 200,
      durationMs: 1,
      inputTokens: 27_340,
      outputTokens: 207,
      cacheReadTokens: 26_368,
      cacheCreationTokens: 0,
      totalTokens: 27_547,
      costMicros: 270_947,
      pricingConfidence: "assumed",
      usageAvailable: true,
      usageCompleteness: "complete",
      costSource: "reservation",
    })

    const replacement = await saveModelPricingVersion({ modelId: model.id, serviceTiers: [], rates: { inputMicrosPerMillion: 10_000_000, outputMicrosPerMillion: 50_000_000, cacheReadMicrosPerMillion: 1_000_000, cacheCreationMicrosPerMillion: 12_500_000 }, contextTiers: [] })
    await repriceExactUsageEvent({ eventId: (await listUsageEvents()).at(-1)!.id, modelId: model.id, versionId: replacement.id })

    const event = (await listUsageEvents()).find((entry) => entry.id === "inflated-astra")
    expect(event).toMatchObject({ costMicros: 46_438, pricingConfidence: "assumed", costSource: "configured-pricing", usageCompleteness: "complete" })
    expect([...globalThis.__rawrouteAnalyticsMemory!.get("pricing-tests")!.projection.values()].filter(row => row.granularity === "hourly").reduce((total, row) => total + row.costMicros, 0)).toBe(46_438)
    expect((await getDashboardPayload({ preset: "all" })).summary).toMatchObject({ costMicros: 46_438, pricedRequests: 0, unpricedRequests: 1 })
    expect((await getBudgetRows()).find((budget) => budget.apiKeyId === key.id)?.spentMicros).toBe(46_438)
  })

  test("keeps requests without recorded usage unpriced during repricing", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "first", name: "First", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
    const group = (await syncModelPricingGroups()).find((entry) => entry.name === "First")!
    await savePricingVersion({ groupId: group.id, mode: "new", rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [] })
    const completedAt = new Date(Date.now() - 3_600_000).toISOString()
    await recordUsageEvent({ id: "missing-usage", gatewayKeyId: "key", providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-chat", startedAt: completedAt, completedAt, status: 200, durationMs: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, costMicros: 0, pricingConfidence: "unpriced", usageAvailable: false })
    const replacement = await saveModelPricingVersion({ modelId: model.id, serviceTiers: [], rates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [] })
    await repriceExactUsageEvent({ eventId: (await listUsageEvents()).at(-1)!.id, modelId: model.id, versionId: replacement.id })

    expect((await listUsageEvents()).find((event) => event.id === "missing-usage")).toMatchObject({ costMicros: 0, pricingConfidence: "unpriced", pricingVersionId: replacement.id })
  })
})
import "../../apps/console/src/server/composition"
