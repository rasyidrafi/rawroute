import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeLocalDatabase, getDatabase, getSqliteDatabase } from "../../packages/platform/src/server/database"
import { drainBackgroundTasks } from "../../packages/platform/src/server/background-tasks"
import { runInWorkspace } from "../../packages/platform/src/server/workspace-context"
import { initializeAiPersistence } from "../../packages/gateway-ai/src/server/local-db"
import { listUsageEvents, recordUsageEvent, repriceExactUsageEvent, resetAnalyticsForTests } from "../../packages/gateway-ai/src/server/analytics"
import { _resetMemoryBackend, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import {
  configureRepricingPaceForTests,
  createModelRepricingJob,
  getPricingJob,
  listPricingJobs,
  prepareRepricingTargets,
  releaseRepricingClaimForTests,
  releaseRepricingPaceForTests,
  resetModelPricingForTests,
  runPendingRepricingJobs,
  saveModelPricingVersion,
  setRepricingClaimGateForTests,
  setRepricingPaceGateForTests,
  stageRepricingJob,
  stageSupersedingRepricingJobInMemory,
  stageSupersedingRepricingJobInTransaction,
} from "../../packages/gateway-ai/src/server/model-pricing"
import { saveModelEditor } from "../../packages/gateway-ai/src/server/model-configurations"
import type { UsageEvent } from "../../packages/gateway-ai/src/contracts/domain"

initializeAiPersistence()

const environment = { ...process.env }
let directory = ""
let file = ""
let runner: Promise<unknown> | undefined

beforeEach(async () => {
  runner = undefined
  await closeLocalDatabase()
  directory = mkdtempSync(join(tmpdir(), "repricing-supersession-"))
  file = join(directory, "test.sqlite")
  process.env.SQLITE_PATH = file
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.NODE_ENV = "test"
  process.env.TIMEZONE = "UTC"
  _resetMemoryBackend()
  resetAnalyticsForTests()
  setRepricingPaceGateForTests(undefined)
  setRepricingClaimGateForTests(undefined)
  configureRepricingPaceForTests({ batchSize: 1, delayMs: 1 })
})

afterEach(async () => {
  releaseRepricingClaimForTests()
  releaseRepricingPaceForTests()
  configureRepricingPaceForTests(undefined)
  setRepricingPaceGateForTests(undefined)
  setRepricingClaimGateForTests(undefined)
  if (runner) await Promise.allSettled([runner])
  runner = undefined
  await drainBackgroundTasks()
  await closeLocalDatabase()
  if (directory) rmSync(directory, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key]
  Object.assign(process.env, environment)
})

function event(id: string, modelId: string): UsageEvent {
  return { id, gatewayKeyId: "key", providerModelId: modelId, gatewayModelId: `synthetic/${modelId}`, protocol: "openai-chat", startedAt: "2020-01-01T00:00:00.000Z", completedAt: "2020-01-01T00:00:00.000Z", status: 200, durationMs: 100, inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 1, totalTokens: 12, costMicros: 20, pricingConfidence: "exact", usageAvailable: true, usageCompleteness: "complete" }
}

const baseRates = { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }

async function setupModel(name: string, inputMicros: number) {
  const prefix = name.replace(/[^a-z0-9]+/gi, "-")
  const provider = await upsertProvider({ name: `Provider ${name}`, prefix, baseUrl: "https://offline.invalid", protocol: "openai-chat", authType: "none", headers: {}, enabled: true })
  const model = await upsertModel(provider.id, { name, gatewayModelId: `${prefix}/${name}`, upstreamModel: name })
  const version = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: inputMicros }, contextTiers: [], serviceTiers: [] })
  return { provider, model, version }
}

async function stageQueuedJob(modelId: string, versionId: string, targets?: Awaited<ReturnType<typeof prepareRepricingTargets>>["targets"]) {
  const prepared = await prepareRepricingTargets(modelId)
  const trimmed = targets ? { ...prepared, targets } : prepared
  await getSqliteDatabase().runTransaction(async transaction => { stageRepricingJob(modelId, versionId, trimmed, transaction) })
  return trimmed
}

function readJob(workspaceId: string, jobId: string) {
  const database = new Database(file, { readonly: true })
  try {
    const row = database.query<{ data: string }, [string, string]>("SELECT data FROM rawroute_documents WHERE collection_path=? AND document_id=?").get(`rawroute_workspaces/${workspaceId}/modelPricingJobs`, jobId)
    return row && JSON.parse(row.data)
  } finally { database.close() }
}

function readDocument(workspaceId: string, collection: string, id: string) {
  const database = new Database(file, { readonly: true })
  try {
    const row = database.query<{ data: string }, [string, string]>("SELECT data FROM rawroute_documents WHERE collection_path=? AND document_id=?").get(`rawroute_workspaces/${workspaceId}/${collection}`, id)
    return row && JSON.parse(row.data)
  } finally { database.close() }
}

function writeRaw(workspaceId: string, collection: string, id: string, data: object) {
  return getSqliteDatabase().collection(`rawroute_workspaces/${workspaceId}/${collection}`).doc(id).set(data)
}

function waitForGate() {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  setRepricingPaceGateForTests({ idle: release })
  return held
}

test("create request supersedes queued work and recalculates every old target", async () => {
  await runInWorkspace({ id: "supersede-create", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("create", 2_000_000)
    await recordUsageEvent(event("a", model.id))
    await recordUsageEvent(event("b", model.id))
    // Stage without scheduling: the first request is still queued.
    const first = await stageQueuedJob(model.id, version.id)
    expect(readJob("supersede-create", first.id).status).toBe("queued")
    const newer = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    const job = await createModelRepricingJob(model.id, newer.id)
    const superseded = await getPricingJob(first.id)
    expect(superseded).toMatchObject({ status: "superseded", totalEvents: 2, processedEvents: 0 })
    expect(superseded?.completedAt).toBeTruthy()
    expect(job.versionId).toBe(newer.id)
    expect(job.id).not.toBe(first.id)
    await runPendingRepricingJobs()
    expect(await getPricingJob(job.id)).toMatchObject({ status: "completed", totalEvents: 2, processedEvents: 2 })
    const events = await listUsageEvents()
    expect(events.every(entry => entry.pricingVersionId === newer.id)).toBe(true)
    expect(readJob("supersede-create", first.id)).toMatchObject({ status: "superseded", repricingCheckpoint: 0 })
  })
})

test("save and reprice supersedes queued work in the model commit, and rollback preserves it", async () => {
  await runInWorkspace({ id: "supersede-save", storageMode: "scoped" }, async () => {
    const { provider, model, version } = await setupModel("save", 2_000_000)
    await recordUsageEvent(event("a", model.id))
    const first = await stageQueuedJob(model.id, version.id)
    const changed = { rates: { ...baseRates, inputMicrosPerMillion: 8_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] }
    // Fail the job insert after the supersession update was staged; the whole
    // transaction must roll back and leave the queued request untouched.
    getDatabase().run("CREATE TRIGGER reject_superseding_job BEFORE INSERT ON rawroute_documents WHEN NEW.collection_path LIKE '%modelPricingJobs' BEGIN SELECT RAISE(ABORT, 'job unavailable'); END")
    try {
      await expect(saveModelEditor(provider.id, model.id, {}, { pricing: changed }, version.id)).rejects.toThrow("job unavailable")
    } finally { getDatabase().run("DROP TRIGGER reject_superseding_job") }
    expect(readJob("supersede-save", first.id)).toMatchObject({ status: "queued", repricingCheckpoint: 0 })
    expect((await listPricingJobs()).filter(job => job.modelId === model.id)).toHaveLength(1)
    await saveModelEditor(provider.id, model.id, {}, { pricing: changed }, version.id)
    const jobs = (await listPricingJobs()).filter(job => job.modelId === model.id)
    expect(jobs.filter(job => job.status === "superseded")).toHaveLength(1)
    const active = jobs.find(job => job.status !== "superseded")!
    expect(active.versionId).not.toBe(version.id)
    await runPendingRepricingJobs()
    expect(await getPricingJob(active.id)).toMatchObject({ status: "completed", processedEvents: 1 })
    expect(readJob("supersede-save", first.id)).toMatchObject({ status: "superseded", repricingCheckpoint: 0 })
  })
})

test("concurrent commits serialize so exactly one request stays active", async () => {
  await runInWorkspace({ id: "supersede-concurrent", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("concurrent", 2_000_000)
    await recordUsageEvent(event("c0", model.id))
    const newer = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    const first = await prepareRepricingTargets(model.id)
    const second = await prepareRepricingTargets(model.id)
    // The transaction queue is FIFO: both commits succeed, and only the later
    // committed request remains active.
    await Promise.all([
      getSqliteDatabase().runTransaction(async transaction => { await stageSupersedingRepricingJobInTransaction(transaction, model.id, version.id, first) }),
      getSqliteDatabase().runTransaction(async transaction => { await stageSupersedingRepricingJobInTransaction(transaction, model.id, newer.id, second) }),
    ])
    expect(await getPricingJob(first.id)).toMatchObject({ status: "superseded" })
    expect(await getPricingJob(second.id)).toMatchObject({ status: "queued", versionId: newer.id })
  })
})

test("concurrent enqueue requests converge on one winner without losing targets", async () => {
  await runInWorkspace({ id: "supersede-enqueue-race", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("enqueue-race", 2_000_000)
    await recordUsageEvent(event("e0", model.id))
    await recordUsageEvent(event("e1", model.id))
    const newer = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    waitForGate()
    let winnerId = ""
    try {
      await Promise.all([createModelRepricingJob(model.id, version.id), createModelRepricingJob(model.id, newer.id)])
      const jobs = await listPricingJobs()
      const superseded = jobs.filter(job => job.status === "superseded")
      const remaining = jobs.filter(job => job.status !== "superseded")
      expect(superseded).toHaveLength(1)
      expect(remaining).toHaveLength(1)
      winnerId = remaining[0]!.id
      expect(remaining[0]!.versionId).not.toBe(superseded[0]!.versionId)
      expect(readJob("supersede-enqueue-race", superseded[0]!.id)).toMatchObject({ status: "superseded" })
    } finally {
      releaseRepricingPaceForTests()
      await drainBackgroundTasks()
    }
    await runPendingRepricingJobs()
    const winner = await getPricingJob(winnerId)
    expect(winner).toMatchObject({ status: "completed", processedEvents: 2 })
    expect((await listUsageEvents()).every(entry => entry.pricingVersionId === winner?.versionId)).toBe(true)
  })
})

test("a running worker cannot write events or progress after a newer commit", async () => {
  await runInWorkspace({ id: "supersede-race", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("race", 2_000_000)
    for (const id of ["r0", "r1", "r2"]) await recordUsageEvent(event(id, model.id))
    const first = await stageQueuedJob(model.id, version.id)
    const held = waitForGate()
    runner = runPendingRepricingJobs()
    const gateHeld = await Promise.race([held.then(() => true), runner.then(() => false)])
    expect(gateHeld).toBe(true)
    // The worker is held after exactly one committed event.
    expect(readJob("supersede-race", first.id)).toMatchObject({ status: "running", repricingCheckpoint: 1 })
    const newer = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    const second = await createModelRepricingJob(model.id, newer.id)
    expect(readJob("supersede-race", first.id).status).toBe("superseded")
    releaseRepricingPaceForTests()
    await runner
    expect(readJob("supersede-race", first.id)).toMatchObject({ status: "superseded", repricingCheckpoint: 1, processedEvents: 1 })
    expect(await getPricingJob(second.id)).toMatchObject({ status: "completed", totalEvents: 3, processedEvents: 3 })
    const events = await listUsageEvents()
    expect(events.every(entry => entry.pricingVersionId === newer.id)).toBe(true)
    // A restart never resurrects terminal superseded work.
    resetModelPricingForTests()
    await runPendingRepricingJobs()
    expect(readJob("supersede-race", first.id)).toMatchObject({ status: "superseded", repricingCheckpoint: 1 })
    expect(await getPricingJob(second.id)).toMatchObject({ status: "completed", processedEvents: 3 })
  })
})

test("a successful fenced reprice advances the budget window atomically", async () => {
  await runInWorkspace({ id: "supersede-budget-positive", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("budget-positive", 2_000_000)
    await recordUsageEvent(event("budget-positive-event", model.id))
    await writeRaw("supersede-budget-positive", "budgets", "key", { apiKeyId: "key", weeklyLimitMicros: 1_000_000, enabled: true, updatedAt: "2020-01-01T00:00:00.000Z" })
    await writeRaw("supersede-budget-positive", "budgetWindows", "current", { start: "2020-01-06T00:00:00.000Z", end: "2020-01-13T00:00:00.000Z", anchor: "custom", codexAccountId: null, bypassLimits: false, bypassSessionId: null, bypassAutoDeactivateAtWindowEnd: false, updatedAt: "2020-01-01T00:00:00.000Z" })
    const job = await stageQueuedJob(model.id, version.id)
    await runPendingRepricingJobs()
    expect(await getPricingJob(job.id)).toMatchObject({ status: "completed", processedEvents: 1 })
    expect(readDocument("supersede-budget-positive", "usageEvents", "budget-positive-event")?.pricingVersionId).toBe(version.id)
    const window = readDocument("supersede-budget-positive", "budgetWindows", "current")
    expect(window.updatedAt).not.toBe("2020-01-01T00:00:00.000Z")
    expect(window).toMatchObject({ start: "2020-01-06T00:00:00.000Z", end: "2020-01-13T00:00:00.000Z", anchor: "custom", codexAccountId: null, bypassLimits: false, bypassSessionId: null, bypassAutoDeactivateAtWindowEnd: false })
  })
})

test("a memory worker stops at a newer commit without stale progress", async () => {
  process.env.STORAGE_BACKEND = "memory"
  _resetMemoryBackend()
  resetAnalyticsForTests()
  await runInWorkspace({ id: "supersede-memory-race", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("memory-race", 2_000_000)
    for (const id of ["mr0", "mr1", "mr2"]) await recordUsageEvent(event(id, model.id))
    const first = await prepareRepricingTargets(model.id)
    stageRepricingJob(model.id, version.id, first)
    const held = waitForGate()
    runner = runPendingRepricingJobs()
    expect(await Promise.race([held.then(() => true), runner.then(() => false)])).toBe(true)
    expect(await getPricingJob(first.id)).toMatchObject({ status: "running", processedEvents: 1 })
    const newer = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    const job = await createModelRepricingJob(model.id, newer.id)
    expect(await getPricingJob(first.id)).toMatchObject({ status: "superseded", processedEvents: 1 })
    releaseRepricingPaceForTests()
    await runner
    expect(await getPricingJob(first.id)).toMatchObject({ status: "superseded", processedEvents: 1 })
    expect(await getPricingJob(job.id)).toMatchObject({ status: "completed", processedEvents: 3 })
    expect((await listUsageEvents()).every(entry => entry.pricingVersionId === newer.id)).toBe(true)
  })
})

test("a stale claim cannot start after a handoff published a newer generation", async () => {
  await runInWorkspace({ id: "supersede-claim-gap", storageMode: "scoped" }, async () => {
    const b = await setupModel("claim-b", 3_000_000)
    const newerB = await saveModelPricingVersion({ modelId: b.model.id, rates: { ...baseRates, inputMicrosPerMillion: 7_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    await recordUsageEvent(event("b0", b.model.id))
    // The worker selects this queued B request first.
    await writeRaw("supersede-claim-gap", "modelPricingJobManifests", "claim-later", { kind: "model", frozenCutoff: "2020-01-03T00:00:00.000Z", frozenTargets: [{ eventId: "b0", modelId: b.model.id }], frozenVersions: [{ modelId: b.model.id, versionId: b.version.id }] })
    await writeRaw("supersede-claim-gap", "modelPricingJobs", "claim-later", { id: "claim-later", modelId: b.model.id, versionId: b.version.id, status: "queued", totalEvents: 1, processedEvents: 0, repricingCheckpoint: 0, updatedAt: "2020-01-03T00:00:00.000Z" })
    const idle = new Promise<void>(resolve => setRepricingClaimGateForTests({ idle: resolve }))
    runner = runPendingRepricingJobs()
    expect(await Promise.race([idle.then(() => true), runner.then(() => false)])).toBe(true)
    // The selected job has been read but not claimed. A newer B request
    // supersedes it and publishes a newer generation in the after-commit callback.
    const jobB = await createModelRepricingJob(b.model.id, newerB.id)
    expect(readJob("supersede-claim-gap", "claim-later").status).toBe("superseded")
    releaseRepricingClaimForTests()
    await runner
    expect(await getPricingJob("claim-later")).toMatchObject({ status: "superseded", processedEvents: 0 })
    expect(await getPricingJob(jobB.id)).toMatchObject({ status: "completed", processedEvents: 1 })
    const events = new Map((await listUsageEvents()).map(entry => [entry.id, entry]))
    expect(events.get("b0")?.pricingVersionId).toBe(newerB.id)
  })
})

test("a job enqueued while another is running is re-selected instead of being dropped by the stale snapshot", async () => {
  await runInWorkspace({ id: "supersede-selection", storageMode: "scoped" }, async () => {
    const u = await setupModel("selection-u", 1_000_000)
    const a = await setupModel("selection-a", 2_000_000)
    const b = await setupModel("selection-b", 3_000_000)
    const newerB = await saveModelPricingVersion({ modelId: b.model.id, rates: { ...baseRates, inputMicrosPerMillion: 7_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    const newerA = await saveModelPricingVersion({ modelId: a.model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    for (const id of ["u0", "u1", "a0", "b0"]) await recordUsageEvent(event(id, id.startsWith("u") ? u.model.id : id.startsWith("a") ? a.model.id : b.model.id))
    await writeRaw("supersede-selection", "modelPricingJobManifests", "first", { kind: "model", frozenCutoff: "2020-01-01T00:00:00.000Z", frozenTargets: [{ eventId: "u0", modelId: u.model.id }, { eventId: "u1", modelId: u.model.id }], frozenVersions: [{ modelId: u.model.id, versionId: u.version.id }] })
    await writeRaw("supersede-selection", "modelPricingJobs", "first", { id: "first", modelId: u.model.id, versionId: u.version.id, status: "queued", totalEvents: 2, processedEvents: 0, repricingCheckpoint: 0, updatedAt: "2020-01-01T00:00:00.000Z" })
    // A later overlapping B request is already queued when the worker starts.
    await writeRaw("supersede-selection", "modelPricingJobManifests", "later-b", { kind: "model", frozenCutoff: "2020-01-03T00:00:00.000Z", frozenTargets: [{ eventId: "b0", modelId: b.model.id }], frozenVersions: [{ modelId: b.model.id, versionId: newerB.id }] })
    await writeRaw("supersede-selection", "modelPricingJobs", "later-b", { id: "later-b", modelId: b.model.id, versionId: newerB.id, status: "queued", totalEvents: 1, processedEvents: 0, repricingCheckpoint: 0, updatedAt: "2020-01-03T00:00:00.000Z" })
    const held = waitForGate()
    runner = runPendingRepricingJobs()
    expect(await Promise.race([held.then(() => true), runner.then(() => false)])).toBe(true)
    expect(readJob("supersede-selection", "first")).toMatchObject({ status: "running", repricingCheckpoint: 1 })
    // While the first job is paused, another model request is enqueued and
    // publishes a new worker generation.
    const jobA = await createModelRepricingJob(a.model.id, newerA.id)
    releaseRepricingPaceForTests()
    await runner
    expect(await getPricingJob("first")).toMatchObject({ status: "completed", processedEvents: 2 })
    expect(await getPricingJob("later-b")).toMatchObject({ status: "completed", processedEvents: 1 })
    expect(await getPricingJob(jobA.id)).toMatchObject({ status: "completed", processedEvents: 1 })
    const events = new Map((await listUsageEvents()).map(entry => [entry.id, entry]))
    expect(events.get("a0")?.pricingVersionId).toBe(newerA.id)
    expect(events.get("b0")?.pricingVersionId).toBe(newerB.id)
  })
})

test("a same-model job without a manifest rejects the request atomically", async () => {
  await runInWorkspace({ id: "supersede-missing-manifest", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("missing-manifest", 2_000_000)
    await recordUsageEvent(event("m0", model.id))
    await writeRaw("supersede-missing-manifest", "modelPricingJobs", "orphan", { id: "orphan", modelId: model.id, versionId: version.id, status: "queued", totalEvents: 1, processedEvents: 0, repricingCheckpoint: 0, updatedAt: "2020-01-02T00:00:00.000Z" })
    await expect(createModelRepricingJob(model.id, version.id)).rejects.toThrow("without its manifest")
    expect(readJob("supersede-missing-manifest", "orphan")).toMatchObject({ status: "queued", repricingCheckpoint: 0 })
    expect(await listPricingJobs()).toHaveLength(1)
    expect((await listUsageEvents())[0]?.pricingVersionId).toBeUndefined()
  })
})

test("staging validates the model and version at the write boundary", async () => {
  await runInWorkspace({ id: "supersede-validate", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("validate", 2_000_000)
    await recordUsageEvent(event("v0", model.id))
    const prepared = await prepareRepricingTargets(model.id)
    await expect(getSqliteDatabase().runTransaction(transaction => stageSupersedingRepricingJobInTransaction(transaction, "missing-model", version.id, prepared))).rejects.toThrow("Local model not found.")
    await expect(getSqliteDatabase().runTransaction(transaction => stageSupersedingRepricingJobInTransaction(transaction, model.id, "missing-version", prepared))).rejects.toThrow("Model pricing version not found.")
    expect(await listPricingJobs()).toHaveLength(0)
  })
})

test("a pending replacement survives a real SQLite reopen", async () => {
  await runInWorkspace({ id: "reopen-replace", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("reopen-replace", 2_000_000)
    await recordUsageEvent(event("p0", model.id))
    await recordUsageEvent(event("p1", model.id))
    const first = await stageQueuedJob(model.id, version.id)
    const newer = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    const prepared = await prepareRepricingTargets(model.id)
    await getSqliteDatabase().runTransaction(transaction => stageSupersedingRepricingJobInTransaction(transaction, model.id, newer.id, prepared))
    expect(readJob("reopen-replace", first.id)).toMatchObject({ status: "superseded", repricingCheckpoint: 0 })
    expect(readJob("reopen-replace", prepared.id)).toMatchObject({ status: "queued", processedEvents: 0 })
    await closeLocalDatabase()
    resetModelPricingForTests()
    await runPendingRepricingJobs()
    expect(await getPricingJob(prepared.id)).toMatchObject({ status: "completed", processedEvents: 2 })
    expect(readJob("reopen-replace", first.id)).toMatchObject({ status: "superseded", repricingCheckpoint: 0 })
    expect((await listUsageEvents()).every(entry => entry.pricingVersionId === newer.id)).toBe(true)
  })
})

test("identical model IDs in another workspace are untouched", async () => {
  let modelId = ""
  let versionId = ""
  await runInWorkspace({ id: "same-id-b", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("same-id", 2_000_000)
    modelId = model.id
    versionId = version.id
    await recordUsageEvent(event("same", model.id))
  })
  await runInWorkspace({ id: "same-id-a", storageMode: "scoped" }, async () => {
    await writeRaw("same-id-a", "modelPricingJobManifests", "foreign", { kind: "model", frozenCutoff: "2020-01-02T00:00:00.000Z", frozenTargets: [], frozenVersions: [{ modelId, versionId }] })
    await writeRaw("same-id-a", "modelPricingJobs", "foreign", { id: "foreign", modelId, versionId, status: "queued", totalEvents: 0, processedEvents: 0, repricingCheckpoint: 0, updatedAt: "2020-01-02T00:00:00.000Z" })
  })
  await runInWorkspace({ id: "same-id-b", storageMode: "scoped" }, async () => {
    await createModelRepricingJob(modelId, versionId)
  })
  await runInWorkspace({ id: "same-id-a", storageMode: "scoped" }, async () => {
    expect(readJob("same-id-a", "foreign")).toMatchObject({ status: "queued" })
    expect(await listPricingJobs()).toHaveLength(1)
  })
})

test("a stale fence rolls back event and budget-window side effects", async () => {
  await runInWorkspace({ id: "supersede-budget", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("budget", 2_000_000)
    await recordUsageEvent(event("budget-event", model.id))
    await writeRaw("supersede-budget", "budgets", "key", { apiKeyId: "key", weeklyLimitMicros: 1_000_000, enabled: true, updatedAt: "2020-01-01T00:00:00.000Z" })
    await writeRaw("supersede-budget", "budgetWindows", "current", { start: "2020-01-06T00:00:00.000Z", end: "2020-01-13T00:00:00.000Z", anchor: "custom", codexAccountId: null, bypassLimits: false, bypassSessionId: null, bypassAutoDeactivateAtWindowEnd: false, updatedAt: "2020-01-01T00:00:00.000Z" })
    await writeRaw("supersede-budget", "modelPricingJobs", "stale", { id: "stale", modelId: model.id, versionId: version.id, status: "superseded", totalEvents: 1, processedEvents: 0, repricingCheckpoint: 0, updatedAt: "2020-01-02T00:00:00.000Z" })
    const beforeEvent = readDocument("supersede-budget", "usageEvents", "budget-event")
    const beforeWindow = readDocument("supersede-budget", "budgetWindows", "current")
    await expect(repriceExactUsageEvent({ eventId: "budget-event", modelId: model.id, versionId: version.id, fence: { jobId: "stale", index: 0 } })).rejects.toThrow("no longer active")
    expect(readDocument("supersede-budget", "usageEvents", "budget-event")).toEqual(beforeEvent)
    expect(readDocument("supersede-budget", "budgetWindows", "current")).toEqual(beforeWindow)
  })
})

test("supersession is scoped to the workspace", async () => {
  await runInWorkspace({ id: "supersede-iso-a", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("iso-a", 2_000_000)
    await recordUsageEvent(event("iso", model.id))
    await stageQueuedJob(model.id, version.id)
  })
  await runInWorkspace({ id: "supersede-iso-b", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("iso-b", 2_000_000)
    await recordUsageEvent(event("iso", model.id))
    await createModelRepricingJob(model.id, version.id)
  })
  await runInWorkspace({ id: "supersede-iso-a", storageMode: "scoped" }, async () => {
    const jobs = await listPricingJobs()
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ status: "queued", processedEvents: 0 })
  })
})

test("memory enqueue path supersedes queued work synchronously", async () => {
  process.env.STORAGE_BACKEND = "memory"
  _resetMemoryBackend()
  resetAnalyticsForTests()
  await runInWorkspace({ id: "supersede-memory", storageMode: "scoped" }, async () => {
    const { model, version } = await setupModel("memory", 2_000_000)
    await recordUsageEvent(event("m0", model.id))
    const first = await prepareRepricingTargets(model.id)
    stageRepricingJob(model.id, version.id, first)
    const newer = await saveModelPricingVersion({ modelId: model.id, rates: { ...baseRates, inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 1_000_000 }, contextTiers: [], serviceTiers: [] })
    // The synchronous handoff revalidates instead of trusting earlier awaits.
    expect(() => stageSupersedingRepricingJobInMemory("missing-model", newer.id, first)).toThrow("Local model not found.")
    expect(() => stageSupersedingRepricingJobInMemory(model.id, "missing-version", first)).toThrow("Model pricing version not found.")
    const job = await createModelRepricingJob(model.id, newer.id)
    expect(await getPricingJob(first.id)).toMatchObject({ status: "superseded", processedEvents: 0 })
    expect(job.id).not.toBe(first.id)
    await runPendingRepricingJobs()
    expect(await getPricingJob(job.id)).toMatchObject({ status: "completed", processedEvents: 1 })
    expect((await listUsageEvents()).every(entry => entry.pricingVersionId === newer.id)).toBe(true)
  })
})
