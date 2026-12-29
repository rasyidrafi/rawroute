import { usageEventMeasures, usagePrefix } from "../usage-projection"
import type { Database } from "bun:sqlite"
import { mapConcurrent } from "@rawroute/platform/server/concurrency"
import { exportFingerprint } from "./aliases"
import { localNodeId, syncTransaction, type Day, type Link, type Manifest, type Page, type Pull, type Run, type SyncEvent } from "./types"
import { snapshotHasher, validDay, validatePull, validateRun } from "./wire"

const MAX_PAGE_EVENTS = 500
const MAX_PAGE_BYTES = 1024 * 1024
const MAX_MANIFEST_DAYS = 500

type DayRow = { day: string; revision: number; count: number; digest: string | null; cutoff: string | null }
type EventRow = {
  id: string
  keyId: string | null
  model: string | null
  startedAt: string | null
  completedAt: string | null
  authenticatedAt: string | null
  status: number | null
  durationMs: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheCreationTokens: number | null
  totalTokens: number | null
  costMicros: number | null
  pricingConfidence: string | null
  usageAvailable: number | null
  usageAvailableType: string | null
  usageCompleteness: string | null
  usageCompletenessType: string | null
  cacheUsageKnown: number | null
  cacheUsageKnownType: string | null
}

function fail(code: string): never {
  throw new Error(code)
}

function tableExists(db: Database, name: string) {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

function canonicalUtc(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function dayOf(value: unknown) {
  if (!canonicalUtc(value)) return undefined
  return value.slice(0, 10)
}

function checkedRun(link: Link, value: Run): Run {
  const run = validateRun(value)
  if (run.linkId !== link.linkId) fail("SYNC_LINK")
  if (!canonicalUtc(link.syncFrom) || run.cutoff <= link.syncFrom) fail("SYNC_CUTOFF")
  return run
}

function effectiveDayCutoff(day: string, cutoff: string) {
  const dayEnd = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString()
  return cutoff < dayEnd ? cutoff : dayEnd
}

function eventBounds(day: string, syncFrom: string, cutoff: string) {
  const start = `${day}T00:00:00.000Z`
  const dayEnd = new Date(Date.parse(start) + 86_400_000).toISOString()
  const from = syncFrom > start ? syncFrom : start
  const to = cutoff < dayEnd ? cutoff : dayEnd
  return { from, to }
}

function hasEventRange(day: string, syncFrom: string, cutoff: string) {
  const bounds = eventBounds(day, syncFrom, cutoff)
  return bounds.from < bounds.to ? bounds : undefined
}

function syncLinkForWorkspace(db: Database, workspaceId: string) {
  if (!tableExists(db, "sync_links")) return undefined
  return db.query<{ syncFrom: string }, string>("SELECT syncFrom FROM sync_links WHERE workspaceId=? AND status='active'").get(workspaceId) ?? undefined
}

function bumpDirtyDay(db: Database, workspaceId: string, originNodeId: string, day: string) {
  const current = db.query<{ revision: number }, string[]>(
    "SELECT revision FROM sync_days WHERE workspaceId=? AND originNodeId=? AND day=?",
  ).get(workspaceId, originNodeId, day)
  if (!current) {
    db.run("INSERT INTO sync_days(workspaceId,originNodeId,day,revision,count,digest,cutoff) VALUES(?,?,?,1,0,NULL,NULL)", [workspaceId, originNodeId, day])
    return
  }
  const revision = Math.max(1, current.revision) + 1
  if (!Number.isSafeInteger(revision)) fail("SYNC_REVISION")
  db.run("UPDATE sync_days SET revision=?,digest=NULL,cutoff=NULL WHERE workspaceId=? AND originNodeId=? AND day=?", [revision, workspaceId, originNodeId, day])
}

function eventIsOutsideCachedSnapshot(db: Database, workspaceId: string, originNodeId: string, day: string, completedAt: string) {
  const row = db.query<{ digest: string | null; cutoff: string | null }, string[]>(
    "SELECT digest,cutoff FROM sync_days WHERE workspaceId=? AND originNodeId=? AND day=?",
  ).get(workspaceId, originNodeId, day)
  return Boolean(row && row.digest !== null && canonicalUtc(row.cutoff) && completedAt >= row.cutoff)
}

/** Called by the document integration inside the event write's SQLite transaction. */
export function dirtyDays(db: Database, workspaceId: string, before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): void {
  const active = syncLinkForWorkspace(db, workspaceId)
  if (!active || !canonicalUtc(active.syncFrom)) return
  const originNodeId = localNodeId(db)
  const changed = new Set<string>()
  for (const event of [before, after]) {
    if (!event) continue
    const completedAt = event.completedAt
    const day = dayOf(completedAt)
    if (!day || !canonicalUtc(completedAt) || completedAt < active.syncFrom) continue
    if (eventIsOutsideCachedSnapshot(db, workspaceId, originNodeId, day, completedAt)) continue
    changed.add(day)
  }
  for (const day of changed) bumpDirtyDay(db, workspaceId, originNodeId, day)
}

function sourceCollection(db: Database, workspaceId: string) {
  return `${usagePrefix(db)}_workspaces/${workspaceId}/usageEvents`
}

function selectSourceDays(db: Database, workspaceId: string, originNodeId: string, syncFrom: string) {
  const collection = sourceCollection(db, workspaceId)
  const rows = db.query<{ day: string }, string[]>(
    `SELECT DISTINCT substr(json_extract(data,'$.completedAt'),1,10) AS day
      FROM usage_projection_raw_events WHERE collection_path=? AND json_extract(data,'$.completedAt')>=?
      AND typeof(json_extract(data,'$.completedAt'))='text' ORDER BY day COLLATE BINARY`,
  ).all(collection, syncFrom)
  for (const { day } of rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(`${day}T00:00:00.000Z`))) continue
    db.run("INSERT INTO sync_days(workspaceId,originNodeId,day,revision,count,digest,cutoff) VALUES(?,?,?,1,0,NULL,NULL) ON CONFLICT(workspaceId,originNodeId,day) DO NOTHING", [workspaceId, originNodeId, day])
  }
}

function hasSourceDays(db: Database, workspaceId: string, originNodeId: string) {
  return Boolean(db.query("SELECT 1 FROM sync_days WHERE workspaceId=? AND originNodeId=? LIMIT 1").get(workspaceId, originNodeId))
}

/** Invalidate source hashes after a repair/rebuild while preserving empty-day tombstones. */
export function invalidateDays(db: Database, workspaceId: string): void {
  const active = syncLinkForWorkspace(db, workspaceId)
  if (!active || !canonicalUtc(active.syncFrom)) return
  const originNodeId = localNodeId(db)
  const existing = db.query<{ day: string; revision: number }, string[]>(
    "SELECT day,revision FROM sync_days WHERE workspaceId=? AND originNodeId=? ORDER BY day COLLATE BINARY",
  ).all(workspaceId, originNodeId)
  for (const row of existing) {
    const revision = Math.max(1, row.revision) + 1
    if (!Number.isSafeInteger(revision)) fail("SYNC_REVISION")
    db.run("UPDATE sync_days SET revision=?,digest=NULL,cutoff=NULL WHERE workspaceId=? AND originNodeId=? AND day=?", [revision, workspaceId, originNodeId, row.day])
  }
  selectSourceDays(db, workspaceId, originNodeId, active.syncFrom)
}

const eventSelect = `SELECT document_id AS id,
  json_extract(data,'$.gatewayKeyId') AS keyId,
  json_extract(data,'$.gatewayModelId') AS model,
  json_extract(data,'$.startedAt') AS startedAt,
  json_extract(data,'$.completedAt') AS completedAt,
  json_extract(data,'$.authenticatedAt') AS authenticatedAt,
  json_extract(data,'$.status') AS status,
  json_extract(data,'$.durationMs') AS durationMs,
  json_extract(data,'$.inputTokens') AS inputTokens,
  json_extract(data,'$.outputTokens') AS outputTokens,
  json_extract(data,'$.cacheReadTokens') AS cacheReadTokens,
  json_extract(data,'$.cacheCreationTokens') AS cacheCreationTokens,
  json_extract(data,'$.totalTokens') AS totalTokens,
  json_extract(data,'$.costMicros') AS costMicros,
  json_extract(data,'$.pricingConfidence') AS pricingConfidence,
  json_extract(data,'$.usageAvailable') AS usageAvailable,
  json_type(data,'$.usageAvailable') AS usageAvailableType,
  json_extract(data,'$.usageCompleteness') AS usageCompleteness,
  json_type(data,'$.usageCompleteness') AS usageCompletenessType,
  json_extract(data,'$.cacheUsageKnown') AS cacheUsageKnown,
  json_type(data,'$.cacheUsageKnown') AS cacheUsageKnownType
  FROM rawroute_documents INDEXED BY rawroute_documents_collection_completed_idx
  WHERE collection_path=? AND json_extract(data,'$.completedAt')>=?
    AND json_extract(data,'$.completedAt')<? AND substr(json_extract(data,'$.completedAt'),1,10)=?
    AND NOT EXISTS (SELECT 1 FROM usage_projection_history h WHERE h.sourcePath=rawroute_documents.path AND h.disposition='excluded')`

function decodedBoolean(value: number | null, type: string | null) {
  if (type === null) return undefined
  if (type === "true") return true
  if (type === "false") return false
  return value === 1 ? true : value === 0 ? false : null
}

function sourceEvent(db: Database, link: Link, row: EventRow): SyncEvent {
  if (!row.id || !canonicalUtc(row.completedAt)) fail("SYNC_EVENT")
  const model = typeof row.model === "string" && row.model ? row.model : undefined
  const authenticatedAt = canonicalUtc(row.authenticatedAt) ? row.authenticatedAt : canonicalUtc(row.startedAt) ? row.startedAt : row.completedAt
  const event: Record<string, unknown> = {
    gatewayKeyId: typeof row.keyId === "string" ? row.keyId : "",
    gatewayModelId: model,
    completedAt: row.completedAt,
    status: row.status,
    durationMs: row.durationMs,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    totalTokens: row.totalTokens,
    costMicros: row.costMicros,
    pricingConfidence: row.pricingConfidence,
    usageAvailable: decodedBoolean(row.usageAvailable, row.usageAvailableType),
    usageCompleteness: row.usageCompletenessType === null ? undefined : row.usageCompleteness,
    cacheUsageKnown: decodedBoolean(row.cacheUsageKnown, row.cacheUsageKnownType),
  }
  return {
    id: row.id,
    fingerprint: row.keyId ? exportFingerprint(db, link, row.keyId, authenticatedAt) : "",
    completedAt: row.completedAt,
    authenticatedAt,
    model: model ?? "unknown",
    measures: usageEventMeasures(event),
  }
}

function* pageSourceEvents(db: Database, link: Link, day: string, cutoff: string, cursor: number): Iterable<SyncEvent> {
  const bounds = hasEventRange(day, link.syncFrom, cutoff)
  if (!bounds) return
  const statement = db.query<EventRow, (string | number)[]>(
    `${eventSelect} ORDER BY document_id COLLATE BINARY LIMIT ? OFFSET ?`,
  )
  for (const row of statement.iterate(sourceCollection(db, link.workspaceId), bounds.from, bounds.to, day, MAX_PAGE_EVENTS, cursor)) {
    yield sourceEvent(db, link, row)
  }
}

function* iterateSourceEvents(db: Database, link: Link, day: string, cutoff: string): Iterable<SyncEvent> {
  const bounds = hasEventRange(day, link.syncFrom, cutoff)
  if (!bounds) return
  const statement = db.query<EventRow, string[]>(`${eventSelect} ORDER BY document_id COLLATE BINARY`)
  for (const row of statement.iterate(sourceCollection(db, link.workspaceId), bounds.from, bounds.to, day)) yield sourceEvent(db, link, row)
}

function computeDay(db: Database, link: Link, day: string, cutoff: string) {
  const hasher = snapshotHasher()
  let count = 0
  for (const event of iterateSourceEvents(db, link, day, cutoff)) {
    hasher.add(event)
    count++
  }
  return { count, digest: hasher.digest() }
}

function sourceDay(db: Database, link: Link, row: DayRow, cutoff: string): Day {
  const effectiveCutoff = effectiveDayCutoff(row.day, cutoff)
  const needsRefresh = row.digest === null || row.cutoff !== effectiveCutoff
  let revision = Math.max(1, row.revision)
  let count = row.count
  let digest = row.digest
  if (needsRefresh) {
    const computed = computeDay(db, link, row.day, cutoff)
    if (row.digest !== null && (computed.digest !== row.digest || row.cutoff !== effectiveCutoff)) {
      revision++
      if (!Number.isSafeInteger(revision)) fail("SYNC_REVISION")
    }
    count = computed.count
    digest = computed.digest
    db.run("UPDATE sync_days SET revision=?,count=?,digest=?,cutoff=? WHERE workspaceId=? AND originNodeId=? AND day=?", [revision, count, digest, effectiveCutoff, link.workspaceId, localNodeId(db), row.day])
  }
  if (digest === null) fail("SYNC_REVISION")
  return validDay({ day: row.day, revision, count, digest })
}

type ManifestEntry = { direction: "source" | "active"; day: Day }

/** Refresh only dirty source days and the day whose cutoff has advanced. */
export function manifest(link: Link, value: Run, cursor: number): Promise<Manifest> {
  const run = checkedRun(link, value)
  if (!Number.isSafeInteger(cursor) || cursor < 0) fail("SYNC_CURSOR")
  return (async () => {
    const sourceDays = await syncTransaction(link, db => {
      const originNodeId = localNodeId(db)
      if (!hasSourceDays(db, link.workspaceId, originNodeId)) selectSourceDays(db, link.workspaceId, originNodeId, link.syncFrom)
      return db.query<{ day: string; digest: string | null; cutoff: string | null }, string[]>(
        "SELECT day,digest,cutoff FROM sync_days WHERE workspaceId=? AND originNodeId=? AND day COLLATE BINARY<=? ORDER BY day COLLATE BINARY",
      ).all(link.workspaceId, originNodeId, run.cutoff.slice(0, 10))
        .filter(row => hasEventRange(row.day, link.syncFrom, run.cutoff) !== undefined
          && (row.digest === null || row.cutoff !== effectiveDayCutoff(row.day, run.cutoff)))
        .map(row => row.day)
    })
    // Each dirty day gets its own short transaction so large workspaces yield the
    // shared SQLite queue between days instead of holding it for a full rebuild.
    await mapConcurrent(sourceDays, 1, day => syncTransaction(link, db => {
      const originNodeId = localNodeId(db)
      const row = db.query<DayRow, string[]>(
        "SELECT day,revision,count,digest,cutoff FROM sync_days WHERE workspaceId=? AND originNodeId=? AND day=?",
      ).get(link.workspaceId, originNodeId, day)
      if (row) sourceDay(db, link, row, run.cutoff)
    }))
    return syncTransaction(link, db => {
      const originNodeId = localNodeId(db)
      const sourceRows = db.query<DayRow, string[]>(
        "SELECT day,revision,count,digest,cutoff FROM sync_days WHERE workspaceId=? AND originNodeId=? AND day COLLATE BINARY<=? ORDER BY day COLLATE BINARY",
      ).all(link.workspaceId, originNodeId, run.cutoff.slice(0, 10))
        .filter(row => hasEventRange(row.day, link.syncFrom, run.cutoff) !== undefined)
      const source = sourceRows.map(row => {
        if (row.digest === null) fail("SYNC_REVISION")
        return validDay({ day: row.day, revision: row.revision, count: row.count, digest: row.digest })
      })
      const activeRows = db.query<DayRow, string[]>(
        "SELECT day,revision,count,digest,cutoff FROM sync_days WHERE workspaceId=? AND originNodeId=? AND digest IS NOT NULL AND day COLLATE BINARY<=? ORDER BY day COLLATE BINARY",
      ).all(link.workspaceId, link.peerId, run.cutoff.slice(0, 10))
        .filter(row => hasEventRange(row.day, link.syncFrom, run.cutoff) !== undefined)
      const active = activeRows.map(row => validDay({ day: row.day, revision: row.revision, count: row.count, digest: row.digest }))
      const entries: ManifestEntry[] = [
        ...source.map(day => ({ direction: "source" as const, day })),
        ...active.map(day => ({ direction: "active" as const, day })),
      ].sort((left, right) => left.day.day < right.day.day ? -1 : left.day.day > right.day.day ? 1 : left.direction === right.direction ? 0 : left.direction === "source" ? -1 : 1)
      if (cursor > entries.length) fail("SYNC_CURSOR")
      const page = entries.slice(cursor, cursor + MAX_MANIFEST_DAYS)
      const next = cursor + page.length < entries.length ? cursor + page.length : null
      return {
        ...run,
        source: page.filter(entry => entry.direction === "source").map(entry => entry.day),
        active: page.filter(entry => entry.direction === "active").map(entry => entry.day),
        next,
      }
    })
  })()
}

function sameDaySnapshot(row: DayRow | null | undefined, pull: Pull) {
  if (!row) return false
  const expectedCutoff = effectiveDayCutoff(pull.snapshot.day, pull.cutoff)
  return row.revision === pull.snapshot.revision && row.count === pull.snapshot.count && row.digest === pull.snapshot.digest && row.cutoff === expectedCutoff
}

function pageBytes(page: Page) {
  return Buffer.byteLength(JSON.stringify(page), "utf8")
}

/** Event cursor is a zero-based offset in BINARY event-ID order. */
export function pullPage(link: Link, value: Pull): Promise<Page> {
  const pull = validatePull(value)
  if (pull.linkId !== link.linkId) fail("SYNC_LINK")
  if (!canonicalUtc(link.syncFrom) || pull.cutoff <= link.syncFrom) fail("SYNC_CUTOFF")
  if (!hasEventRange(pull.snapshot.day, link.syncFrom, pull.cutoff)) fail("SYNC_RANGE")
  return syncTransaction(link, db => {
    const originNodeId = localNodeId(db)
    const row = db.query<DayRow, string[]>(
      "SELECT day,revision,count,digest,cutoff FROM sync_days WHERE workspaceId=? AND originNodeId=? AND day=?",
    ).get(link.workspaceId, originNodeId, pull.snapshot.day)
    if (!sameDaySnapshot(row, pull)) fail("SYNC_REVISION")
    if (pull.cursor > pull.snapshot.count) fail("SYNC_CURSOR")
    const candidateEvents: SyncEvent[] = []
    const initial: Page = { ...pull, originNodeId, events: candidateEvents, done: pull.cursor === pull.snapshot.count }
    const emptyPageBytes = pageBytes(initial)
    if (emptyPageBytes > MAX_PAGE_BYTES) fail("SYNC_PAGE_SIZE")
    let encodedEventBytes = 0
    let byteLimitReached = false
    let oversizedEvent = false
    for (const event of pageSourceEvents(db, link, pull.snapshot.day, pull.cutoff, pull.cursor)) {
      if (byteLimitReached || candidateEvents.length >= MAX_PAGE_EVENTS) continue
      const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8")
      const projectedBytes = emptyPageBytes + encodedEventBytes + eventBytes + (candidateEvents.length ? 1 : 0)
      if (projectedBytes > MAX_PAGE_BYTES) {
        byteLimitReached = true
        oversizedEvent = candidateEvents.length === 0
        continue
      }
      candidateEvents.push(event)
      encodedEventBytes += eventBytes + (candidateEvents.length > 1 ? 1 : 0)
    }
    if (oversizedEvent) fail("SYNC_PAGE_SIZE")
    if (pull.cursor < pull.snapshot.count && candidateEvents.length === 0) fail("SYNC_REVISION")
    const page: Page = { ...pull, originNodeId, events: candidateEvents, done: pull.cursor + candidateEvents.length === pull.snapshot.count }
    if (pageBytes(page) > MAX_PAGE_BYTES) fail("SYNC_PAGE_SIZE")
    return page
  })
}
