import { afterEach, beforeEach, describe, expect } from "bun:test"
import { closeLocalDatabase, getDatabase } from "@rawroute/platform/server/database"
import { runWithoutWorkspace } from "@rawroute/platform/server/workspace-context"

import { saveModelEditor } from "../../packages/gateway-ai/src/server/model-configurations"
import { resolveGatewayModel } from "../../packages/gateway-ai/src/server/gateway/model-resolution"
import { createGatewayUsageEvent, getBudgetRequestState, getPricingForModel, resetAnalyticsForTests } from "../../packages/gateway-ai/src/server/analytics"
import { listModelPricingVersions, listPricingJobs } from "../../packages/gateway-ai/src/server/model-pricing"
import { _resetMemoryBackend, listProviderModels, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { testsInWorkspace } from "../helpers/workspace-test"

const test = testsInWorkspace("model-configurations")
const rates = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 2, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
const pricing = { rates, contextTiers: [], serviceTiers: [] }
const originalPath = process.env.SQLITE_PATH

beforeEach(() => { process.env.STORAGE_BACKEND = "memory"; _resetMemoryBackend(); resetAnalyticsForTests() })
afterEach(async () => {
  await closeLocalDatabase()
  process.env.STORAGE_BACKEND = "memory"
  if (originalPath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = originalPath
})

for (const backend of ["memory", "sqlite"] as const) describe(`${backend} model configuration transaction`, () => {
  test("model protocol overrides are local and stale or failed repricing never commits a draft", async () => {
    process.env.STORAGE_BACKEND = backend
    if (backend === "sqlite") process.env.SQLITE_PATH = ":memory:"
    const provider = await upsertProvider({ name: "Mixed", prefix: "mixed", baseUrl: "https://example.com/v1", protocol: "openai-chat", authType: "bearer" })
    const model = await saveModelEditor(provider.id, undefined, { name: "First", gatewayModelId: "first", upstreamModel: "first" }, { protocolOverride: "openai-responses", pricing })
    const sibling = await saveModelEditor(provider.id, undefined, { name: "Second", gatewayModelId: "second", upstreamModel: "second" }, {})
    expect((await resolveGatewayModel(model.id)).upstream?.protocol).toBe("openai-responses")
    expect((await resolveGatewayModel(sibling.id)).upstreamProtocol).toBe("openai-chat")
    const [version] = await listModelPricingVersions(model.id)
    const changed = { pricing: { ...pricing, rates: { ...rates, inputMicrosPerMillion: 7 } } }
    await expect(saveModelEditor(provider.id, model.id, { name: "Wrong" }, changed, "stale")).rejects.toThrow()
    await expect(saveModelEditor(provider.id, model.id, { name: "Wrong" }, {}, "stale")).rejects.toThrow()
    // A null initial version cannot be repriced, and never matches a stale id.
    await expect(saveModelEditor(provider.id, sibling.id, { name: "Wrong" }, {}, null)).rejects.toThrow("Add pricing before repricing history.")
    await expect(saveModelEditor(provider.id, sibling.id, { name: "Wrong" }, {}, "stale")).rejects.toThrow("Pricing changed since this editor opened.")
    // A null initial version is valid when the same save adds the first pricing version.
    await saveModelEditor(provider.id, sibling.id, {}, { pricing }, null)
    const [siblingVersion] = await listModelPricingVersions(sibling.id)
    const siblingJobs = () => listPricingJobs().then(jobs => jobs.filter(job => job.modelId === sibling.id))
    expect(await siblingJobs()).toContainEqual(expect.objectContaining({ versionId: siblingVersion.id }))
    // Once a version exists, a null expected version is stale and cannot commit.
    await expect(saveModelEditor(provider.id, sibling.id, {}, {}, null)).rejects.toThrow("Pricing changed since this editor opened.")
    expect(await listModelPricingVersions(sibling.id)).toHaveLength(1)
    expect(await siblingJobs()).toHaveLength(1)
    expect((await listProviderModels(provider.id)).find(entry => entry.id === sibling.id)?.name).toBe("Second")
    // Repricing without changing pricing queues against the active version and commits the draft.
    await saveModelEditor(provider.id, model.id, { name: "Renamed" }, {}, version.id)
    expect((await listProviderModels(provider.id)).find(entry => entry.id === model.id)?.name).toBe("Renamed")
    await saveModelEditor(provider.id, model.id, {}, { pricing }, version.id)
    expect(await listModelPricingVersions(model.id)).toHaveLength(1)
    const jobs = (await listPricingJobs()).filter(job => job.modelId === model.id)
    expect(jobs).toHaveLength(2)
    expect(jobs.map(job => job.versionId)).toEqual([version.id, version.id])
    if (backend === "sqlite") {
      getDatabase().run("CREATE TRIGGER reject_job BEFORE INSERT ON rawroute_documents WHEN NEW.collection_path LIKE '%modelPricingJobs' BEGIN SELECT RAISE(ABORT, 'job unavailable'); END")
      try { await expect(saveModelEditor(provider.id, model.id, { name: "Wrong" }, changed, version.id)).rejects.toThrow("job unavailable") }
      finally { getDatabase().run("DROP TRIGGER reject_job") }
    }
    expect((await listPricingJobs()).filter(job => job.modelId === model.id && job.versionId !== version.id)).toHaveLength(0)
    expect(await listModelPricingVersions(model.id)).toHaveLength(1)
    expect((await listProviderModels(provider.id)).find(entry => entry.id === model.id)?.name).toBe("Renamed")
    await saveModelEditor(provider.id, model.id, {}, { protocolOverride: null })
    expect((await resolveGatewayModel(model.id)).upstreamProtocol).toBe("openai-chat")
  })
  test("editor pricing immediately controls estimates and measured spend independently", async () => {
    process.env.STORAGE_BACKEND = backend
    if (backend === "sqlite") process.env.SQLITE_PATH = ":memory:"
    const provider = await upsertProvider({ name: "Owner", prefix: "owner", baseUrl: "https://example.com", protocol: "openai-chat", authType: "bearer" })
    const a = await upsertModel(provider.id, { name: "A", gatewayModelId: "owner/a", upstreamModel: "a" })
    const b = await upsertModel(provider.id, { name: "B", gatewayModelId: "owner/b", upstreamModel: "b" })
    expect(await getPricingForModel(a.gatewayModelId, a.id)).toBeUndefined()
    const schedule = { ...pricing, rates: { ...rates, inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000 } }
    await saveModelEditor(provider.id, a.id, {}, { pricing: schedule })
    await saveModelEditor(provider.id, b.id, {}, { pricing: schedule })
    const state = () => getBudgetRequestState("key", a.gatewayModelId, a.id, { model: a.gatewayModelId, max_tokens: 10 }, 100)
    const before = await state()
    const usage = () => createGatewayUsageEvent({ gatewayKeyId: "key", providerModelId: a.id, gatewayModelId: a.gatewayModelId, protocol: "openai-chat", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 10, output: 0 } })
    const first = await usage()
    await saveModelEditor(provider.id, a.id, {}, { pricing: { ...schedule, rates: { ...schedule.rates, inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 2_000_000 } } })
    const after = await state()
    const second = await usage()
    expect(after.estimatedCostMicros).toBeGreaterThan(before.estimatedCostMicros!)
    expect(first.costMicros).toBe(10)
    expect(second.costMicros).toBe(20)
    expect(second.pricingModelId).toBe(a.id)
    expect(second.pricingVersionId).not.toBe(first.pricingVersionId)
    expect((await getPricingForModel(b.gatewayModelId, b.id))?.inputMicrosPerMillion).toBe(1_000_000)
    expect(await getPricingForModel(a.gatewayModelId, "wrong-id")).toBeUndefined()
  })
})

test("requires workspace scope", async () => {
  await runWithoutWorkspace(async () => { await expect(saveModelEditor("provider", undefined, {}, {})).rejects.toThrow("Workspace scope") })
})
