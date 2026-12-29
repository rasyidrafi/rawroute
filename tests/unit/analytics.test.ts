import { beforeEach, describe, expect, jest } from "bun:test"
import { testsInWorkspace } from "../helpers/workspace-test"
const test = testsInWorkspace("analytics-tests")

import { checkBudget, createGatewayUsageEvent, getBudgetAdmission, getBudgetBeyondLimitsSettings, getBudgetRequestState, getBudgetRows, getBudgetUnlimitedSettings, getBudgetWindow, invalidateSyncUsage, listBudgetBypassSessions, listUsageEvents, getDashboardPayload, recordGatewayUsage, recordUsageEvent, reconcileCodexBudgetWindowRollover, resetAnalyticsForTests, reserveBudgetAdmission, setBudgetBeyondLimitsSettings, setBudgetBypassAutoDeactivateAtWindowEnd, setBudgetBypassEnabled, setBudgetUnlimitedSettings, updateBudgetWindow, upsertBudget } from "../../packages/gateway-ai/src/server/analytics"
import { saveModelPricingVersion } from "../../packages/gateway-ai/src/server/model-pricing"
import { createApiKey, _resetMemoryBackend, listModels, listProviders, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import type { UsageEvent } from "../../packages/gateway-ai/src/contracts/domain"
import { runInWorkspace } from "../../packages/platform/src/server/workspace-context"

type TestPricing = {
  modelId: string
  gatewayModelId: string
  upstreamModel: string
  inputMicrosPerMillion: number
  outputMicrosPerMillion: number
  cacheReadMicrosPerMillion: number
  cacheCreationMicrosPerMillion: number
}

async function configureTestPricing(input: TestPricing) {
  const separator = input.gatewayModelId.indexOf("/")
  const prefix = separator > 0 ? input.gatewayModelId.slice(0, separator) : "test"
  const provider = (await listProviders()).find((entry) => entry.prefix === prefix)
    || await upsertProvider({ name: prefix, prefix, baseUrl: "https://example.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true })
  const existing = (await listModels()).find((model) => model.providerId === provider.id && model.gatewayModelId === input.gatewayModelId)
  const model = await upsertModel(provider.id, {
    ...(existing ? { originalId: existing.id } : {}),
    gatewayModelId: input.gatewayModelId,
    name: input.upstreamModel,
    upstreamModel: input.upstreamModel,
    enabled: true,
  })
  await saveModelPricingVersion({
    modelId: model.id,
    rates: {
      inputMicrosPerMillion: input.inputMicrosPerMillion,
      outputMicrosPerMillion: input.outputMicrosPerMillion,
      cacheReadMicrosPerMillion: input.cacheReadMicrosPerMillion,
      cacheCreationMicrosPerMillion: input.cacheCreationMicrosPerMillion,
    },
    contextTiers: [],
    serviceTiers: [],
  })
  return model
}

beforeEach(() => {
  process.env.NODE_ENV = "test"
  process.env.STORAGE_BACKEND = "memory"
  _resetMemoryBackend()
  resetAnalyticsForTests()
})

describe.serial("usage analytics", () => {
  test("warm analytics pricing cache expires at the promotion deadline", async () => {
    jest.setSystemTime(new Date("2026-08-01T00:00:00.000Z"))
    try {
      const model = await configureTestPricing({ modelId: "promo", gatewayModelId: "promo/model", upstreamModel: "model", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
      const rates = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
      await saveModelPricingVersion({ modelId: model.id, rates, promotion: { endsAt: "2026-08-01T00:00:10.000Z", list: { ...rates, inputMicrosPerMillion: 2_000_000 }, discounts: {} }, contextTiers: [], serviceTiers: [] })
      const input = { gatewayKeyId: "key", providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-chat" as const, startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 1_000_000, output: 0 } }
      expect((await createGatewayUsageEvent(input)).costMicros).toBe(1_000_000)
      jest.setSystemTime(new Date("2026-08-01T00:00:11.000Z"))
      expect((await createGatewayUsageEvent(input)).costMicros).toBe(2_000_000)
    } finally { jest.setSystemTime() }
  })

  test("canonical usage events validate reasoning and tool metadata", async () => {
    const base = {
      gatewayKeyId: "metadata-key",
      gatewayModelId: "unconfigured/metadata-model",
      protocol: "openai-chat" as const,
      authenticatedAt: "2026-10-15T11:59:59.000Z",
      startedAt: "2026-10-15T12:00:00.000Z",
      status: 200,
      durationMs: 1,
    }
    const valid = await createGatewayUsageEvent({ ...base, reasoningEffort: " HIGH ", toolCount: 0 })
    expect(valid).toMatchObject({ authenticatedAt: "2026-10-15T11:59:59.000Z", reasoningEffort: "high", toolCount: 0 })

    const unsupported = await createGatewayUsageEvent({ ...base, reasoningEffort: "customer-private-value", toolCount: -1 })
    expect(unsupported).not.toHaveProperty("reasoningEffort")
    expect(unsupported).not.toHaveProperty("toolCount")

    const fractionalCount = await createGatewayUsageEvent({ ...base, toolCount: 1.5 })
    expect(fractionalCount).not.toHaveProperty("toolCount")
  })

  test("persists authentication identity time with local usage events", async () => {
    const authenticatedAt = "2026-10-15T11:59:59.000Z"
    await recordGatewayUsage({
      gatewayKeyId: "authenticated-key",
      gatewayModelId: "unconfigured/authenticated-model",
      protocol: "openai-chat",
      authenticatedAt,
      startedAt: "2026-10-15T12:00:00.000Z",
      status: 200,
      durationMs: 1,
    })
    expect((await listUsageEvents())[0]?.authenticatedAt).toBe(authenticatedAt)
  })

  test("normalizes cache buckets and calculates integer micros", async () => {
    const key = await createApiKey("Analytics")
    const model = await configureTestPricing({ modelId: "model-doc", gatewayModelId: "test/model", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 100_000, cacheCreationMicrosPerMillion: 200_000 })
    await recordGatewayUsage({ gatewayKeyId: key.id, providerModelId: model.id, gatewayModelId: "test/model", protocol: "openai-chat", startedAt: "2026-08-05T00:00:00.000Z", status: 200, durationMs: 10, metrics: { input: 100, cached: 20, cacheCreation: 10, output: 5 } })
    const payload = await getDashboardPayload({ preset: "all" })
    expect(payload.summary.requests).toBe(1)
    expect(payload.summary.tokens).toBe(105)
    expect(payload.summary.costMicros).toBe(84)
    expect(payload.summary.pricedRequests).toBe(1)
    expect([...globalThis.__rawrouteAnalyticsMemory!.get("analytics-tests")!.projection.values()].map(row => row.granularity).sort()).toEqual(["daily", "hourly"])
  })

  test("settles complete Astra usage from tokens instead of the oversized request estimate", async () => {
    const key = await createApiKey("Astra measured usage")
    const model = await configureTestPricing({
      modelId: "astra-model",
      gatewayModelId: "codex/gpt-6-astra",
      upstreamModel: "gpt-6-astra",
      inputMicrosPerMillion: 10_000_000,
      outputMicrosPerMillion: 50_000_000,
      cacheReadMicrosPerMillion: 1_000_000,
      cacheCreationMicrosPerMillion: 12_500_000,
    })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })

    const startedAt = new Date(Date.now() - 10).toISOString()
    const first = await recordGatewayUsage({
      id: "astra-first",
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: model.gatewayModelId,
      protocol: "openai-responses",
      startedAt,
      status: 200,
      durationMs: 10,
      requestBodyBytes: 119_862,
      metrics: { input: 27_340, cached: 26_368, output: 207 },
      assumedCostMicros: 270_947,
    })
    const second = await recordGatewayUsage({
      id: "astra-second",
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: model.gatewayModelId,
      protocol: "openai-responses",
      startedAt,
      status: 200,
      durationMs: 10,
      metrics: { input: 26_465, cached: 26_112, output: 37 },
      assumedCostMicros: 263_939,
    })

    expect(first).toMatchObject({
      costMicros: 46_438,
      pricingConfidence: "assumed",
      costSource: "configured-pricing",
      usageCompleteness: "complete",
    })
    expect(second).toMatchObject({
      costMicros: 31_492,
      pricingConfidence: "assumed",
      costSource: "configured-pricing",
      usageCompleteness: "complete",
    })
    expect((await getDashboardPayload({ preset: "all" })).summary).toMatchObject({ costMicros: 77_930, unpricedRequests: 2 })
    expect((await getBudgetRows()).find((row) => row.apiKeyId === key.id)?.spentMicros).toBe(77_930)
  })

  test("keeps complete usage token-based while preserving cache uncertainty", async () => {
    const key = await createApiKey("Cache metadata")
    const model = await configureTestPricing({
      modelId: "cache-metadata-model",
      gatewayModelId: "test/cache-metadata",
      upstreamModel: "cache-metadata",
      inputMicrosPerMillion: 10_000_000,
      outputMicrosPerMillion: 50_000_000,
      cacheReadMicrosPerMillion: 1_000_000,
      cacheCreationMicrosPerMillion: 12_500_000,
    })

    const base = {
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: model.gatewayModelId,
      protocol: "openai-responses" as const,
      startedAt: new Date().toISOString(),
      status: 200,
      durationMs: 1,
    }
    const explicitZero = await recordGatewayUsage({
      ...base,
      id: "cache-zero",
      metrics: { input: 27_340, cached: 26_368, cacheCreation: 0, output: 207 },
      assumedCostMicros: 999_999,
    })
    const missingRead = await recordGatewayUsage({
      ...base,
      id: "cache-read-missing",
      metrics: { input: 27_340, cacheCreation: 0, output: 207 },
      assumedCostMicros: 999_999,
    })

    expect(explicitZero).toMatchObject({ costMicros: 46_438, pricingConfidence: "exact", costSource: "configured-pricing", usageCompleteness: "complete" })
    expect(missingRead).toMatchObject({ costMicros: 283_750, pricingConfidence: "assumed", costSource: "configured-pricing", usageCompleteness: "complete", cacheUsageKnown: false })
  })

  test("uses the supplied estimate only for missing or partial successful usage", async () => {
    const key = await createApiKey("Fallback usage")
    const model = await configureTestPricing({
      modelId: "fallback-model",
      gatewayModelId: "test/fallback",
      upstreamModel: "fallback",
      inputMicrosPerMillion: 1_000_000,
      outputMicrosPerMillion: 2_000_000,
      cacheReadMicrosPerMillion: 0,
      cacheCreationMicrosPerMillion: 0,
    })
    const common = {
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: model.gatewayModelId,
      protocol: "openai-chat" as const,
      startedAt: new Date().toISOString(),
      status: 200,
      durationMs: 1,
      assumedCostMicros: 1_000,
    }

    const partial = await recordGatewayUsage({ ...common, id: "partial-fallback", metrics: { input: 100 } })
    const missing = await recordGatewayUsage({ ...common, id: "missing-fallback", metrics: undefined })

    expect(partial).toMatchObject({ costMicros: 1_000, pricingConfidence: "assumed", costSource: "reservation", usageCompleteness: "partial", cacheUsageKnown: false })
    expect(missing).toMatchObject({ costMicros: 1_000, pricingConfidence: "assumed", costSource: "reservation", usageCompleteness: "missing" })
  })

  test("keeps failed requests out of pricing-confidence totals", async () => {
    const key = await createApiKey("Failed request")
    await recordGatewayUsage({
      gatewayKeyId: key.id,
      providerModelId: "failed-model",
      gatewayModelId: "failed/model",
      protocol: "openai-chat",
      startedAt: new Date().toISOString(),
      status: 400,
      durationMs: 1,
      metrics: {},
    })

    const payload = await getDashboardPayload({ preset: "all" })
    expect(payload.summary.requests).toBe(1)
    expect(payload.summary.costMicros).toBe(0)
    expect(payload.summary.pricedRequests).toBe(0)
    expect(payload.summary.unpricedRequests).toBe(0)
  })

  test("does not settle a failed request with its supplied estimate", async () => {
    const key = await createApiKey("Failed estimate")
    const model = await configureTestPricing({
      modelId: "failed-estimate-model",
      gatewayModelId: "test/failed-estimate",
      upstreamModel: "failed-estimate",
      inputMicrosPerMillion: 1_000_000,
      outputMicrosPerMillion: 2_000_000,
      cacheReadMicrosPerMillion: 1_000_000,
      cacheCreationMicrosPerMillion: 12_500_000,
    })

    const event = await recordGatewayUsage({
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: model.gatewayModelId,
      protocol: "openai-chat",
      startedAt: new Date().toISOString(),
      status: 502,
      durationMs: 1,
      metrics: { input: 100, output: 10 },
      assumedCostMicros: 999_999,
    })

    expect(event).toMatchObject({ costMicros: 120, pricingConfidence: "assumed", costSource: "configured-pricing", usageCompleteness: "complete" })
  })

  test("does not bill an estimate when the model is unpriced", async () => {
    const key = await createApiKey("Unpriced model")
    const event = await recordGatewayUsage({
      gatewayKeyId: key.id,
      gatewayModelId: "test/no-pricing",
      protocol: "openai-chat",
      startedAt: new Date().toISOString(),
      status: 200,
      durationMs: 1,
      metrics: { input: 100, output: 10 },
      assumedCostMicros: 999_999,
    })

    expect(event).toMatchObject({ costMicros: 0, pricingConfidence: "unpriced", usageCompleteness: "complete" })
    expect(event.costSource).toBeUndefined()
  })

  test("public dashboard shows key names without exposing credentials", async () => {
    const key = await createApiKey("Public traffic")
    await recordGatewayUsage({ gatewayKeyId: key.id, providerModelId: "public-model", gatewayModelId: "public/model", protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 1 } })

    const payload = await getDashboardPayload({ preset: "all" }, true)

    expect(payload.keys[0]).toMatchObject({ id: "Public traffic", label: "Public traffic", maskedKey: "hidden" })
    expect(payload.keys[0].id).not.toBe(key.id)
    expect(payload.keys[0]?.publicId).toMatch(/^[a-f0-9]{64}$/)
  })

  test("resolves usage pricing even when a key has no budget", async () => {
    const key = await createApiKey("Unbudgeted usage")
    const model = await configureTestPricing({ modelId: "unbudgeted-model", gatewayModelId: "test/unbudgeted", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    const state = await getBudgetRequestState(key.id, "test/unbudgeted", model.id, { model: "test/unbudgeted" }, 64)
    expect(state.pricing).toBeDefined()
    expect(state.usageContext).toBeUndefined()
  })

  test("is idempotent and blocks configured budgets", async () => {
    const key = await createApiKey("Budgeted")
    const model = await configureTestPricing({ modelId: "model-doc", gatewayModelId: "test/model", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1, enabled: true })
    const input = { id: "event-1", gatewayKeyId: key.id, providerModelId: model.id, gatewayModelId: "test/model", protocol: "openai-chat" as const, startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 2 } }
    await recordGatewayUsage(input)
    await recordGatewayUsage(input)
    const payload = await getDashboardPayload({ preset: "all" })
    expect(payload.summary.requests).toBe(1)
    await expect(checkBudget(key.id, "test/model", model.id)).rejects.toThrow("budget")
  })

  test("records each Unlimited Mode activation as a separate session", async () => {
    const first = await setBudgetBypassEnabled(true)
    expect(first.window.bypassLimits).toBe(true)
    expect(first.session?.endedAt).toBeNull()
    await setBudgetBypassEnabled(false)
    await setBudgetBypassEnabled(true)
    await setBudgetBypassEnabled(false)

    const sessions = await listBudgetBypassSessions()
    expect(sessions).toHaveLength(2)
    expect(sessions.every((session) => session.startedAt && session.endedAt)).toBe(true)
    expect((await getBudgetWindow()).bypassLimits).toBe(false)
  })

  test("blocks excluded models only while Unlimited Mode is active", async () => {
    const key = await createApiKey("Unlimited exclusions")
    const model = await configureTestPricing({ modelId: "expensive-model", gatewayModelId: "test/expensive", upstreamModel: "expensive", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    expect(await getBudgetUnlimitedSettings()).toMatchObject({ excludedModelIds: [] })
    await setBudgetUnlimitedSettings({ excludedModelIds: [model.gatewayModelId] })
    await setBudgetBypassEnabled(true)
    await expect(getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId })).rejects.toMatchObject({ code: "model_excluded_in_unlimited_mode", status: 403 })
    await setBudgetBypassEnabled(false)
    await expect(getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId })).resolves.toBeDefined()
  })

  test("auto-deactivates Unlimited Mode at the live budget window end", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-06T10:00:00.000Z"))
    try {
      await updateBudgetWindow({ anchor: "custom", start: "2026-08-06T09:00:00.000Z", end: "2026-08-06T11:00:00.000Z" })
      await setBudgetBypassEnabled(true, { autoDeactivateAtWindowEnd: true })
      expect((await getBudgetWindow()).bypassAutoDeactivateAtWindowEnd).toBe(true)
      jest.setSystemTime(new Date("2026-08-06T11:00:00.000Z"))
      expect(await getBudgetWindow()).toMatchObject({ bypassLimits: false, bypassSessionId: null, bypassAutoDeactivateAtWindowEnd: false })
      expect((await listBudgetBypassSessions())[0]).toMatchObject({ endedAt: "2026-08-06T11:00:00.000Z", endReason: "window_end" })
    } finally {
      jest.useRealTimers()
    }
  })

  test("can keep an active Unlimited session running past the window end", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-06T10:00:00.000Z"))
    try {
      await updateBudgetWindow({ anchor: "custom", start: "2026-08-06T09:00:00.000Z", end: "2026-08-06T11:00:00.000Z" })
      await setBudgetBypassEnabled(true, { autoDeactivateAtWindowEnd: true })
      await setBudgetBypassAutoDeactivateAtWindowEnd(false)
      jest.setSystemTime(new Date("2026-08-06T11:00:00.000Z"))
      expect(await getBudgetWindow()).toMatchObject({ bypassLimits: true, bypassAutoDeactivateAtWindowEnd: false, start: "2026-08-06T11:00:00.000Z" })
    } finally {
      await setBudgetBypassEnabled(false)
      jest.useRealTimers()
    }
  })

  test("closes an auto-deactivating Unlimited session when a Codex lookup crosses the window end", () => {
    const lookupStartedAt = Date.parse("2026-08-06T10:59:59.000Z")
    const reconciledAt = Date.parse("2026-08-06T11:00:00.000Z")
    expect(lookupStartedAt).toBeLessThan(reconciledAt)
    const window = {
      anchor: "codex",
      codexAccountId: "codex-account",
      start: "2026-08-06T09:00:00.000Z",
      end: "2026-08-06T11:00:00.000Z",
      bypassLimits: true,
      bypassSessionId: "bypass-session",
      bypassAutoDeactivateAtWindowEnd: true,
      updatedAt: "2026-08-06T10:00:00.000Z",
    } as const
    const resolved = {
      anchor: "codex",
      codexAccountId: "codex-account",
      start: "2026-08-06T11:00:00.000Z",
      end: "2026-08-13T11:00:00.000Z",
    } as const
    const beforeWindowEnd = reconcileCodexBudgetWindowRollover(window, resolved, lookupStartedAt)
    const reconciliation = reconcileCodexBudgetWindowRollover(window, resolved, reconciledAt)

    expect(beforeWindowEnd.window).toMatchObject({ bypassLimits: true, bypassSessionId: "bypass-session", bypassAutoDeactivateAtWindowEnd: true })
    expect(beforeWindowEnd.endedSession).toBeNull()
    expect(reconciliation.window).toMatchObject({
      start: "2026-08-06T11:00:00.000Z",
      end: "2026-08-13T11:00:00.000Z",
      bypassLimits: false,
      bypassSessionId: null,
      bypassAutoDeactivateAtWindowEnd: false,
    })
    expect(reconciliation.endedSession).toEqual({ id: "bypass-session", endedAt: "2026-08-06T11:00:00.000Z", endReason: "window_end" })
  })

  test("preserves an Unlimited session across a Codex rollover when auto-deactivation is disabled", () => {
    const reconciliation = reconcileCodexBudgetWindowRollover({
      anchor: "codex",
      codexAccountId: "codex-account",
      start: "2026-08-06T09:00:00.000Z",
      end: "2026-08-06T11:00:00.000Z",
      bypassLimits: true,
      bypassSessionId: "bypass-session",
      bypassAutoDeactivateAtWindowEnd: false,
      updatedAt: "2026-08-06T10:00:00.000Z",
    }, {
      anchor: "codex",
      codexAccountId: "codex-account",
      start: "2026-08-06T11:00:00.000Z",
      end: "2026-08-13T11:00:00.000Z",
    }, Date.parse("2026-08-06T11:00:00.000Z"))

    expect(reconciliation.window).toMatchObject({ bypassLimits: true, bypassSessionId: "bypass-session", bypassAutoDeactivateAtWindowEnd: false })
    expect(reconciliation.endedSession).toBeNull()
  })

  test("persists Codex auto-deactivation when the resolved dates are unchanged", () => {
    const window = {
      anchor: "codex" as const,
      codexAccountId: "codex-account",
      start: "2026-08-06T09:00:00.000Z",
      end: "2026-08-06T11:00:00.000Z",
      bypassLimits: true,
      bypassSessionId: "bypass-session",
      bypassAutoDeactivateAtWindowEnd: true,
      updatedAt: "2026-08-06T10:00:00.000Z",
    }
    const reconciliation = reconcileCodexBudgetWindowRollover(window, window, Date.parse("2026-08-06T11:00:00.000Z"))

    expect(reconciliation.window).toMatchObject({ bypassLimits: false, bypassSessionId: null, bypassAutoDeactivateAtWindowEnd: false })
    expect(reconciliation.endedSession).toEqual({ id: "bypass-session", endedAt: window.end, endReason: "window_end" })
  })

  test("allows only selected models past a budget limit and continues counting their usage", async () => {
    const key = await createApiKey("Beyond limit")
    expect(await getBudgetBeyondLimitsSettings()).toMatchObject({ enabled: false, modelIds: [], updatedAt: "" })
    const allowed = await configureTestPricing({ modelId: "allowed-model", gatewayModelId: "test/allowed", upstreamModel: "allowed", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    const blocked = await configureTestPricing({ modelId: "blocked-model", gatewayModelId: "test/blocked", upstreamModel: "blocked", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 100, enabled: true })
    await recordGatewayUsage({ gatewayKeyId: key.id, providerModelId: allowed.id, gatewayModelId: allowed.gatewayModelId, protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 100 } })

    await setBudgetBeyondLimitsSettings({ enabled: true, modelIds: [allowed.gatewayModelId] })
    expect(await getBudgetBeyondLimitsSettings()).toMatchObject({ enabled: true, modelIds: [allowed.gatewayModelId] })
    await expect(getBudgetAdmission(key.id, allowed.gatewayModelId, allowed.id)).resolves.toBeUndefined()
    await expect(getBudgetAdmission(key.id, blocked.gatewayModelId, blocked.id)).rejects.toThrow("budget")

    await recordGatewayUsage({ gatewayKeyId: key.id, providerModelId: allowed.id, gatewayModelId: allowed.gatewayModelId, protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 25 } })
    expect((await getBudgetRows()).find((row) => row.apiKeyId === key.id)?.spentMicros).toBe(125)
  })

  test("a Beyond Limits combo exception applies only through its trusted routing context", async () => {
    const key = await createApiKey("Combo exception")
    const model = await configureTestPricing({ modelId: "combo-member", gatewayModelId: "test/combo-member", upstreamModel: "combo-member", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1, enabled: true })
    await recordGatewayUsage({ gatewayKeyId: key.id, providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 2 } })
    await setBudgetBeyondLimitsSettings({ enabled: true, modelIds: ["coding"] })
    expect((await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId }, 64, "openai-chat", "coding")).admission).toBeUndefined()
    await expect(getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId, combo: "coding" })).rejects.toThrow("budget")
    await setBudgetBeyondLimitsSettings({ enabled: false, modelIds: ["coding"] })
    await expect(getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId }, 64, "openai-chat", "coding")).rejects.toThrow("budget")
    await setBudgetUnlimitedSettings({ excludedModelIds: ["coding"] })
    await setBudgetBypassEnabled(true)
    await expect(getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId }, 64, "openai-chat", "coding")).rejects.toMatchObject({ code: "model_excluded_in_unlimited_mode" })
  })

  test("tracks Unlimited Mode usage from the active session in budgets and usage payloads", async () => {
    const key = await createApiKey("Unlimited usage")
    const model = await configureTestPricing({ modelId: "unlimited-model", gatewayModelId: "test/unlimited", upstreamModel: "unlimited", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 100, enabled: true })
    const activation = await setBudgetBypassEnabled(true)
    await recordGatewayUsage({ gatewayKeyId: key.id, providerModelId: model.id, gatewayModelId: "test/unlimited", protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 20 } })

    const budget = (await getBudgetRows()).find((row) => row.apiKeyId === key.id)
    expect(budget?.usageStartAt).toBe(activation.session?.startedAt)
    expect(budget?.spentMicros).toBe(20)

    const payload = await getDashboardPayload({ preset: "all" })
    expect(payload.keys[0].budget).toMatchObject({ bypassLimits: true, spentMicros: 20, usageStartAt: activation.session?.startedAt })
  })

  test("uses active-session events instead of scaling pre-session boundary rollups", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-07T10:37:12.359Z"))
    try {
      const key = await createApiKey("Boundary usage")
      await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 10_000, enabled: true })
      const event = (id: string, completedAt: string, costMicros: number): UsageEvent => ({
        id,
        gatewayKeyId: key.id,
        gatewayModelId: "boundary/model",
        protocol: "openai-chat",
        startedAt: completedAt,
        completedAt,
        status: 200,
        durationMs: 1,
        inputTokens: 1,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1,
        costMicros,
        pricingConfidence: "exact",
        usageAvailable: true,
      })
      await recordUsageEvent(event("before-session", "2026-08-07T10:20:00.000Z", 400), null)
      const activation = await setBudgetBypassEnabled(true)
      await recordUsageEvent(event("inside-session", "2026-08-07T10:40:00.000Z", 100), null)
      await recordUsageEvent(event("inside-session-2", "2026-08-07T11:05:00.000Z", 200), null)

      const budget = (await getBudgetRows()).find((row) => row.apiKeyId === key.id)
      expect(budget).toMatchObject({ spentMicros: 300, usageStartAt: activation.session?.startedAt })
    } finally {
      await setBudgetBypassEnabled(false)
      jest.useRealTimers()
    }
  })

  test("persists a custom shared budget window", async () => {
    const window = await updateBudgetWindow({ anchor: "custom", start: "2026-08-06T00:00:00.000Z", end: "2026-08-13T00:00:00.000Z" })
    expect(window).toMatchObject({ anchor: "custom", start: "2026-08-06T00:00:00.000Z", end: "2026-08-13T00:00:00.000Z", codexAccountId: null })
    expect((await getBudgetWindow()).anchor).toBe("custom")
  })

  test("recalculates budget usage from historical rollups for custom boundaries", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-08T12:00:00.000Z"))
    try {
      const key = await createApiKey("Historical budget")
      const event = (id: string, completedAt: string, costMicros: number): UsageEvent => ({
        id,
        gatewayKeyId: key.id,
        gatewayModelId: "historical/model",
        protocol: "openai-chat",
        startedAt: completedAt,
        completedAt,
        status: 200,
        durationMs: 1,
        inputTokens: 1,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1,
        costMicros,
        pricingConfidence: "exact",
        usageAvailable: true,
      })

      await recordUsageEvent(event("old-day", "2026-08-07T12:00:00.000Z", 400), null)
      await recordUsageEvent(event("before-start", "2026-08-08T09:00:00.000Z", 50), null)
      await recordUsageEvent(event("inside-start-hour", "2026-08-08T09:45:00.000Z", 100), null)
      await recordUsageEvent(event("inside-complete-hour", "2026-08-08T10:00:00.000Z", 100), null)
      await recordUsageEvent(event("inside-end-hour", "2026-08-08T17:30:00.000Z", 100), null)
      await recordUsageEvent(event("after-end", "2026-08-08T18:00:00.000Z", 50), null)

      await updateBudgetWindow({ anchor: "custom", start: "2026-08-07T09:30:00.000Z", end: "2026-08-09T17:45:00.000Z" })
      await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 10_000, enabled: true })
      expect((await getBudgetRows()).find((budget) => budget.apiKeyId === key.id)?.spentMicros).toBe(800)

      await configureTestPricing({ modelId: "historical-model", gatewayModelId: "historical/model", upstreamModel: "historical", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
      await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 700, enabled: true })
      await expect(checkBudget(key.id, "historical/model")).rejects.toThrow("budget")

      await updateBudgetWindow({ anchor: "custom", start: "2026-08-08T10:00:00.000Z", end: "2026-08-08T18:00:00.000Z" })
      expect((await getBudgetRows()).find((budget) => budget.apiKeyId === key.id)?.spentMicros).toBe(200)
    } finally {
      jest.useRealTimers()
    }
  })

  test("uses event records inside partial hourly boundaries", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-08T08:00:00.000Z"))
    try {
      const key = await createApiKey("Partial boundary")
      await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 10_000, enabled: true })
      await updateBudgetWindow({ anchor: "custom", start: "2026-08-08T09:30:00.000Z", end: "2026-08-08T10:30:00.000Z" })
      const event = (id: string, completedAt: string, costMicros: number): UsageEvent => ({
        id,
        gatewayKeyId: key.id,
        gatewayModelId: "partial/model",
        protocol: "openai-chat",
        startedAt: completedAt,
        completedAt,
        status: 200,
        durationMs: 1,
        inputTokens: 1,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1,
        costMicros,
        pricingConfidence: "exact",
        usageAvailable: true,
        usageCompleteness: "complete",
      })
      await recordUsageEvent(event("before-window", "2026-08-08T09:15:00.000Z", 400), null)
      await recordUsageEvent(event("inside-start-hour", "2026-08-08T09:45:00.000Z", 100), null)
      await recordUsageEvent(event("inside-end-hour", "2026-08-08T10:15:00.000Z", 200), null)

      expect((await getBudgetRows()).find((budget) => budget.apiKeyId === key.id)?.spentMicros).toBe(300)
    } finally {
      jest.useRealTimers()
    }
  })

  test("uses atomic completion-time usage when a duplicate arrives after a reset", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-08T08:00:00.000Z"))
    try {
      const key = await createApiKey("Rollup lag")
      await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 10_000, enabled: true })
      await updateBudgetWindow({ anchor: "custom", start: "2026-08-08T09:30:00.000Z", end: "2026-08-08T13:00:00.000Z" })
      const event = (id: string, completedAt: string, costMicros: number): UsageEvent => ({
        id,
        gatewayKeyId: key.id,
        gatewayModelId: "lag/model",
        protocol: "openai-chat",
        startedAt: completedAt,
        completedAt,
        status: 200,
        durationMs: 1,
        inputTokens: 1,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1,
        costMicros,
        pricingConfidence: "exact",
        usageAvailable: true,
        usageCompleteness: "complete",
      })
      await recordUsageEvent(event("before-window", "2026-08-08T09:15:00.000Z", 50), null)
      await recordUsageEvent(event("inside-start-hour", "2026-08-08T09:45:00.000Z", 100), null)
      await recordUsageEvent(event("inside-complete-hour", "2026-08-08T10:15:00.000Z", 200), null)
      await recordUsageEvent(event("inside-later-hour", "2026-08-08T11:15:00.000Z", 400), null)

      // A late duplicate cannot alter either projection or the reset-window total.
      await recordUsageEvent(event("inside-later-hour", "2026-08-08T11:15:00.000Z", 999), null)

      expect((await getBudgetRows()).find((budget) => budget.apiKeyId === key.id)?.spentMicros).toBe(700)
    } finally {
      jest.useRealTimers()
    }
  })

  test("does not reject a request before actual usage reaches the budget", async () => {
    const usageContext = { usageStartAt: "2026-08-08T00:00:00.000Z", windowEnd: "2026-08-15T00:00:00.000Z" }
    const admission = { key: "baseline-test", limitMicros: 1_000, spentMicros: 900, reservationMicros: 50, ttlSeconds: 60 }
    await reserveBudgetAdmission("baseline-key", admission, usageContext)
    await reserveBudgetAdmission("baseline-key", admission, usageContext)
    await reserveBudgetAdmission("baseline-key", admission, usageContext)
    await expect(reserveBudgetAdmission("baseline-key", { ...admission, spentMicros: 1_000 }, usageContext)).rejects.toThrow("budget")
  })

  test("applies the budget at actual 100 percent, not the request estimate", async () => {
    const key = await createApiKey("Actual threshold")
    const model = await configureTestPricing({ modelId: "threshold-model", gatewayModelId: "test/threshold", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 100, enabled: true })

    const usage = (input: number) => recordGatewayUsage({
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: "test/threshold",
      protocol: "openai-chat",
      startedAt: new Date().toISOString(),
      status: 200,
      durationMs: 1,
      metrics: { input },
    })

    await usage(95)
    const admission = await getBudgetAdmission(key.id, "test/threshold", model.id, { model: "test/threshold", max_output_tokens: 100 }, 64)
    expect(admission?.spentMicros).toBe(95)
    await expect(reserveBudgetAdmission(key.id, admission, { usageStartAt: new Date(Date.now() - 1_000).toISOString(), windowEnd: new Date(Date.now() + 86_400_000).toISOString() })).resolves.toBeDefined()
    expect((await getBudgetRows()).find((row) => row.apiKeyId === key.id)?.spentMicros).toBe(95)

    await usage(5)
    await expect(getBudgetAdmission(key.id, "test/threshold", model.id)).rejects.toThrow("budget")
  })

  test("rechecks actual usage when a sync revision invalidates an in-flight admission", async () => {
    const owner = await runInWorkspace({ id: "sync-admission-owner" }, async () => {
      const key = await createApiKey("Synced admission")
      const model = await configureTestPricing({ modelId: "sync-admission-model", gatewayModelId: "test/sync-admission", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
      await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 100, enabled: true })

      const usage = (id: string, input: number) => recordGatewayUsage({
        id,
        gatewayKeyId: key.id,
        providerModelId: model.id,
        gatewayModelId: model.gatewayModelId,
        protocol: "openai-chat",
        startedAt: new Date().toISOString(),
        status: 200,
        durationMs: 1,
        metrics: { input },
      })
      await usage("sync-admission-before", 90)
      const state = await getBudgetRequestState(key.id, model.gatewayModelId, model.id)
      expect(state.admission?.spentMicros).toBe(90)

      await usage("sync-admission-peer", 10)
      return { keyId: key.id, state }
    })
    invalidateSyncUsage("sync-admission-owner")
    await expect(reserveBudgetAdmission(owner.keyId, owner.state.admission, owner.state.usageContext)).rejects.toThrow("budget")
    await expect(reserveBudgetAdmission("different-consumer-key", owner.state.admission, owner.state.usageContext)).rejects.toThrow("budget")
  })

  test("stale admission rechecks preserve Beyond Limits model and combination exceptions", async () => {
    const modelKey = await createApiKey("Beyond model admission")
    const comboKey = await createApiKey("Beyond combo admission")
    const model = await configureTestPricing({ modelId: "sync-beyond-model", gatewayModelId: "test/sync-beyond-model", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    const comboModel = await configureTestPricing({ modelId: "sync-beyond-combo", gatewayModelId: "test/sync-beyond-combo", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: modelKey.id, weeklyLimitMicros: 100, enabled: true })
    await upsertBudget({ apiKeyId: comboKey.id, weeklyLimitMicros: 100, enabled: true })
    const usage = (keyId: string, providerModelId: string, gatewayModelId: string, id: string, input: number) => recordGatewayUsage({
      id,
      gatewayKeyId: keyId,
      providerModelId,
      gatewayModelId,
      protocol: "openai-chat",
      startedAt: new Date().toISOString(),
      status: 200,
      durationMs: 1,
      metrics: { input },
    })
    await usage(modelKey.id, model.id, model.gatewayModelId, "sync-beyond-model-before", 90)
    await usage(comboKey.id, comboModel.id, comboModel.gatewayModelId, "sync-beyond-combo-before", 90)
    const modelState = await getBudgetRequestState(modelKey.id, model.gatewayModelId, model.id)
    const comboState = await getBudgetRequestState(comboKey.id, comboModel.gatewayModelId, comboModel.id, { model: comboModel.gatewayModelId }, 64, "openai-chat", "trusted-combo")
    await setBudgetBeyondLimitsSettings({ enabled: true, modelIds: [model.gatewayModelId, "trusted-combo"] })

    await usage(modelKey.id, model.id, model.gatewayModelId, "sync-beyond-model-peer", 10)
    await usage(comboKey.id, comboModel.id, comboModel.gatewayModelId, "sync-beyond-combo-peer", 10)
    invalidateSyncUsage("analytics-tests")

    await expect(reserveBudgetAdmission(modelKey.id, modelState.admission, modelState.usageContext)).resolves.toBeDefined()
    await expect(reserveBudgetAdmission(comboKey.id, comboState.admission, comboState.usageContext)).resolves.toBeDefined()
  })

  test("uses canonical usage even when no request-time budget context was captured", async () => {
    const key = await createApiKey("Ledger admission")
    const model = await configureTestPricing({ modelId: "ledger-model", gatewayModelId: "ledger/model", upstreamModel: "ledger", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 10_000, enabled: true })
    const completedAt = new Date().toISOString()
    const event = (id: string, costMicros: number): UsageEvent => ({
      id,
      gatewayKeyId: key.id,
      gatewayModelId: "ledger/model",
      providerModelId: model.id,
      protocol: "openai-chat",
      startedAt: completedAt,
      completedAt,
      status: 200,
      durationMs: 1,
      inputTokens: 1,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 1,
      costMicros,
      pricingConfidence: "exact",
      usageAvailable: true,
      usageCompleteness: "complete",
    })
    // Imported completions are charged by their actual completion interval.
    await recordUsageEvent(event("ledger-1", 100), null)
    await getBudgetRows()
    await recordUsageEvent(event("ledger-2", 200), null)

    const admission = await getBudgetAdmission(key.id, "ledger/model", model.id)
    expect(admission?.spentMicros).toBe(300)
  })

  test("uses the budget window as an analytics range and preserves custom hours", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-08T08:00:00.000Z"))
    try {
      await updateBudgetWindow({ anchor: "custom", start: "2026-08-06T09:30:00.000Z", end: "2026-08-13T17:45:00.000Z" })
      const payload = await getDashboardPayload({ preset: "budget" })
      expect(payload.range.label).toBe("Budget window")
      expect(payload.range.from).toBe("2026-08-06T09:30:00.000Z")
      expect(payload.range.to).toBe("2026-08-13T17:45:00.000Z")
    } finally {
      jest.useRealTimers()
    }
  })

  test("keeps complete preset trend axes and supports weekly grouping", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-06T04:00:00.000Z"))
    try {
      const event = (id: string, completedAt: string): UsageEvent => ({
        id,
        gatewayKeyId: "trend-key",
        gatewayModelId: "trend-model",
        protocol: "openai-chat",
        startedAt: completedAt,
        completedAt,
        status: 200,
        durationMs: 1,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 15,
        costMicros: 100,
        pricingConfidence: "exact",
        usageAvailable: true,
      })
      await recordUsageEvent(event("jan", "2026-01-15T03:00:00.000Z"))
      await recordUsageEvent(event("july", "2026-07-15T03:00:00.000Z"))
      await recordUsageEvent(event("last-week", "2026-07-27T03:00:00.000Z"))
      await recordUsageEvent(event("this-week", "2026-08-03T03:00:00.000Z"))
      await recordUsageEvent(event("today", "2026-08-06T02:00:00.000Z"))

      const today = await getDashboardPayload({ preset: "today" })
      expect(today.trend).toHaveLength(12)
      expect(today.trend[0]).toMatchObject({ label: "00:00", requests: 0 })
      expect(today.trend.at(-1)?.label).toBe("11:00")

      expect((await getDashboardPayload({ preset: "yesterday" })).trend).toHaveLength(24)
      expect((await getDashboardPayload({ preset: "week" })).trend).toHaveLength(4)
      expect((await getDashboardPayload({ preset: "lastWeek" })).trend).toHaveLength(7)
      expect((await getDashboardPayload({ preset: "month" })).trend).toHaveLength(6)
      expect((await getDashboardPayload({ preset: "lastMonth" })).trend).toHaveLength(31)
      expect((await getDashboardPayload({ preset: "year" })).trend).toHaveLength(8)

      const allTime = await getDashboardPayload({ preset: "all" })
      expect(allTime.trend).toHaveLength(8)
      expect(allTime.trend[0]?.label).toContain("Jan")

      const protectedAllTime = await getDashboardPayload({ preset: "all", granularity: "hourly" })
      expect(protectedAllTime.range.granularity).toBe("monthly")

      const weekly = await getDashboardPayload({ preset: "month", granularity: "weekly" })
      expect(weekly.range.granularity).toBe("weekly")
      expect(weekly.trend).toHaveLength(1)
    } finally {
      jest.useRealTimers()
    }
  })

  test("calculates keys and models exactly inside partial budget-window buckets", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-08-06T04:00:00.000Z"))
    try {
      const firstKey = await createApiKey("First key")
      const secondKey = await createApiKey("Second key")
      await updateBudgetWindow({ anchor: "custom", start: "2026-08-04T09:30:00.000Z", end: "2026-08-06T17:45:00.000Z" })

      const event = (id: string, completedAt: string, gatewayKeyId: string, gatewayModelId: string): UsageEvent => ({
        id,
        gatewayKeyId,
        gatewayModelId,
        protocol: "openai-chat",
        startedAt: completedAt,
        completedAt,
        status: 200,
        durationMs: 1,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 15,
        costMicros: 100,
        pricingConfidence: "exact",
        usageAvailable: true,
      })

      await recordUsageEvent(event("before", "2026-08-04T09:00:00.000Z", secondKey.id, "before-model"))
      await recordUsageEvent(event("inside-start", "2026-08-04T10:00:00.000Z", firstKey.id, "start-model"))
      await recordUsageEvent(event("inside-end", "2026-08-06T17:00:00.000Z", secondKey.id, "end-model"))
      await recordUsageEvent(event("after", "2026-08-06T18:00:00.000Z", secondKey.id, "after-model"))

      const payload = await getDashboardPayload({ preset: "budget" })
      expect(payload.summary.requests).toBe(2)
      expect(payload.keys.map((row) => [row.label, row.requests])).toEqual([["First key", 1], ["Second key", 1]])
      expect(payload.models.map((row) => [row.model, row.requests])).toEqual([["start-model", 1], ["end-model", 1]])
    } finally {
      jest.useRealTimers()
    }
  })

  test("rejects an invalid shared budget window", async () => {
    await expect(updateBudgetWindow({ anchor: "custom", start: "2026-08-13T00:00:00.000Z", end: "2026-08-06T00:00:00.000Z" })).rejects.toThrow("Invalid budget window")
  })

  test("advances an expired budget window before it is used", async () => {
    await updateBudgetWindow({ anchor: "custom", start: "2026-07-01T09:30:00.000Z", end: "2026-07-08T17:45:00.000Z" })
    const window = await getBudgetWindow()
    expect(Date.parse(window.end)).toBeGreaterThan(Date.now())
    expect(window.start).not.toBe("2026-07-01T09:30:00.000Z")
  })

  test("starts the next window exactly at the previous end boundary", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-07-01T09:00:00.000Z"))
    try {
      await updateBudgetWindow({ anchor: "custom", start: "2026-07-01T17:45:00.000Z", end: "2026-07-08T17:45:00.000Z" })
      jest.setSystemTime(new Date("2026-07-08T17:45:00.000Z"))

      const window = await getBudgetWindow()
      expect(window.start).toBe("2026-07-08T17:45:00.000Z")
      expect(window.end).toBe("2026-07-15T17:45:00.000Z")
    } finally {
      jest.useRealTimers()
    }
  })

  test("uses a bounded request reservation when output is capped", async () => {
    const key = await createApiKey("Admission")
    const model = await configureTestPricing({ modelId: "model-doc", gatewayModelId: "test/model", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 10_000, enabled: true })
    const admission = await getBudgetAdmission(key.id, "test/model", model.id, { model: "test/model", input: "hello", max_output_tokens: 2 })
    expect(admission?.reservationMicros).toBeLessThan(10_000)
  })

  test("keeps an uncapped request estimate bounded", async () => {
    const key = await createApiKey("Uncapped admission")
    const model = await configureTestPricing({ modelId: "uncapped-model", gatewayModelId: "test/uncapped", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })
    const admission = await getBudgetAdmission(key.id, "test/uncapped", model.id, { model: "test/uncapped", input: "hello" }, 48)
    expect(admission?.reservationMicros).toBeGreaterThan(0)
    expect(admission?.reservationMicros).toBeLessThan(10_000)
  })

  test("keeps request estimate separate from missing-usage cost prediction", async () => {
    const key = await createApiKey("Predicted usage")
    const model = await configureTestPricing({ modelId: "predicted-model", gatewayModelId: "test/predicted", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })
    const first = await getBudgetRequestState(key.id, "test/predicted", model.id, { model: "test/predicted" }, 64)
    expect(first.estimatedCostMicros).toBeGreaterThan(0)
    expect(first.admission?.reservationMicros).toBeGreaterThan(0)

    for (const [index, costMicros] of [2_058, 2_060, 2_062].entries()) {
      await recordUsageEvent({
        id: `prediction-sample-${index}`,
        gatewayKeyId: key.id,
        providerModelId: model.id,
        pricingModelId: model.id,
        pricingVersionId: first.pricing!.id,
        gatewayModelId: "test/predicted",
        protocol: "openai-chat",
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        status: 200,
        durationMs: 1,
        inputTokens: 10,
        outputTokens: 2_048,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 2_058,
        costMicros,
        pricingConfidence: "exact",
        usageAvailable: true,
        usageCompleteness: "complete",
      }, null)
    }
    const second = await getBudgetRequestState(key.id, "test/predicted", model.id, { model: "test/predicted" }, 64)
    expect(second.estimatedCostMicros).toBeGreaterThan(first.estimatedCostMicros || 0)
    expect(second.estimatedCostSource).toBe("empirical")
    expect(second.predictionSampleCount).toBe(3)
    expect(second.admission?.reservationMicros).toBeGreaterThan(0)
  })

  test("sync usage invalidation leaves request prediction samples local", async () => {
    const key = await createApiKey("Local prediction samples")
    const model = await configureTestPricing({ modelId: "local-prediction-model", gatewayModelId: "test/local-prediction", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    const state = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId }, 64)
    for (const [index, costMicros] of [2_058, 2_060, 2_062].entries()) {
      await recordUsageEvent({
        id: `local-prediction-${index}`,
        gatewayKeyId: key.id,
        providerModelId: model.id,
        pricingModelId: model.id,
        pricingVersionId: state.pricing!.id,
        gatewayModelId: model.gatewayModelId,
        protocol: "openai-chat",
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        status: 200,
        durationMs: 1,
        inputTokens: 10,
        outputTokens: 2_048,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 2_058,
        costMicros,
        pricingConfidence: "exact",
        usageAvailable: true,
        usageCompleteness: "complete",
      }, null)
    }

    const localPrediction = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId }, 64)
    expect(localPrediction.estimatedCostSource).toBe("empirical")
    invalidateSyncUsage("analytics-tests")
    const afterSyncInvalidation = await getBudgetRequestState(key.id, model.gatewayModelId, model.id, { model: model.gatewayModelId }, 64)
    expect(afterSyncInvalidation.estimatedCostSource).toBe("empirical")
    expect(afterSyncInvalidation.estimatedCostMicros).toBe(localPrediction.estimatedCostMicros)
  })

  test("monetary prediction requires the same workspace, model and price version", async () => {
    const key = await createApiKey("Prediction isolation")
    const first = await configureTestPricing({ modelId: "a", gatewayModelId: "codex/shared", upstreamModel: "shared", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    const sibling = await configureTestPricing({ modelId: "b", gatewayModelId: "cx/shared", upstreamModel: "shared", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    const state = (model: typeof first) => getBudgetRequestState(key.id, model.gatewayModelId, model.id, { max_tokens: 10 }, 30)
    const sample = async (model: typeof first) => {
      for (let i = 0; i < 3; i++) await recordGatewayUsage({ gatewayKeyId: key.id, providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 100, output: 1, cached: 0, cacheCreation: 0 } })
    }
    const originalVersion = (await state(first)).pricing!.id
    await runInWorkspace({ id: "prediction-other" }, async () => {
      for (let i = 0; i < 3; i++) await recordUsageEvent({ id: `foreign-${i}`, gatewayKeyId: key.id, providerModelId: first.id, gatewayModelId: first.gatewayModelId, pricingModelId: first.id, pricingVersionId: originalVersion, protocol: "openai-chat", startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), status: 200, durationMs: 1, inputTokens: 100, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 101, costMicros: 101, pricingConfidence: "exact", usageAvailable: true, usageCompleteness: "complete" }, null)
    })
    expect((await state(first)).estimatedCostSource).toBe("bounded-formula")
    await sample(first)
    expect((await state(first)).estimatedCostSource).toBe("empirical")
    expect((await state(sibling)).estimatedCostSource).toBe("bounded-formula")
    await runInWorkspace({ id: "prediction-other" }, async () => {
      const other = await configureTestPricing({ modelId: "other", gatewayModelId: "codex/shared", upstreamModel: "shared", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
      expect((await state(other)).estimatedCostSource).toBe("bounded-formula")
      await sample(other)
      expect((await state(other)).estimatedCostSource).toBe("empirical")
    })
    const previous = (await state(first)).pricing!
    await saveModelPricingVersion({ modelId: first.id, rates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
    const next = await state(first)
    expect(next.estimatedCostSource).toBe("bounded-formula")
    expect(next.pricing!.id).not.toBe(previous.id)
    const event = await createGatewayUsageEvent({ gatewayKeyId: key.id, providerModelId: first.id, gatewayModelId: first.gatewayModelId, protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, assumedCostMicros: next.estimatedCostMicros, estimatedUsage: next.estimatedUsage }, next.pricing)
    expect(event).toMatchObject({ pricingModelId: first.id, pricingVersionId: next.pricing!.id, costSource: "reservation", costMicros: next.estimatedCostMicros })
  })

  test("uses OpenAI/Codex payload history before the generic missing-usage fallback", async () => {
    const key = await createApiKey("Payload calibrated")
    const model = await configureTestPricing({
      modelId: "payload-model",
      gatewayModelId: "gpt-5.6-sol",
      upstreamModel: "gpt-5.6-sol",
      inputMicrosPerMillion: 5_000_000,
      outputMicrosPerMillion: 30_000_000,
      cacheReadMicrosPerMillion: 500_000,
      cacheCreationMicrosPerMillion: 6_250_000,
    })

    for (const sample of [
      { requestBodyBytes: 1_000, input: 250, cached: 225, output: 100 },
      { requestBodyBytes: 2_000, input: 500, cached: 450, output: 200 },
      { requestBodyBytes: 3_000, input: 750, cached: 675, output: 300 },
    ]) {
      await recordGatewayUsage({
        gatewayKeyId: key.id,
        providerModelId: model.id,
        gatewayModelId: "gpt-5.6-sol",
        protocol: "openai-responses",
        startedAt: new Date().toISOString(),
        status: 200,
        durationMs: 1,
        requestBodyBytes: sample.requestBodyBytes,
        metrics: { input: sample.input, cached: sample.cached, cacheCreation: 0, output: sample.output },
      })
    }

    const state = await getBudgetRequestState(key.id, "gpt-5.6-sol", model.id, { model: "gpt-5.6-sol", max_output_tokens: 200 }, 2_000)
    expect(state.estimatedCostSource).toBe("payload-calibrated")
    expect(state.predictionMethod).toBe("openai-codex-payload-calibrated-p50")
    expect(state.predictionSampleCount).toBe(3)
    expect(state.estimatedCostMicros).toBe(6_475)
    expect(state.requestBodyBytes).toBe(2_000)
  })

  test("caps the no-history fallback instead of billing raw request bytes", async () => {
    const key = await createApiKey("Bounded missing usage")
    const model = await configureTestPricing({ modelId: "bounded-missing-model", gatewayModelId: "test/bounded-missing", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 100_000, cacheCreationMicrosPerMillion: 0 })
    const state = await getBudgetRequestState(key.id, "test/bounded-missing", model.id, { model: "test/bounded-missing" }, 100_000_000)
    expect(state.estimatedCostSource).toBe("bounded-formula")
    expect(state.estimatedCostMicros).toBe(2_000_000)
  })

  test("recognizes the chat-completions max_completion_tokens cap", async () => {
    const key = await createApiKey("Completion cap")
    const model = await configureTestPricing({ modelId: "completion-model", gatewayModelId: "test/completion", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })
    const admission = await getBudgetAdmission(key.id, "test/completion", model.id, { model: "test/completion", messages: [], max_completion_tokens: 3 }, 64)
    expect(admission?.reservationMicros).toBeLessThan(100)
  })

  test("retains the request estimate when successful usage metadata is missing", async () => {
    const key = await createApiKey("Missing usage")
    const model = await configureTestPricing({ modelId: "missing-usage-model", gatewayModelId: "test/missing-usage", upstreamModel: "upstream", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 })
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })
    const admission = await getBudgetAdmission(key.id, "test/missing-usage", model.id, { model: "test/missing-usage", input: "hello", max_output_tokens: 4 }, 64)
    expect(admission?.reservationMicros).toBeGreaterThan(0)

    await recordGatewayUsage({
      gatewayKeyId: key.id,
      providerModelId: model.id,
      gatewayModelId: "test/missing-usage",
      protocol: "openai-chat",
      startedAt: new Date().toISOString(),
      status: 200,
      durationMs: 1,
      assumedCostMicros: admission?.reservationMicros,
    })

    const budget = (await getBudgetRows()).find((row) => row.apiKeyId === key.id)
    expect(budget?.spentMicros).toBe(admission?.reservationMicros)
    const payload = await getDashboardPayload({ preset: "all" })
    expect(admission).toBeDefined()
    expect(payload.summary.costMicros).toBe(admission!.reservationMicros)
    expect(payload.summary.unpricedRequests).toBe(1)
  })
})
import "../../apps/console/src/server/composition"
