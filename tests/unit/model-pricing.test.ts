import { beforeEach, describe, expect, spyOn } from "bun:test"
import { testsInWorkspace } from "../helpers/workspace-test"
const test = testsInWorkspace("pricing-tests")

import { getModelOwnedPricingAt, listModelPricingVersions, modelPricingCommitted, saveModelPricingVersion, saveModelPricingVersionInTransaction } from "../../packages/gateway-ai/src/server/model-pricing"
import { closeLocalDatabase, getSqliteDatabase, LocalQuery } from "@rawroute/platform/server/database"
import { getBudgetAdmission, getBudgetRows, getDashboardPayload, listUsageEvents, recordUsageEvent, repriceExactUsageEvent, resetAnalyticsForTests, upsertBudget } from "../../packages/gateway-ai/src/server/analytics"
import { _resetMemoryBackend, createApiKey, upsertAlias, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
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

describe("model pricing", () => {
  test("model schedules remain independent through rename", async () => {
    const a = await upsertProvider(provider("owner-a"))
    const b = await upsertProvider(provider("owner-b"))
    const first = await upsertModel(a.id, { name: "First", gatewayModelId: "owner-a/shared", upstreamModel: "shared" })
    const second = await upsertModel(b.id, { name: "Second", gatewayModelId: "owner-b/shared", upstreamModel: "shared" })
    const rates = { inputMicrosPerMillion: 10, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
    await saveModelPricingVersion({ modelId: first.id, rates, contextTiers: [], serviceTiers: [] })
    expect(await getModelOwnedPricingAt({ gatewayModelId: second.gatewayModelId })).toBeUndefined()
    expect(await getModelOwnedPricingAt({ gatewayModelId: "shared" })).toBeUndefined()
    expect(await getModelOwnedPricingAt({ gatewayModelId: first.gatewayModelId, providerModelId: "deleted-document" })).toBeUndefined()
    await saveModelPricingVersion({ modelId: second.id, rates: { ...rates, inputMicrosPerMillion: 20 }, contextTiers: [], serviceTiers: [] })
    await upsertModel(a.id, { originalId: first.id, gatewayModelId: "owner-a/renamed" })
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
    const rates = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
    const first = await saveModelPricingVersion({ modelId: model.id, rates, contextTiers: [{ ...rates, id: "long", thresholdTokens: 100, inputMicrosPerMillion: 3_000_000 }], serviceTiers: [{ ...rates, serviceTier: "fast", source: "custom", multiplier: 6, contextTiers: [] }] })
    expect(first.serviceTiers?.[0]).toMatchObject({ inputMicrosPerMillion: 6_000_000, contextTiers: [{ inputMicrosPerMillion: 18_000_000 }] })
    const second = await saveModelPricingVersion({ modelId: model.id, rates: { ...rates, inputMicrosPerMillion: 2_000_000 }, contextTiers: [], serviceTiers: first.serviceTiers || [] })
    expect(second.serviceTiers?.[0]).toMatchObject({ source: "custom", multiplier: 6, inputMicrosPerMillion: 12_000_000 })
    expect(first.inputMicrosPerMillion).toBe(1_000_000)
    const key = await createApiKey("Anthropic tier")
    const standard = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { max_tokens: 10 }, 100, "anthropic-messages")
    const fast = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { max_tokens: 10, speed: "fast" }, 100, "anthropic-messages")
    expect(fast.estimatedCostMicros).toBe(standard.estimatedCostMicros! * 6)
    await expect(saveModelPricingVersion({ modelId: model.id, rates, contextTiers: [], serviceTiers: [{ ...rates, serviceTier: "fast", multiplier: -1, contextTiers: [] }] })).rejects.toThrow("multiplier")
  })
  test("reserves and settles requested tier rates when upstream reports Standard", async () => {
    const upstream = await upsertProvider(provider("tiers"))
    const model = await upsertModel(upstream.id, { id: "astra", name: "Astra", gatewayModelId: "tiers/astra", upstreamModel: "astra" })
    const rates = { inputMicrosPerMillion: 10_000_000, outputMicrosPerMillion: 50_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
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

  test("groups usage aliases by model label and keeps unmapped models visible", async () => {
    const firstProvider = await upsertProvider(provider("cx"))
    const secondProvider = await upsertProvider(provider("cxb"))
    const first = await upsertModel(firstProvider.id, { id: "shared", name: "First label", gatewayModelId: "cx/shared", upstreamModel: "shared" })
    const second = await upsertModel(secondProvider.id, { id: "shared", name: "Second label", gatewayModelId: "cxb/shared", upstreamModel: "shared" })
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
      expect.objectContaining({ model: "First label", requests: 2, costMicros: 200 }),
      expect.objectContaining({ model: second.name, requests: 1, costMicros: 50 }),
    ]))
    expect(payload.models.map((model) => model.model)).not.toContain(first.gatewayModelId)
    expect(payload.models.map((model) => model.model)).not.toContain("shared-alias")
    expect(payload.keys[0].models).toEqual(expect.arrayContaining(["First label", second.name]))
  })

  test("replaces current pricing and reprices matching historical events", async () => {
    const providerEntry = await upsertProvider(provider("cx"))
    const model = await upsertModel(providerEntry.id, { id: "first", name: "First", gatewayModelId: "cx/gpt-5.6-sol", upstreamModel: "gpt-5.6-sol" })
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
    await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 50_000_000, cacheReadMicrosPerMillion: 1_000_000, cacheCreationMicrosPerMillion: 12_500_000 }, contextTiers: [], serviceTiers: [] })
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
    await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
    const completedAt = new Date(Date.now() - 3_600_000).toISOString()
    await recordUsageEvent({ id: "missing-usage", gatewayKeyId: "key", providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-chat", startedAt: completedAt, completedAt, status: 200, durationMs: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, costMicros: 0, pricingConfidence: "unpriced", usageAvailable: false })
    const replacement = await saveModelPricingVersion({ modelId: model.id, serviceTiers: [], rates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [] })
    await repriceExactUsageEvent({ eventId: (await listUsageEvents()).at(-1)!.id, modelId: model.id, versionId: replacement.id })

    expect((await listUsageEvents()).find((event) => event.id === "missing-usage")).toMatchObject({ costMicros: 0, pricingConfidence: "unpriced", pricingVersionId: replacement.id })
  })
})
import "../../apps/console/src/server/composition"
