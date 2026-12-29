import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { closeLocalDatabase, ensureLocalDatabase, getDatabase } from "@rawroute/platform/server/database"
import { initializeAiPersistence } from "../local-db"
import { createSyncWorker, nextSchedule } from "./scheduler"
import type { Link, Progress, Run } from "./types"

const linked: Link = {
  linkId: "scheduler-link",
  peerId: "peer-node",
  peerKey: "peer-public-key",
  workspaceId: "scheduler-workspace",
  role: "B",
  origin: "https://peer.example",
  syncFrom: "2026-12-01T00:00:00.000Z",
  secret: "sealed-pair-secret",
  status: "active",
  generation: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
}

const originalEnvironment = {
  backend: process.env.STORAGE_BACKEND,
  path: process.env.SQLITE_PATH,
}

async function resetDatabase() {
  await closeLocalDatabase()
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.SQLITE_PATH = ":memory:"
  initializeAiPersistence()
  await ensureLocalDatabase()
  const db = getDatabase()
  db.query(`INSERT INTO sync_links (
    linkId, peerId, peerKey, workspaceId, role, origin, syncFrom, secret, status, generation, createdAt
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    linked.linkId,
    linked.peerId,
    linked.peerKey,
    linked.workspaceId,
    linked.role,
    linked.origin,
    linked.syncFrom,
    linked.secret,
    linked.status,
    linked.generation,
    linked.createdAt,
  )
}

function runRows() {
  return getDatabase().query("SELECT * FROM sync_runs ORDER BY startedAt, runId").all() as Array<{
    runId: string
    linkId: string
    generation: number
    cutoff: string
    startedAt: string
    leaseUntil: string | null
    finishedAt: string | null
    pushStatus: "pending" | "success" | "failed"
    pullStatus: "pending" | "success" | "failed"
    pushCount: number
    pullCount: number
    error: string | null
    nextAttempt: string | null
    attempt: number
  }>
}

function successfulExchange(calls: { count: number }) {
  return async (_link: Link, _run: Run, progress: Progress) => {
    calls.count++
    await progress("push", 4)
    await progress("pull", 7)
  }
}

describe("linked-server B scheduler", () => {
  beforeEach(resetDatabase)
  afterEach(async () => {
    await closeLocalDatabase()
    if (originalEnvironment.backend === undefined) delete process.env.STORAGE_BACKEND
    else process.env.STORAGE_BACKEND = originalEnvironment.backend
    if (originalEnvironment.path === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = originalEnvironment.path
  })

  test("calculates the fixed Jakarta schedule across UTC dates", () => {
    expect(nextSchedule(new Date("2026-12-29T18:59:59.999Z")).toISOString()).toBe("2026-12-29T19:00:00.000Z")
    expect(nextSchedule(new Date("2026-12-29T19:00:00.000Z")).toISOString()).toBe("2026-12-30T19:00:00.000Z")
    expect(nextSchedule(new Date("2026-12-31T18:00:00.000Z")).toISOString()).toBe("2026-12-31T19:00:00.000Z")
  })

  test("catches up on a new B link, persists both direction counts, and survives restart", async () => {
    let now = new Date("2026-12-29T06:00:00.000Z")
    const calls = { count: 0 }
    const worker = createSyncWorker({ now: () => now, exchange: successfulExchange(calls) })

    await worker.runOnce()
    expect(runRows()).toMatchObject([{
      pushStatus: "success",
      pullStatus: "success",
      pushCount: 4,
      pullCount: 7,
      error: null,
      nextAttempt: null,
    }])
    expect(runRows()[0]!.finishedAt).toBe(now.toISOString())

    const restartedWorker = createSyncWorker({ now: () => now, exchange: successfulExchange(calls) })
    await restartedWorker.runOnce()
    expect(calls.count).toBe(1)

    now = new Date("2026-12-29T19:00:00.000Z")
    await restartedWorker.runOnce()
    expect(calls.count).toBe(2)
    expect(runRows()).toHaveLength(2)
  })

  test("catches up a missed 02:00 boundary after restart before today's boundary", async () => {
    let now = new Date("2026-12-28T18:00:00.000Z")
    const calls = { count: 0 }
    const worker = createSyncWorker({ now: () => now, exchange: successfulExchange(calls) })

    await worker.runOnce()
    now = new Date("2026-12-29T18:00:00.000Z")
    await worker.runOnce()

    expect(calls.count).toBe(2)
    expect(runRows()).toHaveLength(2)
    expect(runRows().map(row => row.cutoff)).toEqual([
      "2026-12-28T18:00:00.000Z",
      "2026-12-29T18:00:00.000Z",
    ])
  })

  test("schedules today's run when an old retry finishes after the 02:00 boundary", async () => {
    let now = new Date("2026-12-29T18:59:31.000Z")
    let calls = 0
    const worker = createSyncWorker({
      now: () => now,
      random: () => 0.5,
      exchange: async (_link, _run, progress) => {
        calls++
        if (calls === 1) throw new Error("temporary transport failure")
        await progress("push", 1)
        await progress("pull", 1)
      },
    })

    await worker.runOnce()
    now = new Date("2026-12-29T19:00:01.000Z")
    const nextAt = await worker.runOnce()

    expect(nextAt).toBe(now.getTime())
    expect(calls).toBe(2)
    await worker.runOnce()

    expect(calls).toBe(3)
    expect(runRows()).toHaveLength(2)
    expect(runRows()[1]!.cutoff).toBe(now.toISOString())
  })

  test("delays a claim until clock time is after syncFrom", async () => {
    let now = new Date(linked.syncFrom)
    let calls = 0
    const worker = createSyncWorker({
      now: () => now,
      exchange: async () => { calls++ },
    })

    const nextAt = await worker.runOnce()
    expect(nextAt).toBe(now.getTime() + 1)
    expect(runRows()).toHaveLength(0)
    expect(calls).toBe(0)

    now = new Date(now.getTime() + 1)
    await worker.runOnce()
    expect(runRows()).toHaveLength(1)
    expect(calls).toBe(1)
  })

  test("a signed completion receipt after lost acknowledgement starts fresh reconciliation", async () => {
    let now = new Date("2026-12-29T19:01:00.000Z")
    const calls = { count: 0 }
    const worker = createSyncWorker({ now: () => now, exchange: async (link, run, progress) => {
      if (calls.count === 0) {
        calls.count++
        await progress("push", 2)
        throw new Error("SYNC_COMPLETED")
      }
      await successfulExchange(calls)(link, run, progress)
    } })
    now = new Date(await worker.runOnce())
    await worker.runOnce()
    const [previous, next] = runRows()
    expect(previous?.error).toBe("SYNC_COMPLETED")
    expect(next?.runId).not.toBe(previous!.runId)
    expect(next?.pushStatus).toBe("success")
    expect(next?.pullStatus).toBe("success")
  })

  test("replaces an unfinished run whose cutoff is not after syncFrom", async () => {
    const now = new Date("2026-12-29T20:00:00.000Z")
    getDatabase().query(`INSERT INTO sync_runs (
      runId, linkId, generation, cutoff, startedAt, leaseUntil, finishedAt,
      pushStatus, pullStatus, pushCount, pullCount, attempt
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', 'pending', 0, 0, 0)`).run(
      "clock-skew-run",
      linked.linkId,
      linked.generation,
      "2026-11-30T23:59:59.999Z",
      "2026-11-30T23:59:59.999Z",
      new Date(now.getTime() + 60_000).toISOString(),
    )
    let calls = 0
    const worker = createSyncWorker({
      now: () => now,
      exchange: async (_link, _run, progress) => {
        calls++
        await progress("push", 1)
        await progress("pull", 1)
      },
    })

    await worker.runOnce()

    expect(calls).toBe(1)
    expect(runRows()).toMatchObject([
      { runId: "clock-skew-run", error: "SYNC_CUTOFF", finishedAt: now.toISOString(), leaseUntil: null },
      { error: null, finishedAt: now.toISOString() },
    ])
  })

  test("honors a live persisted lease and reclaims the same run after lease expiry", async () => {
    let now = new Date("2026-12-29T20:00:00.000Z")
    getDatabase().query(`INSERT INTO sync_runs (
      runId, linkId, generation, cutoff, startedAt, leaseUntil, finishedAt,
      pushStatus, pullStatus, pushCount, pullCount, attempt
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', 'pending', 0, 0, 0)`).run(
      "leased-run",
      linked.linkId,
      linked.generation,
      now.toISOString(),
      now.toISOString(),
      new Date(now.getTime() + 60_000).toISOString(),
    )
    const calls = { count: 0 }
    const worker = createSyncWorker({ now: () => now, exchange: successfulExchange(calls) })

    await worker.runOnce()
    expect(calls.count).toBe(0)
    now = new Date(now.getTime() + 60_000)
    await worker.runOnce()

    expect(calls.count).toBe(1)
    expect(runRows()).toMatchObject([{
      runId: "leased-run",
      pushStatus: "success",
      pullStatus: "success",
      attempt: 1,
    }])
  })

  test("retries temporary failures with bounded backoff and preserves completed direction state", async () => {
    let now = new Date("2026-12-29T20:00:00.000Z")
    let calls = 0
    const worker = createSyncWorker({
      now: () => now,
      random: () => 0.5,
      exchange: async (_link, _run, progress) => {
        calls++
        if (calls === 1) {
          await progress("push", 3)
          throw new Error("temporary transport failure with details")
        }
        await progress("push", 3)
        await progress("pull", 5)
      },
    })

    await worker.runOnce()
    expect(runRows()).toMatchObject([{
      pushStatus: "success",
      pullStatus: "failed",
      error: "SYNC_FAILED",
      nextAttempt: new Date(now.getTime() + 30_000).toISOString(),
      finishedAt: null,
    }])

    now = new Date(now.getTime() + 29_999)
    await worker.runOnce()
    expect(calls).toBe(1)
    now = new Date(now.getTime() + 1)
    await worker.runOnce()

    expect(calls).toBe(2)
    expect(runRows()).toMatchObject([{
      pushStatus: "success",
      pullStatus: "success",
      error: null,
      nextAttempt: null,
      attempt: 1,
    }])
  })

  test("retries final verification even after both directions completed", async () => {
    let now = new Date("2026-12-29T20:00:00.000Z")
    let calls = 0
    const worker = createSyncWorker({
      now: () => now,
      random: () => 0.5,
      exchange: async (_link, _run, progress) => {
        calls++
        if (calls === 1) {
          await progress("push", 6)
          await progress("pull", 8)
          throw new Error("final manifest request failed")
        }
        await progress("push", 0)
        await progress("pull", 0)
      },
    })

    await worker.runOnce()
    expect(runRows()[0]).toMatchObject({
      pushStatus: "success",
      pullStatus: "success",
      pushCount: 6,
      pullCount: 8,
      finishedAt: null,
      nextAttempt: new Date(now.getTime() + 30_000).toISOString(),
    })
    now = new Date(now.getTime() + 30_000)
    await worker.runOnce()

    expect(calls).toBe(2)
    expect(runRows()[0]).toMatchObject({
      pushStatus: "success",
      pullStatus: "success",
      pushCount: 6,
      pullCount: 8,
      finishedAt: now.toISOString(),
      nextAttempt: null,
    })
  })

  test("does not retry protocol, identity, or restore conflicts automatically", async () => {
    const now = new Date("2026-12-29T20:00:00.000Z")
    for (const code of ["SYNC_VERSION", "SYNC_IDENTITY", "SYNC_CONFLICT"]) {
      await resetDatabase()
      let calls = 0
      const worker = createSyncWorker({
        now: () => now,
        exchange: async () => {
          calls++
          throw new Error(code)
        },
      })

      await worker.runOnce()
      await worker.runOnce()

      expect(calls).toBe(1)
      expect(runRows()).toMatchObject([{
        pushStatus: "failed",
        pullStatus: "failed",
        error: code,
        nextAttempt: null,
        finishedAt: now.toISOString(),
      }])
      expect(getDatabase().query("SELECT status FROM sync_links WHERE linkId = ?").get(linked.linkId)).toEqual({ status: "active" })
    }
  })

  test("treats an authenticated peer revoke as terminal and revokes B's link", async () => {
    const now = new Date("2026-12-29T20:00:00.000Z")
    let calls = 0
    const worker = createSyncWorker({
      now: () => now,
      exchange: async () => {
        calls++
        throw new Error("SYNC_REVOKED")
      },
    })

    await worker.runOnce()

    expect(calls).toBe(1)
    expect(getDatabase().query("SELECT status, generation FROM sync_links WHERE linkId = ?").get(linked.linkId)).toEqual({ status: "revoked", generation: 2 })
    expect(runRows()).toMatchObject([{
      pushStatus: "failed",
      pullStatus: "failed",
      error: "SYNC_REVOKED",
      nextAttempt: null,
      finishedAt: now.toISOString(),
    }])

    await worker.runOnce()
    expect(calls).toBe(1)
  })
})
