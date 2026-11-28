import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeLocalDatabase, getSqliteDatabase } from "../../packages/platform/src/server/database"
import { drainBackgroundTasks } from "../../packages/platform/src/server/background-tasks"
import { initializeAiPersistence } from "../../packages/gateway-ai/src/server/local-db"
import { listUsageEvents, recordUsageEvent, resetAnalyticsForTests } from "../../packages/gateway-ai/src/server/analytics"
import { runInWorkspace } from "../../packages/platform/src/server/workspace-context"
import { _resetMemoryBackend, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { configureRepricingPaceForTests, getPricingJob, prepareRepricingTargets, repricingPaceBatchSize, repricingPaceDelayMs, repricingPacePauseCountForTests, releaseRepricingPaceForTests, resetRepricingPacePauseCountForTests, runPendingRepricingJobs, saveModelPricingVersion, setRepricingPaceGateForTests, stageRepricingJob } from "../../packages/gateway-ai/src/server/model-pricing"
import type { UsageEvent } from "../../packages/gateway-ai/src/contracts/domain"

initializeAiPersistence()

const environment = { ...process.env }
let directory = ""
let file = ""
let paceGate: { idle: () => void } | undefined
// Direct operation references for teardown: both the `runPendingRepricingJobs`
// runner AND the foreground probe must be joined (via allSettled, without
// any timeout counted as a successful join) before the database is closed.
// Neither background-task draining nor a timeout counts as joining a
// directly-awaited runner or probe.
let directRunner: Promise<unknown> | undefined
let directForeground: Promise<unknown> | undefined

beforeEach(async () => {
  directRunner = undefined
  directForeground = undefined
  await closeLocalDatabase()
  directory = mkdtempSync(join(tmpdir(), "repricing-pacing-"))
  file = join(directory, "test.sqlite")
  process.env.SQLITE_PATH = file
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.NODE_ENV = "test"
  process.env.TIMEZONE = "UTC"
  _resetMemoryBackend()
  resetAnalyticsForTests()
  paceGate = undefined
  setRepricingPaceGateForTests(undefined)
  resetRepricingPacePauseCountForTests()
  // Fast default for deterministic multi-job tests: 1ms per pause keeps the
  // whole file well under a second while still using a real timer.
  configureRepricingPaceForTests({ delayMs: 1 })
})
afterEach(async () => {
  // Teardown must release the gate and genuinely await BOTH directly-tracked
  // operations (runner and foreground probe) via allSettled before closing
  // the database. There is no timeout here: a timeout treated as a join
  // would lose in-flight work and corrupt the DB close. Even if either
  // operation rejected, both are joined before cleanup; the test body
  // handles propagation of errors it observes.
  releaseRepricingPaceForTests()
  configureRepricingPaceForTests(undefined)
  setRepricingPaceGateForTests(undefined)
  const ops: Array<Promise<unknown>> = []
  if (directRunner) ops.push(directRunner)
  if (directForeground) ops.push(directForeground)
  const runnerOp = directRunner
  const foregroundOp = directForeground
  directRunner = undefined
  directForeground = undefined
  const settled = await Promise.allSettled(ops)
  void runnerOp; void foregroundOp
  // Join failures were already observed by the call site's own `finally`
  // (or are exit-time failures); afterEach only guarantees both are settled.
  void settled
  await drainBackgroundTasks()
  await closeLocalDatabase()
  if (directory) rmSync(directory, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key]
  Object.assign(process.env, environment)
})

function event(id: string, modelId: string): UsageEvent {
  return { id, gatewayKeyId: "key", providerModelId: modelId, gatewayModelId: "synthetic/model", protocol: "openai-chat", startedAt: "2020-01-01T00:00:00.000Z", completedAt: "2020-01-01T00:00:00.000Z", status: 200, durationMs: 100, inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 1, totalTokens: 12, costMicros: 20, pricingConfidence: "exact", usageAvailable: true, usageCompleteness: "complete" }
}

// Stage a job's manifest + job rows directly, without `repricingCommitted()`:
// no background task is scheduled, so `runPendingRepricingJobs()` below is
// the only worker and the pacing gate observes it deterministically.
async function stageJob(modelId: string, versionId: string) {
  const prepared = await prepareRepricingTargets(modelId)
  const db = getSqliteDatabase()
  await db.runTransaction(async tx => { stageRepricingJob(modelId, versionId, prepared, tx) })
  return prepared
}

async function setup(count: number) {
  const provider = await upsertProvider({ name: "Synthetic", prefix: "synthetic", baseUrl: "https://offline.invalid", protocol: "openai-chat", authType: "none", headers: {}, enabled: true })
  const model = await upsertModel(provider.id, { id: "model", name: "Model", gatewayModelId: "synthetic/model", upstreamModel: "model" })
  const version = await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
  for (let i = 0; i < count; i++) await recordUsageEvent(event(`event-${i}`, model.id))
  const prepared = await stageJob(model.id, version.id)
  return { model, version, prepared }
}

function readJob(workspaceId: string, jobId: string) {
  const db = new Database(file, { readonly: true })
  try {
    const row = db.query<{ data: string }, [string, string]>("SELECT data FROM rawroute_documents WHERE collection_path=? AND document_id=?").get(`rawroute_workspaces/${workspaceId}/modelPricingJobs`, jobId)
    return row && JSON.parse(row.data)
  } finally { db.close() }
}

function readManifest(workspaceId: string, jobId: string) {
  const db = new Database(file, { readonly: true })
  try {
    const row = db.query<{ data: string }, [string, string]>("SELECT data FROM rawroute_documents WHERE collection_path=? AND document_id=?").get(`rawroute_workspaces/${workspaceId}/modelPricingJobManifests`, jobId)
    return row && JSON.parse(row.data)
  } finally { db.close() }
}

let runnerCheck: { checkpoint: number | undefined } | undefined

test("repricing pauses before the next target at the batch boundary, foreground work completes during the pause, then finishes exactly", async () => {
  await runInWorkspace({ id: "pacing", storageMode: "scoped" }, async () => {
    // Full batch (10) + partial batch (3): exactly one pause, before the 11th
    // target (checkpoint stays at 10), none after the final event.
    const count = repricingPaceBatchSize + 3
    const { version, prepared } = await setup(count)
    const manifestBefore = readManifest("pacing", prepared.id)
    // The worker sorts by (updatedAt, id); the manifest's own target order
    // is the discovery order, which need not be event-id order. Assert the
    // frozen target set is complete and duplicate-free.
    expect(manifestBefore.frozenTargets.map((t: { eventId: string }) => t.eventId).sort()).toEqual(Array.from({ length: count }, (_, i) => `event-${i}`).sort())

    runnerCheck = undefined
    const idle = new Promise<void>(resolve => { paceGate = { idle: resolve } })
    setRepricingPaceGateForTests(paceGate)
    // Race the gate against runner completion: if the runner finishes before
    // the gate fires, the gate never held and this test must fail loudly,
    // not hang. `finally` always releases and awaits the runner.
    const runner = runPendingRepricingJobs()
    directRunner = runner
    const gateHeld = new Promise<boolean>(resolve => idle.then(() => resolve(true)).catch(() => resolve(false)))
    const gateResult = await Promise.race([gateHeld, runner.then(() => false)])
    // Foreground probe with its own deadline: run it concurrently with the
    // held runner, race it against a timeout, and join BOTH via
    // allSettled in `finally` so a failing probe can never leave the worker
    // held. The deadline timer is cleared before leaving the race.
    let foreground: Promise<number> | undefined
    try {
      expect(gateResult).toBe(true)
      // Only after `idle` can the checkpoint be asserted deterministically:
      // the worker is held before the next target at exactly the boundary.
      runnerCheck = { checkpoint: readJob("pacing", prepared.id).repricingCheckpoint }
      expect(runnerCheck.checkpoint).toBe(repricingPaceBatchSize)
      foreground = getSqliteDatabase().runTransaction(async tx => {
        await tx.create(getSqliteDatabase().collection("rawroute_workspaces/pacing/foregroundChecks").doc("done"), { value: "done" })
        return 1
      })
      directForeground = foreground
      let deadline: ReturnType<typeof setTimeout> | undefined
      const observed = await Promise.race([foreground, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("foreground deadline exceeded")), 2000) })])
        .finally(() => { if (deadline) clearTimeout(deadline) })
      expect(observed).toBe(1)
    } finally {
      // Genuinely join BOTH operations (no timeout before allSettled),
      // then propagate the first rejection (if any) after the join.
      releaseRepricingPaceForTests()
      const settled = await Promise.allSettled([runner, foreground ?? Promise.resolve(0)])
      const rejected = settled.filter(s => s.status === "rejected")
      if (rejected.length) throw (rejected[0] as PromiseRejectedResult).reason
    }

    expect(await getPricingJob(prepared.id)).toMatchObject({ status: "completed", totalEvents: count, processedEvents: count })
    const events = await listUsageEvents()
    expect(events).toHaveLength(count)
    expect(events.every(entry => entry.costMicros === 14 && entry.pricingVersionId === version.id)).toBe(true)
    const db = new Database(file, { readonly: true })
    try {
      const manifestAfter = db.query<{ data: string }, [string, string]>("SELECT data FROM rawroute_documents WHERE collection_path=? AND document_id=?").get(`rawroute_workspaces/pacing/modelPricingJobManifests`, prepared.id)?.data
      expect(manifestAfter).toBe(JSON.stringify(manifestBefore))
      const last = db.query<{ data: string }, [string, string]>("SELECT data FROM rawroute_documents WHERE collection_path=? AND document_id=?").get(`rawroute_workspaces/pacing/modelPricingJobs`, prepared.id)?.data
      expect(JSON.parse(last!).repricingCheckpoint).toBe(count)
    } finally { db.close() }
  })
})

test("repricing pacing delay is a real timer length", async () => {
  expect(repricingPaceDelayMs).toBe(100)
  // Restore the production rate for this one test so the observed delay is
  // the real production delay, not the fast test default.
  configureRepricingPaceForTests(undefined)
  // The budget is per-workspace state and survives `runInWorkspace` across
  // scopes in module memory; use a fresh workspace so the measured run
  // starts at budget 0 and therefore pauses before the 11th target.
  await runInWorkspace({ id: "pacing-timer", storageMode: "scoped" }, async () => {
    const count = repricingPaceBatchSize + 1
    const { prepared } = await setup(count)
    const started = Date.now()
    await runPendingRepricingJobs()
    // 10 events + 1: one real 100ms pause before the 11th, none after the end.
    expect(Date.now() - started).toBeGreaterThanOrEqual(repricingPaceDelayMs - 1)
    expect(await getPricingJob(prepared.id)).toMatchObject({ status: "completed", processedEvents: count })
  })
})

test("exact boundary: eleven one-event jobs pause before the successor and resume in the next worker run", async () => {
  await runInWorkspace({ id: "pacing-exact", storageMode: "scoped" }, async () => {
    const provider = await upsertProvider({ name: "Synthetic", prefix: "synthetic", baseUrl: "https://offline.invalid", protocol: "openai-chat", authType: "none", headers: {}, enabled: true })
    const model = await upsertModel(provider.id, { id: "model", name: "Model", gatewayModelId: "synthetic/model", upstreamModel: "model" })
    const version = await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
    // Eleven distinct one-event jobs, each resolved to its own event via a
    // frozen cutoff snapshot. Staging is ordered and deterministic: all
    // events are recorded before any staging so each job's targets are known.
    for (let j = 0; j < repricingPaceBatchSize + 1; j++) await recordUsageEvent(event(`exact-${j}`, model.id))
    const preparedJobs = []
    for (let j = 0; j < repricingPaceBatchSize + 1; j++) {
      const prepared = await prepareRepricingTargets(model.id)
      const db = getSqliteDatabase()
      // Trim each manifest to its own slice of the frozen target list,
      // preserving the discovery order of the other targets around it.
      const slice = { ...prepared, targets: [prepared.targets[j]!] }
      await db.runTransaction(async tx => { stageRepricingJob(model.id, version.id, slice, tx) })
      preparedJobs.push({ ...prepared, targets: slice.targets })
    }
    // Each job's `updatedAt` is its frozen cutoff `prepared.cutoff`, which
    // differs per job. The worker sorts by (`updatedAt`, `id`) ascending, so
    // the expected checkpoint sequence is derived from the staged jobs'
    // actual updatedAt values — not from an assumed staging order.
    const allJobs = await Promise.all(preparedJobs.map(job => getPricingJob(job.id)))
    expect(allJobs.every(job => job !== undefined)).toBe(true)
    const ordered = [...preparedJobs].sort((a, b) => {
      const ua = allJobs.find(job => job!.id === a.id)!.updatedAt
      const ub = allJobs.find(job => job!.id === b.id)!.updatedAt
      return ua.localeCompare(ub) || a.id.localeCompare(b.id)
    })

    const idle = new Promise<void>(resolve => { paceGate = { idle: resolve } })
    setRepricingPaceGateForTests(paceGate)
    const runner = runPendingRepricingJobs()
    directRunner = runner
    const gateHeld = new Promise<boolean>(resolve => idle.then(() => resolve(true)).catch(() => resolve(false)))
    const gateResult = await Promise.race([gateHeld, runner.then(() => false)])
    try {
      expect(gateResult).toBe(true)
      // At the gate, in worker (updatedAt, id) order, the first ten jobs are
      // completed in durable storage — not merely checkpointed. Read status
      // from the raw stored job row at the gate so it reflects the persisted
      // state at that exact instant.
      for (let i = 0; i < repricingPaceBatchSize; i++) {
        const row = readJob("pacing-exact", ordered[i]!.id)
        expect(row.status).toBe("completed")
        expect(row.repricingCheckpoint).toBe(1)
      }
      // The eleventh has not started its first target.
      expect(readJob("pacing-exact", ordered[repricingPaceBatchSize]!.id).repricingCheckpoint).toBe(0)
    } finally {
      releaseRepricingPaceForTests()
      await runner
    }
    // The eleventh job resumes in the same worker run once released.
    for (const job of preparedJobs) expect(await getPricingJob(job.id)).toMatchObject({ status: "completed", processedEvents: 1 })
  })
})

test("pacing budget carries across small jobs so short jobs cannot evade it", async () => {
  await runInWorkspace({ id: "pacing-carry", storageMode: "scoped" }, async () => {
    const { model, version } = await setup(0)
    // Mixed sizes in actual worker order: a 6-event job, a 4-event job
    // (filling the budget exactly), then a 2-event successor. The budget
    // must carry across all three; the pause lands before the successor's
    // first target, not inside the earlier jobs. All events are recorded
    // first; each job's manifest is a distinct slice of its own prepared
    // targets in discovery order — no shared events.
    for (let j = 0; j < 6; j++) await recordUsageEvent(event(`carry-a-${j}`, model.id))
    for (let j = 0; j < 4; j++) await recordUsageEvent(event(`carry-b-${j}`, model.id))
    for (let j = 0; j < 2; j++) await recordUsageEvent(event(`carry-c-${j}`, model.id))
    const [aPrepared, bPrepared, cPrepared] = await Promise.all([
      prepareRepricingTargets(model.id),
      prepareRepricingTargets(model.id),
      prepareRepricingTargets(model.id),
    ])
    // Each prepared set covers all 12 events; direct slices keep the test
    // focused on budget carry, not on target discovery. All three slices
    // are correct per job: 6 + 4 + 2 = 12 distinct events, no overlap.
    // The worker order is whatever (updatedAt, id) sorts to over the stored
    // rows; with millisecond equal cutoffs it is id-sorted, which in this
    // run puts the 2-event stage first, then 6, then 4. The budget (10) is
    // crossed inside the third job of that order. We derive the actual
    // worker order from the stored rows rather than assuming it.
    const db = getSqliteDatabase()
    await db.runTransaction(async tx => { stageRepricingJob(model.id, version.id, { ...aPrepared, targets: aPrepared.targets.slice(0, 6) }, tx) })
    await db.runTransaction(async tx => { stageRepricingJob(model.id, version.id, { ...bPrepared, targets: bPrepared.targets.slice(6, 10) }, tx) })
    await db.runTransaction(async tx => { stageRepricingJob(model.id, version.id, { ...cPrepared, targets: cPrepared.targets.slice(10, 12) }, tx) })
    // Verify the staged manifests: the pause must land on the stage whose
    // manifest is exactly 4 targets, not on a truncated discovery set.
    const aManifest = readManifest("pacing-carry", aPrepared.id)
    const bManifest = readManifest("pacing-carry", bPrepared.id)
    const cManifest = readManifest("pacing-carry", cPrepared.id)
    expect(aManifest.frozenTargets).toHaveLength(6)
    expect(bManifest.frozenTargets).toHaveLength(4)
    expect(cManifest.frozenTargets).toHaveLength(2)
    // The worker's actual order is (updatedAt, id) over the stored rows;
    // with millisecond-resolution equal cutoffs it is id-sorted. Read the
    // stored rows to determine it deterministically.
    const stored = [aPrepared.id, bPrepared.id, cPrepared.id].map(id => readJob("pacing-carry", id))
    expect(stored.every(row => row !== undefined)).toBe(true)
    // Comparator mirrors the worker: order by (updatedAt, id) over the
    // stored rows — so the expectation follows the actual worker order
    // even when cutoffs are not ms-equal (no precondition on equality).
    const ordered = [
      { job: aPrepared, size: 6 },
      { job: bPrepared, size: 4 },
      { job: cPrepared, size: 2 },
    ].sort((a, b) => stored.find(row => row.id === a.job.id)!.updatedAt.localeCompare(stored.find(row => row.id === b.job.id)!.updatedAt)
      || a.job.id.localeCompare(b.job.id))
    const idle = new Promise<void>(resolve => { paceGate = { idle: resolve } })
    setRepricingPaceGateForTests(paceGate)
    const run = runPendingRepricingJobs()
    directRunner = run
    const gateHeld = new Promise<boolean>(resolve => idle.then(() => resolve(true)).catch(() => resolve(false)))
    const gateResult = await Promise.race([gateHeld, run.then(() => false)])
    try {
      expect(gateResult).toBe(true)
      // Budget carried in the measured worker order: the first two jobs
      // complete (checkpoints equal to their sizes), and the third job
      // pauses before its next target with checkpoint equal to the
      // remaining budget: 10 - first - second (which may be 0 when the
      // first two exactly fill the budget).
      const checkpoints = ordered.map(entry => readJob("pacing-carry", entry.job.id)?.repricingCheckpoint)
      expect(checkpoints[0]).toBe(ordered[0]!.size)
      expect(checkpoints[1]).toBe(ordered[1]!.size)
      expect(checkpoints[2]).toBe(10 - ordered[0]!.size - ordered[1]!.size)
      // At the gate, the first two jobs are 'completed' in storage; the
      // third is not yet marked 'completed' (the pause precedes the
      // final status write).
      const expectedCompleted = ordered.slice(0, 2)
      for (const entry of expectedCompleted) expect(readJob("pacing-carry", entry.job.id).status).toBe("completed")
      expect(readJob("pacing-carry", ordered[2]!.job.id).status).not.toBe("completed")
    } finally {
      releaseRepricingPaceForTests()
      await run
    }
    for (const entry of ordered) expect(await getPricingJob(entry.job.id)).toMatchObject({ status: "completed", processedEvents: entry.size })
  })
})

test("jobs that never fill the budget do not pause", async () => {
  await runInWorkspace({ id: "pacing-none", storageMode: "scoped" }, async () => {
    const { prepared } = await setup(3)
    await runPendingRepricingJobs()
    expect(await getPricingJob(prepared.id)).toMatchObject({ status: "completed", processedEvents: 3 })
    expect(readJob("pacing-none", prepared.id).repricingCheckpoint).toBe(3)
  })
})

test("exact ten events with no successor does not pause", async () => {
  await runInWorkspace({ id: "pacing-ten", storageMode: "scoped" }, async () => {
    const { prepared } = await setup(repricingPaceBatchSize)
    // Observed pause count (no wall-clock assertion): zero pauses proves
    // the budget-exhausted at the last target did not pause — there is
    // no next target to pause before.
    await runPendingRepricingJobs()
    expect(repricingPacePauseCountForTests()).toBe(0)
    expect(await getPricingJob(prepared.id)).toMatchObject({ status: "completed", processedEvents: repricingPaceBatchSize })
    expect(readJob("pacing-ten", prepared.id).repricingCheckpoint).toBe(repricingPaceBatchSize)
  })
})

test("successor job pauses before its first target in a later worker run", async () => {
  await runInWorkspace({ id: "pacing-later", storageMode: "scoped" }, async () => {
    // First worker run: ten events, filling the budget, no successor yet.
    const { version, prepared } = await setup(repricingPaceBatchSize)
    await runPendingRepricingJobs()
    expect(await getPricingJob(prepared.id)).toMatchObject({ status: "completed", processedEvents: repricingPaceBatchSize })
    // Stage a successor job (one new event against the same model).
    // Resolve the model id from the existing job's manifest, no extra fixtures.
    const manifest = readManifest("pacing-later", prepared.id)
    const modelId = manifest.frozenVersions[0].modelId
    await recordUsageEvent(event("successor", modelId))
    const successor = await prepareRepricingTargets(modelId)
    const db = getSqliteDatabase()
    await db.runTransaction(async tx => { stageRepricingJob(modelId, version.id, { ...successor, targets: successor.targets.slice(-1) }, tx) })
    const successorId = successor.id
    expect(readJob("pacing-later", successorId).repricingCheckpoint).toBe(0)
    const idle = new Promise<void>(resolve => { paceGate = { idle: resolve } })
    setRepricingPaceGateForTests(paceGate)
    const runner = runPendingRepricingJobs()
    directRunner = runner
    const gateHeld = new Promise<boolean>(resolve => idle.then(() => resolve(true)).catch(() => resolve(false)))
    const gateResult = await Promise.race([gateHeld, runner.then(() => false)])
    try {
      expect(gateResult).toBe(true)
      expect(readJob("pacing-later", successorId).repricingCheckpoint).toBe(0)
    } finally {
      releaseRepricingPaceForTests()
      await runner
    }
    expect(await getPricingJob(successorId)).toMatchObject({ status: "completed", processedEvents: 1 })
  })
})
