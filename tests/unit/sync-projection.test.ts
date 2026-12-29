import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { projectSnapshot } from "../../packages/gateway-ai/src/server/sync/projection"
import { usageEventMeasures } from "../../packages/gateway-ai/src/server/usage-projection"

function measures(at: string, extra: Record<string, unknown> = {}) {
  return usageEventMeasures({
    completedAt: at, gatewayKeyId: "source-key", gatewayModelId: "model", status: 200,
    durationMs: 12, inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0,
    totalTokens: 6, costMicros: 9, pricingConfidence: "exact", usageAvailable: true, ...extra,
  })
}

function makeDatabase() {
  const db = new Database(":memory:")
  db.run("CREATE TABLE sync_key_aliases(workspaceId TEXT, peerId TEXT, localKeyId TEXT, fingerprint TEXT, validFrom TEXT, validUntil TEXT)")
  db.run("CREATE TABLE sync_peer_events(snapshot TEXT, originNodeId TEXT, eventId TEXT, fingerprint TEXT, completedAt TEXT, authenticatedAt TEXT, model TEXT, measures TEXT, localKeyId TEXT, mapping TEXT)")
  db.run("CREATE TABLE sync_peer_buckets(snapshot TEXT, localKeyId TEXT, model TEXT, hour TEXT, bucket TEXT)")
  return db
}

const link = { linkId: "link", peerId: "peer-node", peerKey: "peer-key", workspaceId: "workspace", role: "B" as const, origin: "https://peer.invalid", syncFrom: "2026-10-01T00:00:00.000Z", secret: "sealed", status: "active" as const, generation: 1, createdAt: "2026-10-01T00:00:00.000Z" }

test("peer projection resolves aliases, namespaces models, and keeps pending/conflicting financials unavailable", () => {
  const db = makeDatabase()
  try {
    db.run("INSERT INTO sync_key_aliases VALUES('workspace','peer-node','key','mapped','2026-10-01T00:00:00.000Z',NULL)")
    db.run("INSERT INTO sync_key_aliases VALUES('workspace','peer-node','first','conflict','2026-10-01T00:00:00.000Z',NULL)")
    db.run("INSERT INTO sync_key_aliases VALUES('workspace','peer-node','second','conflict','2026-10-01T00:00:00.000Z',NULL)")
    const insert = (id: string, fingerprint: string, at: string, costMicros?: number) => db.run("INSERT INTO sync_peer_events(snapshot,originNodeId,eventId,fingerprint,completedAt,authenticatedAt,model,measures,localKeyId,mapping) VALUES('snapshot','peer-node',?,?,?,NULL,?,?,NULL,'pending')", [id, fingerprint, at, "model", JSON.stringify(measures(at, { costMicros }))])
    insert("one", "mapped", "2026-10-01T10:10:00.000Z", 9)
    insert("two", "mapped", "2026-10-01T10:20:00.000Z", 11)
    insert("pending", "unknown", "2026-10-01T10:30:00.000Z", 13)
    insert("conflict", "conflict", "2026-10-01T10:40:00.000Z", 17)
    insert("empty-fingerprint", "", "2026-10-01T10:50:00.000Z", 19)

    db.transaction(() => projectSnapshot(db, link, "snapshot"))()

    const events = db.query<{ eventId: string; localKeyId: string | null; mapping: string }, []>("SELECT eventId, localKeyId, mapping FROM sync_peer_events ORDER BY eventId").all()
    expect(events).toEqual([
      { eventId: "conflict", localKeyId: null, mapping: "conflict" },
      { eventId: "empty-fingerprint", localKeyId: null, mapping: "pending" },
      { eventId: "one", localKeyId: "key", mapping: "mapped" },
      { eventId: "pending", localKeyId: null, mapping: "pending" },
      { eventId: "two", localKeyId: "key", mapping: "mapped" },
    ])
    const buckets = db.query<{ localKeyId: string; model: string; hour: string; bucket: string }, []>("SELECT * FROM sync_peer_buckets ORDER BY localKeyId").all().map(row => ({ ...row, bucket: JSON.parse(row.bucket) as Record<string, number> }))
    expect(buckets).toHaveLength(1)
    expect(buckets[0]).toMatchObject({ localKeyId: "key", model: "model", hour: "2026-10-01T10:00:00.000Z" })
    expect(buckets[0]!.bucket).toMatchObject({ requests: 2, costMicros: 20, successfulCostMicros: 20, financialCoveredRequests: 2 })
  } finally { db.close() }
})

test("peer projection rejects a snapshot with events from another origin", () => {
  const db = makeDatabase()
  try {
    db.run("INSERT INTO sync_peer_events(snapshot,originNodeId,eventId,fingerprint,completedAt,authenticatedAt,model,measures,localKeyId,mapping) VALUES('snapshot','other-node','event','fp','2026-10-01T10:00:00.000Z',NULL,'model',?,NULL,'pending')", [JSON.stringify(measures("2026-10-01T10:00:00.000Z"))])
    expect(() => projectSnapshot(db, link, "snapshot")).toThrow("SYNC_ORIGIN_INVALID")
  } finally { db.close() }
})

test("peer aliases use authentication time across a key rotation and completion time for legacy events", () => {
  const db = makeDatabase()
  try {
    const rotationAt = "2026-10-01T12:00:00.000Z"
    db.run("INSERT INTO sync_key_aliases VALUES('workspace','peer-node','old-key','old-fingerprint','2026-10-01T00:00:00.000Z',?)", [rotationAt])
    db.run("INSERT INTO sync_key_aliases VALUES('workspace','peer-node','new-key','new-fingerprint',?,NULL)", [rotationAt])
    const insert = (id: string, fingerprint: string, completedAt: string, authenticatedAt: string | null) => db.run(
      "INSERT INTO sync_peer_events(snapshot,originNodeId,eventId,fingerprint,completedAt,authenticatedAt,model,measures,localKeyId,mapping) VALUES('snapshot','peer-node',?,?,?,?,?,?,NULL,'pending')",
      [id, fingerprint, completedAt, authenticatedAt, "model", JSON.stringify(measures(completedAt))],
    )
    insert("old-in-flight", "old-fingerprint", "2026-10-01T12:05:00.000Z", "2026-10-01T11:59:59.999Z")
    insert("old-legacy", "old-fingerprint", "2026-10-01T12:05:00.000Z", null)
    insert("new-key", "new-fingerprint", "2026-10-01T12:05:00.000Z", "2026-10-01T12:00:00.001Z")

    db.transaction(() => projectSnapshot(db, link, "snapshot"))()

    expect(db.query<{ eventId: string; localKeyId: string | null; mapping: string }, []>("SELECT eventId,localKeyId,mapping FROM sync_peer_events ORDER BY eventId").all()).toEqual([
      { eventId: "new-key", localKeyId: "new-key", mapping: "mapped" },
      { eventId: "old-in-flight", localKeyId: "old-key", mapping: "mapped" },
      { eventId: "old-legacy", localKeyId: null, mapping: "pending" },
    ])
    expect(db.query<{ hour: string }, []>("SELECT hour FROM sync_peer_buckets WHERE localKeyId='old-key'").get()).toEqual({ hour: "2026-10-01T12:00:00.000Z" })
  } finally { db.close() }
})
