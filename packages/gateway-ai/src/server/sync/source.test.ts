import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { Link } from "./types"

let db: Database

mock.module("./types", () => ({
  localNodeId: (database: Database) => database.query<{ nodeId: string }, []>("SELECT nodeId FROM sync_identity").get()!.nodeId,
  syncTransaction: async (_link: Link, fn: (database: Database) => unknown) => db.transaction(() => fn(db))(),
}))
mock.module("./aliases", () => ({
  exportFingerprint: (_database: Database, _link: Link, keyId: string, at: string) => keyId
    ? at < "2026-12-29T12:00:00.000Z" ? "1".repeat(64) : "2".repeat(64)
    : "",
}))

const { dirtyDays, invalidateDays, manifest, pullPage } = await import("./source")

const link: Link = {
  linkId: "link-1",
  peerId: "peer-1",
  peerKey: "peer-key",
  workspaceId: "workspace-1",
  role: "A",
  origin: "https://a.example",
  syncFrom: "2026-12-29T00:00:00.000Z",
  secret: "sealed",
  status: "active",
  generation: 1,
  createdAt: "2026-12-29T00:00:00.000Z",
}

function event(id: string, completedAt: string, model = "model-a") {
  return {
    id,
    gatewayKeyId: "key-a",
    gatewayModelId: model,
    completedAt,
    status: 200,
    durationMs: 2,
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 3,
    costMicros: 123,
    pricingConfidence: "exact",
    usageAvailable: true,
    usageCompleteness: "complete",
    cacheUsageKnown: true,
  }
}

function setup() {
  db = new Database(":memory:")
  db.exec(`
    CREATE TABLE rawroute_documents(path TEXT PRIMARY KEY, collection_path TEXT NOT NULL, document_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX rawroute_documents_collection_document_idx ON rawroute_documents(collection_path,document_id);
    CREATE INDEX rawroute_documents_collection_completed_idx ON rawroute_documents(collection_path,json_extract(data,'$.completedAt'));
    CREATE TABLE usage_projection_history(sourcePath TEXT PRIMARY KEY,disposition TEXT NOT NULL);
    CREATE VIEW usage_projection_raw_events AS SELECT d.path,d.collection_path,d.document_id,d.data FROM rawroute_documents d
      WHERE NOT EXISTS (SELECT 1 FROM usage_projection_history h WHERE h.sourcePath=d.path AND h.disposition='excluded');
    CREATE TABLE sync_identity(nodeId TEXT NOT NULL);
    INSERT INTO sync_identity VALUES ('local-1');
    CREATE TABLE sync_links(workspaceId TEXT NOT NULL, syncFrom TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO sync_links VALUES ('workspace-1','2026-12-29T00:00:00.000Z','active');
    CREATE TABLE sync_days(workspaceId TEXT NOT NULL,originNodeId TEXT NOT NULL,day TEXT NOT NULL,revision INTEGER NOT NULL,count INTEGER NOT NULL,digest TEXT,snapshot TEXT,cutoff TEXT,PRIMARY KEY(workspaceId,originNodeId,day));
  `)
}

function saveEvent(value: ReturnType<typeof event>) {
  const collection = "rawroute_workspaces/workspace-1/usageEvents"
  const path = `${collection}/${value.id}`
  db.run("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)", [
    path, collection, value.id, JSON.stringify(value),
  ])
  return path
}

function run(cutoff: string) {
  return { protocolVersion: 1 as const, linkId: link.linkId, runId: `run-${cutoff}`, cutoff }
}

beforeEach(setup)
afterEach(() => db.close())

test("dirty and rebuild invalidation bump only local source revisions and keep empty days", () => {
  const first = event("first", "2026-12-29T10:00:00.000Z")
  const moved = event("first", "2026-12-30T10:00:00.000Z")
  saveEvent(moved)
  db.run("INSERT INTO sync_days VALUES('workspace-1','peer-1','2026-12-29',5,3,'peer-digest',NULL,NULL)")

  expect(() => db.transaction(() => {
    dirtyDays(db, link.workspaceId, undefined, first)
    throw new Error("rollback")
  })()).toThrow("rollback")
  expect(db.query("SELECT 1 FROM sync_days WHERE originNodeId='local-1'").get()).toBeNull()

  db.transaction(() => dirtyDays(db, link.workspaceId, undefined, first))()
  db.transaction(() => dirtyDays(db, link.workspaceId, first, moved))()
  db.transaction(() => invalidateDays(db, link.workspaceId))()

  expect(db.query("SELECT originNodeId,day,revision,digest FROM sync_days ORDER BY originNodeId,day").all()).toEqual([
    { originNodeId: "local-1", day: "2026-12-29", revision: 3, digest: null },
    { originNodeId: "local-1", day: "2026-12-30", revision: 2, digest: null },
    { originNodeId: "peer-1", day: "2026-12-29", revision: 5, digest: "peer-digest" },
  ])
})

test("manifest advances the cutoff and pullPage uses event offsets with a 500-event bound", async () => {
  for (let index = 0; index < 503; index++) {
    saveEvent(event(`event-${String(index).padStart(3, "0")}`, "2026-12-29T12:30:00.000Z", index === 0 ? "" : "model-a"))
  }
  const excludedPath = saveEvent(event("excluded-event", "2026-12-29T12:30:00.000Z"))
  db.run("INSERT INTO usage_projection_history VALUES(?, 'excluded')", [excludedPath])

  const beforeEvents = await manifest(link, run("2026-12-29T12:00:00.000Z"), 0)
  expect(beforeEvents.source).toHaveLength(1)
  expect(beforeEvents.source[0]).toMatchObject({ day: "2026-12-29", revision: 1, count: 0 })

  const advanced = await manifest(link, run("2026-12-29T13:00:00.000Z"), 0)
  const snapshot = advanced.source[0]!
  expect(snapshot).toMatchObject({ day: "2026-12-29", revision: 2, count: 503 })

  const first = await pullPage(link, { ...run("2026-12-29T13:00:00.000Z"), snapshot, cursor: 0 })
  const second = await pullPage(link, { ...run("2026-12-29T13:00:00.000Z"), snapshot, cursor: 500 })
  expect(first.events).toHaveLength(500)
  expect(first.events[0]?.id).toBe("event-000")
  expect(first.events[0]?.model).toBe("unknown")
  expect(first.events[0]?.measures.modelCoveredRequests).toBe(0)
  expect(first.done).toBe(false)
  expect(second.events.map(value => value.id)).toEqual(["event-500", "event-501", "event-502"])
  expect(second.done).toBe(true)
})

test("writes at or after the stored cutoff keep the same-day snapshot valid until the cutoff advances", async () => {
  const included = event("included", "2026-12-29T10:00:00.000Z")
  saveEvent(included)
  const first = await manifest(link, run("2026-12-29T11:00:00.000Z"), 0)
  const original = first.source[0]!
  expect(original).toMatchObject({ revision: 1, count: 1 })

  const postCutoff = event("post-cutoff", "2026-12-29T11:00:00.000Z")
  const path = saveEvent(postCutoff)
  db.transaction(() => dirtyDays(db, link.workspaceId, undefined, postCutoff))()

  const sameCutoff = await manifest(link, run("2026-12-29T11:00:00.000Z"), 0)
  expect(sameCutoff.source[0]).toEqual(original)
  const unchangedPage = await pullPage(link, { ...run("2026-12-29T11:00:00.000Z"), snapshot: original, cursor: 0 })
  expect(unchangedPage.events.map(value => value.id)).toEqual(["included"])

  const advanced = await manifest(link, run("2026-12-29T12:00:00.000Z"), 0)
  expect(advanced.source[0]).toMatchObject({ revision: 2, count: 2 })
  const page = await pullPage(link, { ...run("2026-12-29T12:00:00.000Z"), snapshot: advanced.source[0]!, cursor: 0 })
  expect(page.events.map(value => value.id)).toEqual(["included", "post-cutoff"])
  expect(db.query("SELECT 1 FROM rawroute_documents WHERE path=?").get(path)).not.toBeNull()
})

test("a late correction to an included event invalidates its snapshot even when moved past the cutoff", async () => {
  const before = event("late-correction", "2026-12-29T10:00:00.000Z")
  const path = saveEvent(before)
  const first = await manifest(link, run("2026-12-29T11:00:00.000Z"), 0)
  const original = first.source[0]!
  const after = { ...before, completedAt: "2026-12-29T11:30:00.000Z", costMicros: 456 }
  db.run("UPDATE rawroute_documents SET data=? WHERE path=?", [JSON.stringify(after), path])
  db.transaction(() => dirtyDays(db, link.workspaceId, before, after))()

  const corrected = await manifest(link, run("2026-12-29T11:00:00.000Z"), 0)
  expect(corrected.source[0]).toMatchObject({ revision: 2, count: 0 })
  expect(corrected.source[0]?.digest).not.toBe(original.digest)
})

test("alias invalidation still marks a cached local day dirty", async () => {
  saveEvent(event("alias-day", "2026-12-29T10:00:00.000Z"))
  const first = await manifest(link, run("2026-12-29T11:00:00.000Z"), 0)
  const original = first.source[0]!

  db.transaction(() => invalidateDays(db, link.workspaceId))()
  const dirty = db.query<{ revision: number; digest: string | null; cutoff: string | null }, string[]>(
    "SELECT revision,digest,cutoff FROM sync_days WHERE workspaceId=? AND originNodeId='local-1' AND day=?",
  ).get(link.workspaceId, original.day)
  expect(dirty).toEqual({ revision: 2, digest: null, cutoff: null })

  const refreshed = await manifest(link, run("2026-12-29T11:00:00.000Z"), 0)
  expect(refreshed.source[0]).toEqual({ ...original, revision: 2 })
})

test("exports the authentication identity time and falls back to startedAt for legacy events", async () => {
  const crossRotation = {
    ...event("cross-rotation", "2026-12-29T12:30:00.000Z"),
    startedAt: "2026-12-29T12:00:01.000Z",
    authenticatedAt: "2026-12-29T11:59:59.000Z",
  }
  saveEvent(crossRotation)
  const legacyStart = { ...event("legacy-start", "2026-12-29T12:30:00.000Z"), startedAt: "2026-12-29T11:59:58.000Z" }
  saveEvent(legacyStart)
  const unknownStart = { ...event("fallback-start", "2026-12-29T12:30:00.000Z"), startedAt: "not-a-time" }
  saveEvent(unknownStart)
  const result = await manifest(link, run("2026-12-29T13:00:00.000Z"), 0)
  const page = await pullPage(link, { ...run("2026-12-29T13:00:00.000Z"), snapshot: result.source[0]!, cursor: 0 })
  expect(page.events).toMatchObject([
    { id: "cross-rotation", completedAt: crossRotation.completedAt, authenticatedAt: crossRotation.authenticatedAt, fingerprint: "1".repeat(64) },
    { id: "fallback-start", completedAt: unknownStart.completedAt, authenticatedAt: unknownStart.completedAt, fingerprint: "2".repeat(64) },
    { id: "legacy-start", completedAt: legacyStart.completedAt, authenticatedAt: legacyStart.startedAt, fingerprint: "1".repeat(64) },
  ])
})

test("pullPage also stops at the one-mebibyte wire limit", async () => {
  saveEvent(event("large-a", "2026-12-29T10:00:00.000Z", "a".repeat(600_000)))
  saveEvent(event("large-b", "2026-12-29T10:01:00.000Z", "b".repeat(600_000)))
  const result = await manifest(link, run("2026-12-29T11:00:00.000Z"), 0)
  const page = await pullPage(link, { ...run("2026-12-29T11:00:00.000Z"), snapshot: result.source[0]!, cursor: 0 })
  expect(page.events).toHaveLength(1)
  expect(page.done).toBe(false)
  expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(1024 * 1024)
})
