import { randomUUID } from "node:crypto"
import { terminalSyncErrors as TERMINAL_ERRORS } from "../../contracts/linked-servers"
import type { Database } from "bun:sqlite"
import { getDatabase, withTransaction } from "@rawroute/platform/server/database"
import { ensureSyncSchema } from "./schema"
import { exchange } from "./runner"
import { activeLink, type Link, type Progress, type Run } from "./types"

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1_000
const DAY_MS = 24 * 60 * 60 * 1_000
const LEASE_MS = 2 * 60 * 1_000
const LEASE_RENEW_MS = 30 * 1_000
const RETRY_BASE_MS = 30 * 1_000
const RETRY_MAX_MS = 60 * 60 * 1_000

type DirectionStatus = "pending" | "success" | "failed"

type SyncRunRow = {
  runId: string
  linkId: string
  generation: number
  cutoff: string
  startedAt: string
  leaseUntil: string | null
  finishedAt: string | null
  pushStatus: DirectionStatus
  pullStatus: DirectionStatus
  pushCount: number
  pullCount: number
  error: string | null
  nextAttempt: string | null
  attempt: number
}

type Claim = { run?: SyncRunRow; nextAt: number }

/** The next 02:00 Asia/Jakarta boundary, expressed as an absolute UTC Date. */
export function nextSchedule(now: Date): Date {
  const timestamp = now.getTime()
  if (!Number.isFinite(timestamp)) throw new RangeError("Sync scheduler time must be a valid date.")
  const jakarta = new Date(timestamp + JAKARTA_OFFSET_MS)
  const nextLocal = Date.UTC(jakarta.getUTCFullYear(), jakarta.getUTCMonth(), jakarta.getUTCDate(), 2)
  const nextUtc = nextLocal - JAKARTA_OFFSET_MS
  return new Date(nextUtc > timestamp ? nextUtc : nextUtc + DAY_MS)
}

function mostRecentScheduleBoundary(now: Date) {
  return nextSchedule(now).getTime() - DAY_MS
}

function iso(timestamp: number) {
  return new Date(timestamp).toISOString()
}

function staticErrorCode(error: unknown) {
  if (!(error instanceof Error)) return "SYNC_FAILED"
  const code = error.message.trim()
  return /^SYNC_[A-Z]+$/.test(code) ? code : "SYNC_FAILED"
}

function retryDelay(attempt: number, random: () => number) {
  const exponent = Math.min(Math.max(0, attempt), 16)
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** exponent)
  const entropy = Math.min(1, Math.max(0, random()))
  return Math.min(RETRY_MAX_MS, Math.round(base * (0.8 + entropy * 0.4)))
}

function sameLink(left: Link | undefined, right: Link) {
  return left?.status === "active"
    && left.linkId === right.linkId
    && left.generation === right.generation
    && left.role === "B"
    && right.role === "B"
}

async function databaseTransaction<T>(callback: (db: Database) => T | Promise<T>) {
  return withTransaction(async () => {
    const db = getDatabase()
    ensureSyncSchema(db, false)
    return callback(db)
  })
}

async function activeBLink() {
  return databaseTransaction(db => {
    const link = activeLink(db)
    return link?.role === "B" && link.status === "active" ? link : undefined
  })
}

function assertLinkCurrent(db: Database, link: Link) {
  const current = activeLink(db)
  if (!sameLink(current, link)) throw new Error("SYNC_REVOKED")
  if (current!.workspaceId !== link.workspaceId || current!.peerId !== link.peerId || current!.peerKey !== link.peerKey) {
    throw new Error("SYNC_IDENTITY")
  }
}

function readRun(db: Database, runId: string) {
  return db.query("SELECT * FROM sync_runs WHERE runId = ?").get(runId) as SyncRunRow | null
}

async function claimRun(link: Link, now: number): Promise<Claim> {
  return databaseTransaction(db => {
    assertLinkCurrent(db, link)

    let unfinished = db.query(`
      SELECT * FROM sync_runs
      WHERE linkId = ? AND generation = ? AND finishedAt IS NULL
      ORDER BY startedAt DESC LIMIT 1
    `).get(link.linkId, link.generation) as SyncRunRow | null

    if (unfinished) {
      const cutoff = Date.parse(unfinished.cutoff)
      const syncFrom = Date.parse(link.syncFrom)
      if (!Number.isFinite(cutoff) || !Number.isFinite(syncFrom) || cutoff <= syncFrom) {
        db.query(`
          UPDATE sync_runs
          SET pushStatus = CASE WHEN pushStatus = 'success' THEN 'success' ELSE 'failed' END,
              pullStatus = CASE WHEN pullStatus = 'success' THEN 'success' ELSE 'failed' END,
              leaseUntil = NULL, nextAttempt = NULL, finishedAt = ?, error = 'SYNC_CUTOFF'
          WHERE runId = ? AND finishedAt IS NULL
        `).run(iso(now), unfinished.runId)
        unfinished = null
      }
    }

    if (unfinished) {
      const leaseUntil = unfinished.leaseUntil ? Date.parse(unfinished.leaseUntil) : Number.NEGATIVE_INFINITY
      if (leaseUntil > now) return { nextAt: leaseUntil }
      const nextAttempt = unfinished.nextAttempt ? Date.parse(unfinished.nextAttempt) : Number.NEGATIVE_INFINITY
      if (nextAttempt > now) return { nextAt: nextAttempt }

      db.query(`
        UPDATE sync_runs
        SET leaseUntil = ?, nextAttempt = NULL, attempt = attempt + 1,
            pushStatus = CASE WHEN pushStatus = 'failed' THEN 'pending' ELSE pushStatus END,
            pullStatus = CASE WHEN pullStatus = 'failed' THEN 'pending' ELSE pullStatus END,
            error = NULL
        WHERE runId = ? AND finishedAt IS NULL
      `).run(iso(now + LEASE_MS), unfinished.runId)
      return { run: readRun(db, unfinished.runId)!, nextAt: now + LEASE_MS }
    }

    const syncFrom = Date.parse(link.syncFrom)
    if (!Number.isFinite(syncFrom) || now <= syncFrom) return { nextAt: Number.isFinite(syncFrom) ? syncFrom + 1 : now + RETRY_BASE_MS }

    const latest = db.query(`
      SELECT cutoff, error FROM sync_runs
      WHERE linkId = ? AND generation = ?
        AND (cutoff > ? OR error IN ('SYNC_VERSION', 'SYNC_REVOKED', 'SYNC_IDENTITY', 'SYNC_CONFLICT'))
      ORDER BY startedAt DESC LIMIT 1
    `).get(link.linkId, link.generation, link.syncFrom) as { cutoff: string; error: string | null } | null
    const next = nextSchedule(new Date(now)).getTime()
    if (latest?.error === "SYNC_COMPLETED") {
      if (Date.parse(latest.cutoff) >= now) return { nextAt: Date.parse(latest.cutoff) + 1 }
    } else if (latest) {
      if (latest.error && TERMINAL_ERRORS.has(latest.error)
        || Date.parse(latest.cutoff) >= mostRecentScheduleBoundary(new Date(now))) {
        return { nextAt: next }
      }
    }

    const runId = randomUUID()
    const startedAt = iso(now)
    db.query(`
      INSERT INTO sync_runs (
        runId, linkId, generation, cutoff, startedAt, leaseUntil, finishedAt,
        pushStatus, pullStatus, pushCount, pullCount, error, nextAttempt, attempt
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', 'pending', 0, 0, NULL, NULL, 0)
    `).run(runId, link.linkId, link.generation, startedAt, startedAt, iso(now + LEASE_MS))
    return { run: readRun(db, runId)!, nextAt: now + LEASE_MS }
  })
}

async function extendLease(link: Link, runId: string, now: number) {
  await databaseTransaction(db => {
    assertLinkCurrent(db, link)
    db.query("UPDATE sync_runs SET leaseUntil = ? WHERE runId = ? AND linkId = ? AND generation = ? AND finishedAt IS NULL")
      .run(iso(now + LEASE_MS), runId, link.linkId, link.generation)
  })
}

async function markDirection(link: Link, runId: string, direction: "push" | "pull", count: number, now: number) {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("SYNC_CONFLICT")
  await databaseTransaction(db => {
    assertLinkCurrent(db, link)
    const statusField = direction === "push" ? "pushStatus" : "pullStatus"
    const countField = direction === "push" ? "pushCount" : "pullCount"
    db.query(`UPDATE sync_runs SET ${statusField} = 'success', ${countField} = MAX(${countField}, ?), leaseUntil = ? WHERE runId = ? AND linkId = ? AND generation = ? AND finishedAt IS NULL`)
      .run(count, iso(now + LEASE_MS), runId, link.linkId, link.generation)
  })
}

async function finishRun(link: Link, runId: string, now: number) {
  await databaseTransaction(db => {
    assertLinkCurrent(db, link)
    const current = readRun(db, runId)
    if (!current || current.pushStatus !== "success" || current.pullStatus !== "success") throw new Error("SYNC_IDENTITY")
    db.query("UPDATE sync_runs SET finishedAt = ?, leaseUntil = NULL, nextAttempt = NULL, error = NULL WHERE runId = ? AND generation = ? AND finishedAt IS NULL")
      .run(iso(now), runId, link.generation)
  })
}

async function failRun(link: Link, runId: string, errorCode: string, now: number, retryAt?: number) {
  await databaseTransaction(db => {
    const terminal = TERMINAL_ERRORS.has(errorCode) || errorCode === "SYNC_COMPLETED"
    db.query(`
      UPDATE sync_runs
      SET pushStatus = CASE WHEN pushStatus = 'success' THEN 'success' ELSE 'failed' END,
          pullStatus = CASE WHEN pullStatus = 'success' THEN 'success' ELSE 'failed' END,
          leaseUntil = NULL, error = ?, nextAttempt = ?, finishedAt = ?
      WHERE runId = ? AND linkId = ? AND generation = ? AND finishedAt IS NULL
    `).run(errorCode, terminal ? null : iso(retryAt!), terminal ? iso(now) : null, runId, link.linkId, link.generation)
  })
}

async function revokeLink(link: Link) {
  await databaseTransaction(db => {
    db.query("UPDATE sync_links SET status = 'revoked', generation = generation + 1 WHERE linkId = ? AND generation = ? AND role = 'B' AND status = 'active'")
      .run(link.linkId, link.generation)
  })
}

export type SyncWorkerOptions = {
  now?: () => Date
  random?: () => number
  exchange?: typeof exchange
  getActiveLink?: () => Promise<Link | undefined>
}

/** Internal worker surface is exported so scheduler behavior can use a controlled clock in tests. */
export function createSyncWorker(options: SyncWorkerOptions = {}) {
  const clock = options.now ?? (() => new Date())
  const random = options.random ?? Math.random
  const exchangeRun = options.exchange ?? exchange
  const getLink = options.getActiveLink ?? activeBLink
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let running: Promise<void> | undefined
  let active: { linkId: string; controller: AbortController } | undefined
  let wakeAfterRun = false

  function clearWakeTimer() {
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  function scheduleAt(timestamp: number) {
    if (stopped) return
    clearWakeTimer()
    const delay = Math.max(0, timestamp - clock().getTime())
    timer = setTimeout(() => {
      timer = undefined
      void tick()
    }, delay)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  async function runOnce() {
    const now = clock().getTime()
    const link = await getLink()
    if (stopped || !link || link.status !== "active" || link.role !== "B") return nextSchedule(new Date(now)).getTime()

    const claim = await claimRun(link, now)
    if (stopped || !claim.run) return claim.nextAt

    const run: Run = {
      protocolVersion: 1,
      linkId: claim.run.linkId,
      runId: claim.run.runId,
      cutoff: claim.run.cutoff,
    }
    const controller = new AbortController()
    active = { linkId: link.linkId, controller }
    const heartbeat = setInterval(() => {
      void extendLease(link, run.runId, clock().getTime()).catch(error => controller.abort(error))
    }, LEASE_RENEW_MS)
    ;(heartbeat as unknown as { unref?: () => void }).unref?.()

    try {
      const progress: Progress = (direction, count) => markDirection(link, run.runId, direction, count, clock().getTime())
      await exchangeRun(link, run, progress, controller.signal)
      await finishRun(link, run.runId, clock().getTime())
      const completedAt = clock()
      return Date.parse(run.cutoff) < mostRecentScheduleBoundary(completedAt)
        ? completedAt.getTime()
        : nextSchedule(completedAt).getTime()
    } catch (error) {
      const errorCode = controller.signal.aborted
        ? staticErrorCode(controller.signal.reason)
        : staticErrorCode(error)
      const terminal = TERMINAL_ERRORS.has(errorCode)
      const retryAt = terminal ? undefined : clock().getTime() + retryDelay(claim.run.attempt, random)
      try {
        if (errorCode === "SYNC_REVOKED") await revokeLink(link)
        await failRun(link, run.runId, errorCode, clock().getTime(), retryAt)
      } catch {
        // A process restart or revoked generation will reclaim or discard the lease.
      }
      if (errorCode === "SYNC_COMPLETED") return Math.max(clock().getTime(), Date.parse(run.cutoff) + 1)
      return retryAt ?? nextSchedule(clock()).getTime()
    } finally {
      clearInterval(heartbeat)
      if (active?.controller === controller) active = undefined
    }
  }

  async function tick() {
    if (stopped) return
    if (running) {
      wakeAfterRun = true
      return running
    }
    running = (async () => {
      let nextAt: number
      try {
        nextAt = await runOnce()
      } catch {
        nextAt = clock().getTime() + RETRY_BASE_MS
      }
      if (!stopped) scheduleAt(wakeAfterRun ? clock().getTime() : nextAt)
    })()
    try {
      await running
    } finally {
      running = undefined
      if (wakeAfterRun && !stopped) {
        wakeAfterRun = false
        scheduleAt(clock().getTime())
      }
    }
  }

  function start() {
    if (stopped) throw new Error("Cannot restart a stopped sync worker.")
    void tick()
    return stop
  }

  function wake() {
    clearWakeTimer()
    if (running) wakeAfterRun = true
    else void tick()
  }

  function cancel(linkId: string) {
    if (active?.linkId === linkId) active.controller.abort(new Error("SYNC_REVOKED"))
  }

  function stop() {
    stopped = true
    clearWakeTimer()
    active?.controller.abort(new Error("SYNC_STOPPED"))
    return running ?? Promise.resolve()
  }

  return { start, stop, wake, cancel, runOnce }
}

let worker: ReturnType<typeof createSyncWorker> | undefined

export function startSyncWorker() {
  if (worker) {
    const existing = worker
    return () => stopWorker(existing)
  }
  const created = createSyncWorker()
  worker = created
  created.start()
  return () => stopWorker(created)
}

function stopWorker(target: ReturnType<typeof createSyncWorker>) {
  if (worker === target) worker = undefined
  return target.stop()
}

export function wakeSyncWorker() {
  worker?.wake()
}

export function cancelSync(linkId: string) {
  worker?.cancel(linkId)
}
