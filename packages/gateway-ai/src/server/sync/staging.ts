import { createHash } from "node:crypto"
import type { Database } from "bun:sqlite"
import { usagePrefix } from "../usage-projection"
import { bumpSyncRevision, invalidateSyncUsage } from "../analytics"
import { projectSnapshot } from "./projection"
import { syncTransaction, type Link, type Page, type SyncEvent } from "./types"
import { snapshotDigest, validatePage } from "./wire"

interface RunRow {
  runId: string
  generation: number
  cutoff: string
  leaseUntil: string | null
  finishedAt: string | null
  startedAt: string
}

interface SnapshotRow {
  id: string
  revision: number
  count: number
  digest: string
  runId: string
  cutoff: string
}

interface StageState {
  nextCursor: number
  complete: number
}

interface StagePageRow {
  cursor: number
  endCursor: number
  digest: string
  done: number
}

interface StoredEvent {
  eventId: string
  fingerprint: string
  completedAt: string
  authenticatedAt: string | null
  model: string
  measures: string
}

interface StageResult {
  published: boolean
  revisionChanged: boolean
}

function fail(code: "SYNC_CONFLICT" | "SYNC_REVISION"): never {
  throw new Error(code)
}

function compareBinary(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"))
}

function snapshotId(link: Link, page: Page): string {
  return createHash("sha256")
    .update(JSON.stringify(["rawroute-sync-stage", 1, link.linkId, page.runId, page.originNodeId, page.snapshot.day, page.snapshot.revision]))
    .digest("hex")
}

function pageDigest(page: Page): string {
  return createHash("sha256")
    .update(`${page.cursor}\0${page.done ? "1" : "0"}\0${snapshotDigest(page.events)}`)
    .digest("hex")
}

function nowIso(): string {
  return new Date().toISOString()
}

function dayIsInRun(link: Link, page: Page): boolean {
  const from = Date.parse(link.syncFrom)
  const cutoff = Date.parse(page.cutoff)
  const dayStart = Date.parse(`${page.snapshot.day}T00:00:00.000Z`)
  const nextDay = dayStart + 86_400_000
  return Number.isFinite(from) && Number.isFinite(cutoff) && dayStart < cutoff && nextDay > from
}

function assertRunIsCurrent(db: Database, link: Link, page: Page, now: string) {
  const run = db.query<RunRow, string[]>(`SELECT runId, generation, cutoff, leaseUntil, finishedAt, startedAt
    FROM sync_runs WHERE runId = ? AND linkId = ?`).get(page.runId, link.linkId)
  if (!run || run.generation !== link.generation || run.finishedAt !== null || run.cutoff !== page.cutoff
    || (run.leaseUntil !== null && run.leaseUntil <= now)) fail("SYNC_CONFLICT")

  // A newer live lease supersedes this run even when an old row remains unfinished.
  const newest = db.query<Pick<RunRow, "runId">, [string, number]>(`SELECT runId FROM sync_runs
    WHERE linkId = ? AND generation = ?
    ORDER BY startedAt DESC, runId DESC LIMIT 1`).get(link.linkId, link.generation)
  if (!newest || newest.runId !== page.runId) fail("SYNC_CONFLICT")
}

function cleanupAbandoned(db: Database, link: Link, now: string) {
  const abandoned = db.query<{ id: string }, (string | number)[]>(`SELECT s.id FROM sync_snapshots s
    WHERE s.workspaceId = ? AND s.originNodeId = ?
      AND NOT EXISTS (SELECT 1 FROM sync_days d WHERE d.snapshot = s.id)
      AND NOT EXISTS (
        SELECT 1 FROM sync_runs r WHERE r.runId = s.runId AND r.linkId = ?
          AND r.generation = ? AND r.finishedAt IS NULL
          AND r.pushStatus <> 'failed' AND r.pullStatus <> 'failed'
          AND (r.leaseUntil IS NULL OR r.leaseUntil > ?)
          AND r.runId = (SELECT current.runId FROM sync_runs current
            WHERE current.linkId = r.linkId AND current.generation = r.generation
            ORDER BY current.startedAt DESC, current.runId DESC LIMIT 1)
      )`).all(link.workspaceId, link.peerId, link.linkId, link.generation, now)
  for (const { id } of abandoned) deleteSnapshot(db, id)
}

function deleteSnapshot(db: Database, id: string) {
  // Explicit child cleanup also works when the platform connection has foreign keys disabled.
  db.run("DELETE FROM sync_stage_pages WHERE snapshot = ?", [id])
  db.run("DELETE FROM sync_stage_state WHERE snapshot = ?", [id])
  db.run("DELETE FROM sync_peer_buckets WHERE snapshot = ?", [id])
  db.run("DELETE FROM sync_peer_events WHERE snapshot = ?", [id])
  db.run("DELETE FROM sync_snapshots WHERE id = ?", [id])
}

function assertNoEventCollision(db: Database, link: Link, page: Page, event: SyncEvent) {
  const collection = `${usagePrefix(db)}_workspaces/${link.workspaceId}/usageEvents`
  if (db.query("SELECT 1 FROM rawroute_documents WHERE collection_path = ? AND document_id = ? LIMIT 1")
    .get(collection, event.id)) fail("SYNC_CONFLICT")

  const peerCollision = db.query(`SELECT 1 FROM sync_peer_events e
    JOIN sync_days d ON d.snapshot = e.snapshot
    WHERE d.workspaceId = ? AND e.eventId = ?
      AND (d.originNodeId <> ? OR d.day <> ?)
    LIMIT 1`).get(link.workspaceId, event.id, page.originNodeId, page.snapshot.day)
  if (peerCollision) fail("SYNC_CONFLICT")
}

function* storedEvents(db: Database, id: string): Iterable<SyncEvent> {
  const rows = db.query<StoredEvent, [string]>(`SELECT eventId, fingerprint, completedAt, authenticatedAt, model, measures
    FROM sync_peer_events WHERE snapshot = ? ORDER BY eventId COLLATE BINARY`)
  for (const row of rows.iterate(id)) {
    yield {
      id: row.eventId,
      fingerprint: row.fingerprint,
      completedAt: row.completedAt,
      ...(row.authenticatedAt === null ? {} : { authenticatedAt: row.authenticatedAt }),
      model: row.model,
      measures: JSON.parse(row.measures) as SyncEvent["measures"],
    }
  }
}

function assertSnapshotMetadata(snapshot: SnapshotRow, page: Page) {
  if (snapshot.revision !== page.snapshot.revision) fail("SYNC_REVISION")
  if (snapshot.count !== page.snapshot.count || snapshot.digest !== page.snapshot.digest
    || snapshot.runId !== page.runId || snapshot.cutoff !== page.cutoff) fail("SYNC_CONFLICT")
}

function assertStagedEventsStillUnique(db: Database, link: Link, page: Page, id: string) {
  const collection = `${usagePrefix(db)}_workspaces/${link.workspaceId}/usageEvents`
  const localCollision = db.query(`SELECT 1 FROM sync_peer_events staged
    JOIN rawroute_documents local ON local.collection_path = ? AND local.document_id = staged.eventId
    WHERE staged.snapshot = ? LIMIT 1`).get(collection, id)
  if (localCollision) fail("SYNC_CONFLICT")

  const peerCollision = db.query(`SELECT 1 FROM sync_peer_events staged
    JOIN sync_peer_events activeEvent ON activeEvent.eventId = staged.eventId AND activeEvent.snapshot <> staged.snapshot
    JOIN sync_days activeDay ON activeDay.snapshot = activeEvent.snapshot
    WHERE staged.snapshot = ? AND activeDay.workspaceId = ?
      AND (activeDay.originNodeId <> ? OR activeDay.day <> ?)
    LIMIT 1`).get(id, link.workspaceId, page.originNodeId, page.snapshot.day)
  if (peerCollision) fail("SYNC_CONFLICT")
}

function stage(db: Database, link: Link, page: Page): StageResult {
  const now = nowIso()
  assertRunIsCurrent(db, link, page, now)
  cleanupAbandoned(db, link, now)

  const active = db.query<{ revision: number; count: number; digest: string; cutoff: string | null }, string[]>(`SELECT revision, count, digest, cutoff
    FROM sync_days WHERE workspaceId = ? AND originNodeId = ? AND day = ?`)
    .get(link.workspaceId, page.originNodeId, page.snapshot.day)
  if (active && page.snapshot.revision < active.revision) fail("SYNC_CONFLICT")
  if (active?.cutoff && page.cutoff < active.cutoff) fail("SYNC_CONFLICT")
  if (active && page.snapshot.revision === active.revision
    && (page.snapshot.digest !== active.digest || page.snapshot.count !== active.count)) fail("SYNC_CONFLICT")

  const id = snapshotId(link, page)
  const priorRevision = db.query<Pick<SnapshotRow, "id" | "revision">, string[]>(`SELECT s.id, s.revision
    FROM sync_snapshots s LEFT JOIN sync_days d ON d.snapshot = s.id
    WHERE s.workspaceId = ? AND s.originNodeId = ? AND s.day = ? AND s.runId = ?
      AND d.snapshot IS NULL
    ORDER BY s.revision DESC LIMIT 1`).get(link.workspaceId, page.originNodeId, page.snapshot.day, page.runId)
  if (priorRevision && priorRevision.id !== id) {
    if (page.snapshot.revision < priorRevision.revision) fail("SYNC_CONFLICT")
    deleteSnapshot(db, priorRevision.id)
    return { published: false, revisionChanged: true }
  }

  const current = db.query<SnapshotRow, string[]>(`SELECT id, revision, count, digest, runId, cutoff
    FROM sync_snapshots WHERE id = ?`).get(id)
  if (current) assertSnapshotMetadata(current, page)
  else {
    db.run(`INSERT INTO sync_snapshots (id, workspaceId, originNodeId, day, revision, count, digest, runId, cutoff, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, link.workspaceId, page.originNodeId, page.snapshot.day,
      page.snapshot.revision, page.snapshot.count, page.snapshot.digest, page.runId, page.cutoff, now])
    db.run("INSERT INTO sync_stage_state (snapshot, nextCursor, complete) VALUES (?, 0, 0)", [id])
  }

  const savedPage = db.query<StagePageRow, (string | number)[]>(`SELECT cursor, endCursor, digest, done
    FROM sync_stage_pages WHERE snapshot = ? AND cursor = ?`).get(id, page.cursor)
  const incomingDigest = pageDigest(page)
  const endCursor = page.cursor + page.events.length
  if (savedPage) {
    if (savedPage.endCursor !== endCursor || savedPage.digest !== incomingDigest || savedPage.done !== Number(page.done)) fail("SYNC_CONFLICT")
    return { published: false, revisionChanged: false }
  }

  const state = db.query<StageState, string[]>("SELECT nextCursor, complete FROM sync_stage_state WHERE snapshot = ?").get(id)
  if (!state || state.complete || state.nextCursor !== page.cursor) fail("SYNC_CONFLICT")
  if (!page.done && page.events.length === 0) fail("SYNC_CONFLICT")
  if (page.done && endCursor !== page.snapshot.count) fail("SYNC_CONFLICT")
  if (!page.done && endCursor >= page.snapshot.count) fail("SYNC_CONFLICT")

  if (page.events.length) {
    const previous = db.query<{ eventId: string }, string[]>(`SELECT eventId FROM sync_peer_events
      WHERE snapshot = ? ORDER BY eventId COLLATE BINARY DESC LIMIT 1`).get(id)
    if (previous && compareBinary(previous.eventId, page.events[0]!.id) >= 0) fail("SYNC_CONFLICT")
  }

  for (const event of page.events) {
    const eventAt = Date.parse(event.completedAt)
    if (event.completedAt.slice(0, 10) !== page.snapshot.day || eventAt < Date.parse(link.syncFrom) || eventAt >= Date.parse(page.cutoff)) fail("SYNC_CONFLICT")
    assertNoEventCollision(db, link, page, event)
    db.run(`INSERT INTO sync_peer_events (snapshot, originNodeId, eventId, fingerprint, completedAt, authenticatedAt, model, measures, localKeyId, mapping)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`, [id, page.originNodeId, event.id, event.fingerprint,
      event.completedAt, event.authenticatedAt ?? null, event.model, JSON.stringify(event.measures)])
  }

  db.run("INSERT INTO sync_stage_pages (snapshot, cursor, endCursor, digest, done) VALUES (?, ?, ?, ?, ?)",
    [id, page.cursor, endCursor, incomingDigest, Number(page.done)])
  db.run("UPDATE sync_stage_state SET nextCursor = ?, complete = ? WHERE snapshot = ?", [endCursor, Number(page.done), id])
  if (!page.done) return { published: false, revisionChanged: false }

  const count = db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM sync_peer_events WHERE snapshot = ?").get(id)?.count ?? -1
  if (count !== page.snapshot.count || snapshotDigest(storedEvents(db, id)) !== page.snapshot.digest) fail("SYNC_CONFLICT")
  assertStagedEventsStillUnique(db, link, page, id)

  // A valid empty snapshot is evidence of deletion; the revision and full digest are verified above.
  db.run(`INSERT INTO sync_days (workspaceId, originNodeId, day, revision, count, digest, snapshot, cutoff)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspaceId, originNodeId, day) DO UPDATE SET
      revision = excluded.revision, count = excluded.count, digest = excluded.digest, snapshot = excluded.snapshot, cutoff = excluded.cutoff`,
  [link.workspaceId, page.originNodeId, page.snapshot.day, page.snapshot.revision, page.snapshot.count, page.snapshot.digest, id, page.cutoff])

  projectSnapshot(db, link, id)
  bumpSyncRevision(db, link.workspaceId)

  const older = db.query<{ id: string }, string[]>(`SELECT id FROM sync_snapshots
    WHERE workspaceId = ? AND originNodeId = ? AND day = ? AND id <> ?`).all(link.workspaceId, page.originNodeId, page.snapshot.day, id)
  for (const row of older) deleteSnapshot(db, row.id)
  return { published: true, revisionChanged: false }
}

export async function stagePage(link: Link, incoming: Page): Promise<void> {
  const page = validatePage(incoming)
  if (page.linkId !== link.linkId || page.originNodeId !== link.peerId || !dayIsInRun(link, page)) fail("SYNC_CONFLICT")
  for (let index = 1; index < page.events.length; index++) {
    if (compareBinary(page.events[index - 1]!.id, page.events[index]!.id) >= 0) fail("SYNC_CONFLICT")
  }
  const result = await syncTransaction(link, db => stage(db, link, page), outcome => {
    if (outcome.published) invalidateSyncUsage(link.workspaceId)
  })
  if (result.revisionChanged) fail("SYNC_REVISION")
}
