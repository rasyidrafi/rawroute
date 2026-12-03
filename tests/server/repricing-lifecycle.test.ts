import "../../apps/console/src/server/composition"
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeLocalDatabase, getSqliteDatabase } from "@rawroute/platform/server/database"
import { drainBackgroundTasks } from "@rawroute/platform/server/background-tasks"
import { createWorkspace } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { aiServer } from "../../packages/gateway-ai/src/server/integration"
import { admitGatewayExecution, resumeGatewayExecutions } from "../../packages/gateway-ai/src/server/gateway/admission"
import { getBudgetRows, listUsageEvents, recordUsageEvent, repriceExactUsageEvent, resetAnalyticsForTests, upsertBudget } from "../../packages/gateway-ai/src/server/analytics"
import { getPricingJob, saveModelPricingVersion } from "../../packages/gateway-ai/src/server/model-pricing"
import { createApiKey, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { POST as proxyRequest } from "../../packages/gateway-ai/src/server/routes/v1/proxy"
import type { UsageEvent } from "../../packages/gateway-ai/src/contracts/domain"

const environment = { ...process.env }
let directory = ""
let file: string
let started = false
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "repricing-lifecycle-"))
  file = join(directory, "test.sqlite")
  process.env.SQLITE_PATH = file
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.NODE_ENV = "test"
  process.env.TIMEZONE = "UTC"
})
afterEach(async () => {
  await drainBackgroundTasks()
  if (started) await aiServer.stop()
  resumeGatewayExecutions()
  await closeLocalDatabase()
  resetAnalyticsForTests()
  if (directory) rmSync(directory, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key]
  Object.assign(process.env, environment)
})

test("AI startup resumes an interrupted persisted repricing job and shutdown drains it", async () => {
  const workspace = await createWorkspace("Repricing recovery")
  const { model, version } = await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Synthetic", prefix: "synthetic", baseUrl: "https://offline.invalid", protocol: "openai-chat", authType: "none", headers: {}, enabled: true })
    const model = await upsertModel(provider.id, { id: "model", name: "Model", gatewayModelId: "synthetic/model", upstreamModel: "model" })
    const version = await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
    const usage = (id: string): UsageEvent => ({ id, gatewayKeyId: "key", providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-chat", startedAt: "2020-01-01T00:00:00.000Z", completedAt: "2020-01-01T00:00:00.000Z", status: 200, durationMs: 1, inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 1, totalTokens: 12, costMicros: 20, pricingConfidence: "exact", usageAvailable: true, usageCompleteness: "complete" })
    // The first write committed before a crash, but its checkpoint did not.
    await recordUsageEvent({ ...usage("first"), costMicros: 14, costSource: "configured-pricing", pricingModelId: model.id, pricingVersionId: version.id })
    await recordUsageEvent(usage("second"))
    return { model, version }
  })
  const now = new Date().toISOString()
  const job = { id: "interrupted", modelId: model.id, groupId: "", versionId: version.id, status: "running", totalEvents: 2, processedEvents: 0, repricingCheckpoint: 0, updatedAt: now }
  const manifest = { kind: "model", frozenTargets: ["first", "second"].map(eventId => ({ eventId, modelId: model.id })), frozenVersions: [{ modelId: model.id, versionId: version.id }], frozenCutoff: now }
  const database = getSqliteDatabase()
  await database.runTransaction(async transaction => { transaction.create(database.collection(`rawroute_workspaces/${workspace.id}/modelPricingJobs`).doc(job.id), job); transaction.create(database.collection(`rawroute_workspaces/${workspace.id}/modelPricingJobManifests`).doc(job.id), manifest) })
  await closeLocalDatabase()
  resetAnalyticsForTests()

  await aiServer.start()
  started = true
  // Match console shutdown ordering: drain retained workspace tasks before AI stop.
  await drainBackgroundTasks()
  await aiServer.stop()
  started = false
  expect(() => admitGatewayExecution()).toThrow("shutting down")
  expect(globalThis.__rawrouteBackgroundTasks?.pending.size).toBe(0)
  await runInWorkspace(workspace, async () => {
    expect(await getPricingJob(job.id)).toMatchObject({ status: "completed", processedEvents: 2, totalEvents: 2 })
    const events = await listUsageEvents()
    expect(events.map(event => event.costMicros)).toEqual([14, 14])
    expect(events.every(event => event.pricingModelId === model.id && event.pricingVersionId === version.id)).toBe(true)
  })
  await closeLocalDatabase()
  const db = new Database(file, { readonly: true })
  try {
    const buckets = db.query<{ requests: number; costMicros: number }, [string]>("SELECT requests, costMicros FROM usage_buckets WHERE workspaceId = ? ORDER BY granularity").all(workspace.id)
    expect(buckets).toEqual([{ requests: 2, costMicros: 28 }, { requests: 2, costMicros: 28 }])
  } finally { db.close() }
})

test("converted request tier and budget spend survive SQLite reopen and repricing", async () => {
  const workspace = await createWorkspace("Converted request pricing")
  const rates = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
  const { model, version, key } = await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Anthropic", prefix: "anthropic", baseUrl: "https://offline.invalid", protocol: "anthropic-messages", authType: "none", enabled: true })
    const model = await upsertModel(provider.id, { name: "Claude", gatewayModelId: "anthropic/claude", upstreamModel: "claude", enabled: true })
    const version = await saveModelPricingVersion({ modelId: model.id, rates, contextTiers: [], serviceTiers: [] })
    const key = await createApiKey("Chat key")
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1000, enabled: true })
    return { model, version, key }
  })
  const fetchTarget: { fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> } = globalThis
  const upstream = spyOn(fetchTarget, "fetch").mockImplementation(async () => Response.json({
    id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: "end_turn",
    usage: { input_tokens: 2, output_tokens: 1, speed: "standard" },
  }))
  try {
    const response = await proxyRequest(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: model.gatewayModelId, messages: [{ role: "user", content: "Hello" }], max_tokens: 16, service_tier: "priority" }),
    }))
    expect(response.status).toBe(200)
    await response.text()
    expect(upstream).toHaveBeenCalledTimes(1)
  } finally {
    upstream.mockRestore()
  }

  await closeLocalDatabase()
  resetAnalyticsForTests()
  await runInWorkspace(workspace, async () => {
    const to = new Date(Date.now() + 60_000).toISOString()
    const metadata = { protocolConverted: true, requestedServiceTier: "priority", sentServiceTier: "auto", effectiveServiceTier: "default", costMicros: 3 }
    const events = await listUsageEvents(undefined, to)
    expect(events).toMatchObject([{ ...metadata, pricingVersionId: version.id }])
    expect((await getBudgetRows()).find(row => row.apiKeyId === key.id)?.spentMicros).toBe(3)

    const replacement = await saveModelPricingVersion({ modelId: model.id, rates: { ...rates, outputMicrosPerMillion: 4_000_000 }, contextTiers: [], serviceTiers: [] })
    expect(await repriceExactUsageEvent({ eventId: events[0]!.id, modelId: model.id, versionId: replacement.id })).toBe("updated")
    expect(await listUsageEvents(undefined, to)).toMatchObject([{ ...metadata, costMicros: 6, pricingVersionId: replacement.id }])
    expect((await getBudgetRows()).find(row => row.apiKeyId === key.id)?.spentMicros).toBe(6)
  })
})
