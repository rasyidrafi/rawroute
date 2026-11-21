import "../../apps/console/src/server/composition"
import { afterEach, expect, test } from "bun:test"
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
import { listUsageEvents, recordUsageEvent, resetAnalyticsForTests } from "../../packages/gateway-ai/src/server/analytics"
import { getPricingJob, saveModelPricingVersion } from "../../packages/gateway-ai/src/server/model-pricing"
import { upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import type { UsageEvent } from "../../packages/gateway-ai/src/contracts/domain"

const environment = { ...process.env }
let directory = ""
let started = false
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
  directory = mkdtempSync(join(tmpdir(), "repricing-lifecycle-"))
  const file = join(directory, "test.sqlite")
  process.env.SQLITE_PATH = file
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.NODE_ENV = "test"
  process.env.TIMEZONE = "UTC"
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
