import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash, createHmac } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { assertUsageProjection, usageEventMeasures } from "../usage-projection"
import { installSyncSchema } from "./schema"
import { keyChanged, exportFingerprint, resolveAlias, seedAliases } from "./aliases"
import { sealSecret } from "./identity"
import type { Link } from "./types"

let database: Database
let directory: string
let previousSqlitePath: string | undefined
let previousStorageBackend: string | undefined

const baseLink: Omit<Link, "secret" | "status"> = {
  linkId: "link-test",
  peerId: "peer-node",
  peerKey: "peer-public-key",
  workspaceId: "alias-workspace",
  role: "A",
  origin: "https://peer.example",
  syncFrom: "2026-02-01T00:00:00.000Z",
  generation: 1,
  createdAt: "2026-03-01T00:00:00.000Z",
}

let link: Link

beforeEach(() => {
  previousSqlitePath = process.env.SQLITE_PATH
  previousStorageBackend = process.env.STORAGE_BACKEND
  directory = mkdtempSync(join(tmpdir(), "rawroute-sync-aliases-"))
  process.env.SQLITE_PATH = join(directory, "rawroute.sqlite")
  process.env.STORAGE_BACKEND = "sqlite"

  database = new Database(":memory:")
  database.run("PRAGMA foreign_keys = ON")
  database.run(`CREATE TABLE rawroute_documents (
    path TEXT PRIMARY KEY, collection_path TEXT NOT NULL, document_id TEXT NOT NULL, data TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
  assertUsageProjection(database, true)
  installSyncSchema(database)
  database.run("INSERT INTO sync_identity (singleton,nodeId,privateKey,publicKey) VALUES (1,'local-node','private','public')")
  link = { ...baseLink, secret: sealSecret("shared-key-map-secret"), status: "active" }
  insertLink(link)
})

afterEach(() => {
  database.close()
  if (previousSqlitePath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = previousSqlitePath
  if (previousStorageBackend === undefined) delete process.env.STORAGE_BACKEND
  else process.env.STORAGE_BACKEND = previousStorageBackend
  rmSync(directory, { recursive: true, force: true })
})

function insertLink(value: Link) {
  database.query(`INSERT INTO sync_links (linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(value.linkId, value.peerId, value.peerKey, value.workspaceId, value.role,
    value.origin, value.syncFrom, value.secret, value.status, value.generation, value.createdAt)
}

function insertDocument(collection: string, id: string, value: Record<string, unknown>) {
  const path = `${collection}/${id}`
  database.query("INSERT INTO rawroute_documents (path,collection_path,document_id,data) VALUES (?,?,?,?)")
    .run(path, collection, id, JSON.stringify(value))
}

function keyCollection(workspaceId = link.workspaceId) {
  return `rawroute_workspaces/${workspaceId}/apiKeys`
}

function localFingerprint(key: string) {
  const hash = createHash("sha256").update(key.trim(), "utf8").digest("hex")
  return createHmac("sha256", "shared-key-map-secret").update(hash, "utf8").digest("hex")
}

function addBudgetForRevisionCheck() {
  const collection = `rawroute_workspaces/${link.workspaceId}/budgets`
  insertDocument(collection, "budget-key", { enabled: true })
  insertDocument(`rawroute_workspaces/${link.workspaceId}/budgetWindows`, "current", { updatedAt: "2026-01-01T00:00:00.000Z" })
}

describe("API key aliases", () => {
  test("seeds pre-pair history only when keyChangedAt proves the key value", () => {
    insertDocument(keyCollection(), "proven-key", {
      key: "  proven-secret  ", createdAt: "2025-01-01T00:00:00.000Z", keyChangedAt: "2025-12-01T00:00:00.000Z",
    })
    insertDocument(keyCollection(), "legacy-key", {
      key: "legacy-secret", createdAt: "2025-01-01T00:00:00.000Z",
    })

    seedAliases(database, link)

    expect(exportFingerprint(database, link, "proven-key", "2026-01-31T23:59:59.999Z")).toBe("")
    expect(exportFingerprint(database, link, "proven-key", link.syncFrom)).toBe(localFingerprint("proven-secret"))
    expect(resolveAlias(database, link, localFingerprint("proven-secret"), "2026-02-15T00:00:00.000Z")).toBe("proven-key")

    expect(exportFingerprint(database, link, "legacy-key", "2026-02-28T23:59:59.999Z")).toBe("")
    expect(exportFingerprint(database, link, "legacy-key", link.createdAt)).toBe(localFingerprint("legacy-secret"))
    expect(resolveAlias(database, link, localFingerprint("legacy-secret"), "2026-02-15T00:00:00.000Z")).toBeNull()
  })

  test("a new matching key remaps active pending snapshots and revises source and budget caches", () => {
    addBudgetForRevisionCheck()
    const beforeRevision = database.query<{ data: string }, [string]>(
      "SELECT data FROM rawroute_documents WHERE path = ?",
    ).get(`rawroute_workspaces/${link.workspaceId}/budgetWindows/current`)!.data
    const snapshotId = "peer-snapshot"
    database.query(`INSERT INTO sync_snapshots (id,workspaceId,originNodeId,day,revision,count,digest,runId,cutoff,createdAt)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(snapshotId, link.workspaceId, link.peerId, "2026-03-10", 1, 1,
      "a".repeat(64), "run-1", "2026-03-11T00:00:00.000Z", "2026-03-11T00:00:00.000Z")
    database.query(`INSERT INTO sync_days (workspaceId,originNodeId,day,revision,count,digest,snapshot,cutoff)
      VALUES (?,?,?,?,?,?,?,?)`).run(link.workspaceId, link.peerId, "2026-03-10", 1, 1, "a".repeat(64), snapshotId, "2026-03-11T00:00:00.000Z")
    database.query(`INSERT INTO sync_days (workspaceId,originNodeId,day,revision,count,digest,cutoff)
      VALUES (?,?,?,?,?,?,?)`).run(link.workspaceId, "local-node", "2026-03-10", 4, 0, "b".repeat(64), "2026-03-11T00:00:00.000Z")

    const measures = usageEventMeasures({
      status: 200, costMicros: 50, pricingConfidence: "exact", gatewayKeyId: "peer-key",
      gatewayModelId: "remote-model", usageAvailable: true, usageCompleteness: "complete",
      inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 5,
      cacheUsageKnown: true,
    })
    const fingerprint = localFingerprint("pending-secret")
    database.query(`INSERT INTO sync_peer_events (snapshot,originNodeId,eventId,fingerprint,completedAt,model,measures,localKeyId,mapping)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(snapshotId, link.peerId, "remote-event", fingerprint, "2026-03-10T12:00:00.000Z",
      "remote-model", JSON.stringify(measures), null, "pending")

    const changed = keyChanged(database, keyCollection(), undefined, {
      id: "late-key", key: " pending-secret ", keyChangedAt: "2026-03-15T00:00:00.000Z",
      createdAt: "2026-03-15T00:00:00.000Z",
    })

    expect(changed).toBe(true)
    expect(database.query<{ localKeyId: string | null; mapping: string }, [string]>(
      "SELECT localKeyId,mapping FROM sync_peer_events WHERE snapshot = ?",
    ).get(snapshotId)).toEqual({ localKeyId: "late-key", mapping: "mapped" })
    expect(database.query<{ localKeyId: string }, [string]>(
      "SELECT localKeyId FROM sync_peer_buckets WHERE snapshot = ?",
    ).get(snapshotId)).toEqual({ localKeyId: "late-key" })
    expect(database.query<{ revision: number; digest: string | null }, [string]>(
      "SELECT revision,digest FROM sync_days WHERE workspaceId = ? AND originNodeId = 'local-node'",
    ).get(link.workspaceId)).toEqual({ revision: 5, digest: null })
    const afterRevision = database.query<{ data: string }, [string]>(
      "SELECT data FROM rawroute_documents WHERE path = ?",
    ).get(`rawroute_workspaces/${link.workspaceId}/budgetWindows/current`)!.data
    expect(JSON.parse(afterRevision).updatedAt).not.toBe(JSON.parse(beforeRevision).updatedAt)
  })

  test("rotation does not backfill pending history that predates the new secret", () => {
    const snapshotId = "rotation-pending-snapshot"
    database.query(`INSERT INTO sync_snapshots (id,workspaceId,originNodeId,day,revision,count,digest,runId,cutoff,createdAt)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(snapshotId, link.workspaceId, link.peerId, "2026-03-10", 1, 1,
      "a".repeat(64), "run-rotation", "2026-03-11T00:00:00.000Z", "2026-03-11T00:00:00.000Z")
    database.query(`INSERT INTO sync_days (workspaceId,originNodeId,day,revision,count,digest,snapshot,cutoff)
      VALUES (?,?,?,?,?,?,?,?)`).run(link.workspaceId, link.peerId, "2026-03-10", 1, 1, "a".repeat(64), snapshotId, "2026-03-11T00:00:00.000Z")
    const measures = usageEventMeasures({ status: 200, costMicros: 1, pricingConfidence: "exact", gatewayModelId: "model" })
    database.query(`INSERT INTO sync_peer_events (snapshot,originNodeId,eventId,fingerprint,completedAt,model,measures,localKeyId,mapping)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(snapshotId, link.peerId, "before-rotation", localFingerprint("future-secret"),
      "2026-03-10T12:00:00.000Z", "model", JSON.stringify(measures), null, "pending")

    const original = { id: "rotating-key", key: "old-secret", createdAt: "2026-01-01T00:00:00.000Z", keyChangedAt: "2026-01-01T00:00:00.000Z" }
    insertDocument(keyCollection(), original.id, original)
    seedAliases(database, link)
    const rotated = { ...original, key: "future-secret", keyChangedAt: "2026-03-15T00:00:00.000Z" }

    expect(keyChanged(database, keyCollection(), original, rotated)).toBe(true)
    expect(database.query<{ localKeyId: string | null; mapping: string }, [string]>(
      "SELECT localKeyId,mapping FROM sync_peer_events WHERE snapshot = ?",
    ).get(snapshotId)).toEqual({ localKeyId: null, mapping: "pending" })
  })

  test("relinking the same peer keeps one alias interval through later rotation", () => {
    const original = { id: "relinked-key", key: "before-relink", createdAt: "2026-01-01T00:00:00.000Z", keyChangedAt: "2026-01-01T00:00:00.000Z" }
    insertDocument(keyCollection(), original.id, original)
    seedAliases(database, link)

    database.query("UPDATE sync_links SET status = 'revoked' WHERE linkId = ?").run(link.linkId)
    const relinked: Link = {
      ...link,
      linkId: "link-relinked",
      generation: 2,
      status: "active",
      syncFrom: "2026-01-15T00:00:00.000Z",
      createdAt: "2026-05-01T00:00:00.000Z",
    }
    insertLink(relinked)
    seedAliases(database, relinked)

    const rotated = { ...original, key: "after-relink", keyChangedAt: "2026-06-01T00:00:00.000Z" }
    expect(keyChanged(database, keyCollection(), original, rotated)).toBe(true)
    expect(resolveAlias(database, relinked, localFingerprint(original.key), "2026-05-15T00:00:00.000Z")).toBe(original.id)
    expect(resolveAlias(database, relinked, localFingerprint(rotated.key), "2026-06-01T00:00:00.000Z")).toBe(original.id)
    expect(database.query<{ count: number }, [string, string, string]>(`
      SELECT COUNT(*) AS count FROM sync_key_aliases
      WHERE workspaceId = ? AND peerId = ? AND localKeyId = ? AND validUntil IS NULL
    `).get(link.workspaceId, link.peerId, original.id)).toEqual({ count: 1 })
    expect(database.query<{ count: number }, [string, string, string, string, string]>(`
      SELECT COUNT(*) AS count FROM sync_key_aliases
      WHERE workspaceId = ? AND peerId = ? AND fingerprint = ? AND validFrom <= ? AND (validUntil IS NULL OR validUntil > ?)
    `).get(link.workspaceId, link.peerId, localFingerprint(original.key), "2026-05-15T00:00:00.000Z", "2026-05-15T00:00:00.000Z")).toEqual({ count: 1 })
  })

  test("keeps rotation and deletion intervals accurate after link revocation", () => {
    const original = { id: "rotating-key", key: "before-rotate", createdAt: "2026-01-01T00:00:00.000Z", keyChangedAt: "2026-01-01T00:00:00.000Z" }
    insertDocument(keyCollection(), original.id, original)
    seedAliases(database, link)
    database.query("UPDATE sync_links SET status = 'revoked' WHERE linkId = ?").run(link.linkId)

    const rotationAt = "2026-06-01T00:00:00.000Z"
    const rotated = { ...original, key: "after-rotate", keyChangedAt: rotationAt }
    expect(keyChanged(database, keyCollection(), original, rotated)).toBe(true)
    expect(resolveAlias(database, link, localFingerprint(original.key), "2026-05-31T23:59:59.999Z")).toBe(original.id)
    expect(resolveAlias(database, link, localFingerprint(original.key), rotationAt)).toBeNull()
    expect(resolveAlias(database, link, localFingerprint(rotated.key), rotationAt)).toBe(original.id)

    expect(keyChanged(database, keyCollection(), rotated, undefined)).toBe(true)
    const endedAt = database.query<{ validUntil: string }, [string, string, string]>(`
      SELECT validUntil FROM sync_key_aliases WHERE workspaceId = ? AND localKeyId = ? AND fingerprint = ?
    `).get(link.workspaceId, original.id, localFingerprint(rotated.key))!.validUntil
    expect(endedAt).toBeTruthy()
    expect(resolveAlias(database, link, localFingerprint(rotated.key), endedAt!)).toBeNull()
  })
})
