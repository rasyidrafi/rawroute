import { beforeEach, describe, expect, mock, test } from "bun:test"
import { Database } from "bun:sqlite"
import { usageEventMeasures, usagePrefix } from "../usage-projection"
import type { Link, Page, SyncEvent } from "./types"
import { snapshotDigest } from "./wire"

let db: Database
let projected: string[] = []
let bumped: string[] = []
let invalidated: string[] = []

mock.module("./types", () => ({
  syncTransaction: async (_link: Link, fn: (database: Database) => unknown, afterCommit?: (result: unknown) => void) => {
    const result = db.transaction(() => fn(db))()
    afterCommit?.(result)
    return result
  },
}))
mock.module("./projection", () => ({
  projectSnapshot: (_database: Database, _link: Link, id: string) => { projected.push(id) },
}))
mock.module("../analytics", () => ({
  bumpSyncRevision: (_database: Database, workspaceId: string) => { bumped.push(workspaceId) },
  invalidateSyncUsage: (workspaceId: string) => { invalidated.push(workspaceId) },
}))

const { stagePage } = await import("./staging")

const link: Link = {
  linkId: "link-1",
  peerId: "node-peer",
  peerKey: "peer-public-key",
  workspaceId: "workspace-1",
  role: "A",
  origin: "https://peer.example",
  syncFrom: "2026-01-01T00:00:00.000Z",
  secret: "sealed",
  status: "active",
  generation: 7,
  createdAt: "2026-01-01T00:00:00.000Z",
}

function event(id: string, completedAt = "2026-02-01T12:00:00.000Z", authenticatedAt?: string): SyncEvent {
  const measures = usageEventMeasures({
    status: 200,
    costMicros: 120,
    pricingConfidence: "exact",
    gatewayKeyId: "local-key",
    gatewayModelId: "model-a",
    usageAvailable: true,
    usageCompleteness: "complete",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    cacheUsageKnown: true,
  })
  return { id, fingerprint: "a".repeat(64), completedAt, ...(authenticatedAt ? { authenticatedAt } : {}), model: "model-a", measures }
}

function makePage(events: SyncEvent[], options: Partial<Page> = {}): Page {
  const day = options.snapshot?.day ?? "2026-02-01"
  const revision = options.snapshot?.revision ?? 1
  const snapshotEvents = options.snapshot?.count === 0 ? [] : events
  return {
    protocolVersion: 1,
    linkId: link.linkId,
    runId: options.runId ?? "run-1",
    cutoff: options.cutoff ?? "2026-02-02T00:00:00.000Z",
    originNodeId: options.originNodeId ?? link.peerId,
    snapshot: {
      day,
      revision,
      count: options.snapshot?.count ?? snapshotEvents.length,
      digest: options.snapshot?.digest ?? snapshotDigest(snapshotEvents),
    },
    cursor: options.cursor ?? 0,
    events,
    done: options.done ?? true,
  }
}

function addRun(runId = "run-1", startedAt = "2026-12-29T00:00:00.000Z", leaseUntil = "2999-01-01T00:00:00.000Z", cutoff = "2026-02-02T00:00:00.000Z") {
  db.run(`INSERT INTO sync_runs (runId, linkId, generation, cutoff, startedAt, leaseUntil, finishedAt,
    pushStatus, pullStatus, pushCount, pullCount, error, nextAttempt, attempt)
    VALUES (?, ?, ?, ?, ?, ?, NULL, 'running', 'running', 0, 0, NULL, NULL, 0)`,
  [runId, link.linkId, link.generation, cutoff, startedAt, leaseUntil])
}

function setup() {
  db = new Database(":memory:")
  projected = []
  bumped = []
  invalidated = []
  db.run("CREATE TABLE rawroute_documents (path TEXT PRIMARY KEY, collection_path TEXT NOT NULL, document_id TEXT NOT NULL, data TEXT NOT NULL)")
  db.run(`CREATE TABLE sync_runs (runId TEXT PRIMARY KEY, linkId TEXT NOT NULL, generation INTEGER NOT NULL, cutoff TEXT NOT NULL,
    startedAt TEXT NOT NULL, leaseUntil TEXT, finishedAt TEXT, pushStatus TEXT NOT NULL, pullStatus TEXT NOT NULL,
    pushCount INTEGER NOT NULL DEFAULT 0, pullCount INTEGER NOT NULL DEFAULT 0, error TEXT, nextAttempt TEXT, attempt INTEGER NOT NULL DEFAULT 0)`)
  db.run(`CREATE TABLE sync_days (workspaceId TEXT NOT NULL, originNodeId TEXT NOT NULL, day TEXT NOT NULL,
    revision INTEGER NOT NULL, count INTEGER NOT NULL, digest TEXT, snapshot TEXT, cutoff TEXT, PRIMARY KEY(workspaceId, originNodeId, day))`)
  db.run(`CREATE TABLE sync_snapshots (id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, originNodeId TEXT NOT NULL, day TEXT NOT NULL,
    revision INTEGER NOT NULL, count INTEGER NOT NULL, digest TEXT NOT NULL, runId TEXT NOT NULL, cutoff TEXT NOT NULL, createdAt TEXT NOT NULL)`)
  db.run(`CREATE TABLE sync_peer_events (snapshot TEXT NOT NULL, originNodeId TEXT NOT NULL, eventId TEXT NOT NULL, fingerprint TEXT NOT NULL,
    completedAt TEXT NOT NULL, authenticatedAt TEXT, model TEXT NOT NULL, measures TEXT NOT NULL, localKeyId TEXT, mapping TEXT NOT NULL,
    PRIMARY KEY(snapshot, eventId))`)
  db.run(`CREATE TABLE sync_peer_buckets (snapshot TEXT NOT NULL, localKeyId TEXT NOT NULL, model TEXT NOT NULL, hour TEXT NOT NULL, bucket TEXT NOT NULL,
    PRIMARY KEY(snapshot, localKeyId, model, hour))`)
  db.run(`CREATE TABLE sync_stage_state (snapshot TEXT PRIMARY KEY, nextCursor INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0)`)
  db.run(`CREATE TABLE sync_stage_pages (snapshot TEXT NOT NULL, cursor INTEGER NOT NULL, endCursor INTEGER NOT NULL, digest TEXT NOT NULL, done INTEGER NOT NULL,
    PRIMARY KEY(snapshot, cursor))`)
  addRun()
}

beforeEach(setup)

describe("stagePage", () => {
  test("stages by event cursor, accepts an identical retry, then atomically publishes", async () => {
    const events = [event("event-a", "2026-02-01T12:00:00.000Z", "2026-02-01T11:59:00.000Z"), event("event-b"), event("event-c")]
    const firstPage = makePage([events[0]!], { done: false, snapshot: { day: "2026-02-01", revision: 1, count: 3, digest: snapshotDigest(events) } })
    await stagePage(link, firstPage)
    await stagePage(link, firstPage)

    expect(db.query("SELECT snapshot FROM sync_days").all()).toEqual([])
    expect(db.query<{ eventId: string; authenticatedAt: string | null }, []>("SELECT eventId,authenticatedAt FROM sync_peer_events ORDER BY eventId").all()).toEqual([
      { eventId: "event-a", authenticatedAt: "2026-02-01T11:59:00.000Z" },
    ])
    expect(projected).toEqual([])
    expect(invalidated).toEqual([])

    await expect(stagePage(link, makePage([events[2]!], { cursor: 2, done: true,
      snapshot: { day: "2026-02-01", revision: 1, count: 3, digest: snapshotDigest(events) } }))).rejects.toThrow("SYNC_CONFLICT")
    const lastPage = makePage([events[1]!, events[2]!], { cursor: 1, done: true,
      snapshot: { day: "2026-02-01", revision: 1, count: 3, digest: snapshotDigest(events) } })
    await stagePage(link, lastPage)
    await stagePage(link, lastPage)

    const day = db.query<{ revision: number; count: number; digest: string; snapshot: string }, []>("SELECT revision, count, digest, snapshot FROM sync_days").get()
    expect(day).toEqual({ revision: 1, count: 3, digest: snapshotDigest(events), snapshot: projected[0] })
    expect(db.query("SELECT eventId FROM sync_peer_events ORDER BY eventId").all()).toHaveLength(3)
    expect(projected).toHaveLength(1)
    expect(bumped).toEqual([link.workspaceId])
    expect(invalidated).toEqual([link.workspaceId])
  })

  test("rolls back a final page whose full snapshot digest does not match", async () => {
    const page = makePage([event("event-a")], { snapshot: {
      day: "2026-02-01", revision: 1, count: 1, digest: "b".repeat(64),
    } })
    await expect(stagePage(link, page)).rejects.toThrow("SYNC_CONFLICT")
    expect(db.query("SELECT * FROM sync_days").all()).toEqual([])
    expect(db.query("SELECT * FROM sync_snapshots").all()).toEqual([])
    expect(projected).toEqual([])
    expect(invalidated).toEqual([])
  })

  test("publishes a verified empty revision as an atomic replacement", async () => {
    await stagePage(link, makePage([event("event-a")]))
    addRun("run-2", "2026-12-29T00:00:01.000Z")
    const empty = makePage([], { runId: "run-2", snapshot: {
      day: "2026-02-01", revision: 2, count: 0, digest: snapshotDigest([]),
    } })
    await stagePage(link, empty)
    await stagePage(link, empty)

    expect(db.query("SELECT revision, count, digest FROM sync_days").get()).toEqual({
      revision: 2, count: 0, digest: snapshotDigest([]),
    })
    expect(db.query("SELECT * FROM sync_peer_events").all()).toEqual([])
    expect(projected).toHaveLength(2)
    expect(invalidated).toEqual([link.workspaceId, link.workspaceId])
  })

  test("returns SYNC_REVISION and clears an incomplete older revision before retry", async () => {
    const oldEvents = [event("event-a"), event("event-b")]
    const oldPage = makePage([oldEvents[0]!], { done: false, snapshot: {
      day: "2026-02-01", revision: 1, count: 2, digest: snapshotDigest(oldEvents),
    } })
    await stagePage(link, oldPage)

    const revisedEvents = [event("event-a"), event("event-b", "2026-02-01T13:00:00.000Z")]
    const revised = makePage(revisedEvents, { snapshot: {
      day: "2026-02-01", revision: 2, count: 2, digest: snapshotDigest(revisedEvents),
    } })
    await expect(stagePage(link, revised)).rejects.toThrow("SYNC_REVISION")
    expect(db.query("SELECT * FROM sync_snapshots").all()).toEqual([])
    await stagePage(link, revised)
    expect(db.query("SELECT revision FROM sync_days").get()).toEqual({ revision: 2 })
  })

  test("rejects event ID collisions with local events and other active peer days", async () => {
    const localCollection = `${usagePrefix(db)}_workspaces/${link.workspaceId}/usageEvents`
    db.run("INSERT INTO rawroute_documents VALUES (?, ?, ?, ?)", ["local/path", localCollection, "event-a", "{}"])
    await expect(stagePage(link, makePage([event("event-a")]))).rejects.toThrow("SYNC_CONFLICT")
    expect(db.query("SELECT * FROM sync_snapshots").all()).toEqual([])
  })

  test("rechecks every staged ID at publish and rejects collisions across active peer days", async () => {
    const events = [event("event-a"), event("event-b")]
    await stagePage(link, makePage([events[0]!], { done: false, snapshot: {
      day: "2026-02-01", revision: 1, count: 2, digest: snapshotDigest(events),
    } }))
    const localCollection = `${usagePrefix(db)}_workspaces/${link.workspaceId}/usageEvents`
    db.run("INSERT INTO rawroute_documents VALUES (?, ?, ?, ?)", ["local/path", localCollection, "event-a", "{}"])
    await expect(stagePage(link, makePage([events[1]!], { cursor: 1, done: true, snapshot: {
      day: "2026-02-01", revision: 1, count: 2, digest: snapshotDigest(events),
    } }))).rejects.toThrow("SYNC_CONFLICT")
    expect(db.query("SELECT * FROM sync_days").all()).toEqual([])

    db.run("DELETE FROM rawroute_documents")
    addRun("run-2", "2026-12-29T00:00:01.000Z")
    await stagePage(link, makePage([event("event-a")], { runId: "run-2" }))
    addRun("run-3", "2026-12-29T00:00:02.000Z")
    await expect(stagePage(link, makePage([event("event-a", "2026-02-02T12:00:00.000Z")], {
      runId: "run-3", snapshot: { day: "2026-02-02", revision: 1, count: 1,
        digest: snapshotDigest([event("event-a", "2026-02-02T12:00:00.000Z")]) },
    }))).rejects.toThrow("SYNC_CONFLICT")
  })

  test("rejects a restored lower revision and a run superseded by a newer lease", async () => {
    const current = [event("event-a")]
    await stagePage(link, makePage(current, { snapshot: {
      day: "2026-02-01", revision: 3, count: 1, digest: snapshotDigest(current),
    } }))

    addRun("run-2", "2026-12-29T00:00:01.000Z")
    const restored = makePage([event("event-b")], { runId: "run-2", snapshot: {
      day: "2026-02-01", revision: 2, count: 1, digest: snapshotDigest([event("event-b")]),
    } })
    await expect(stagePage(link, restored)).rejects.toThrow("SYNC_CONFLICT")

    addRun("run-3", "2026-12-29T00:00:02.000Z")
    db.run("UPDATE sync_runs SET finishedAt = ? WHERE runId = 'run-3'", [new Date().toISOString()])
    const stale = makePage([event("event-b")], { runId: "run-2", snapshot: {
      day: "2026-02-02", revision: 1, count: 1, digest: snapshotDigest([event("event-b")]),
    } })
    await expect(stagePage(link, stale)).rejects.toThrow("SYNC_CONFLICT")
    expect(db.query<{ revision: number }, []>("SELECT revision FROM sync_days").get()).toEqual({ revision: 3 })
  })

  test("cleans abandoned staging rows while accepting a valid page", async () => {
    db.run(`INSERT INTO sync_snapshots VALUES ('abandoned', ?, ?, '2026-01-03', 1, 1, ?, 'missing-run', ?, ?)` ,
      [link.workspaceId, link.peerId, "c".repeat(64), "2026-01-04T00:00:00.000Z", "2026-01-04T00:00:00.000Z"])
    db.run("INSERT INTO sync_stage_state VALUES ('abandoned', 0, 0)")
    await stagePage(link, makePage([event("event-a")]))
    expect(db.query("SELECT * FROM sync_snapshots WHERE id = 'abandoned'").all()).toEqual([])
    expect(db.query("SELECT revision FROM sync_days").get()).toEqual({ revision: 1 })
  })
})
