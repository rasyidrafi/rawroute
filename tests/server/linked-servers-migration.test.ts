import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { deleteSyncWorkspace, ensureSyncSchema, readSyncSchemaVersion, syncSchemaVersion } from "@rawroute/gateway-ai/server/maintenance/sync-schema"
import { migrateLinkedServers } from "../../scripts/migrations/linked-servers"

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function databaseFixture(withDocument = true) {
  const directory = mkdtempSync(join(tmpdir(), "rawroute-linked-servers-"))
  directories.push(directory)
  const file = join(directory, "rawroute.sqlite")
  const database = new Database(file)
  database.run(`CREATE TABLE rawroute_documents (
    path TEXT PRIMARY KEY,
    collection_path TEXT NOT NULL,
    document_id TEXT NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data)),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
  if (withDocument) database.run("INSERT INTO rawroute_documents (path, collection_path, document_id, data) VALUES ('rawroute_workspaces/a/settings/value', 'rawroute_workspaces/a/settings', 'value', '{\"kept\":true}')")
  return { directory, file, database }
}

function addLink(database: Database, workspaceId: string, linkId: string, status: "active" | "revoked") {
  const peerId = `peer-${linkId}`
  database.run("INSERT INTO sync_links VALUES (?, ?, ?, ?, 'B', ?, ?, ?, ?, 1, ?)", [linkId, peerId, "peer-public-key", workspaceId, "https://peer.example", "2026-01-01T00:00:00.000Z", "sealed-secret", status, "2026-01-01T00:00:00.000Z"])
  database.run("INSERT INTO sync_nonces VALUES (?, 'nonce', '2026-01-01T00:05:00.000Z')", [linkId])
  database.run("INSERT INTO sync_runs (runId, linkId, generation, cutoff, startedAt, pushStatus, pullStatus) VALUES (?, ?, 1, ?, ?, 'complete', 'complete')", [`run-${linkId}`, linkId, "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z"])
  database.run("INSERT INTO sync_key_aliases VALUES (?, ?, 'local-key', 'fingerprint', '2026-01-01T00:00:00.000Z', NULL)", [workspaceId, peerId])
  database.run("INSERT INTO sync_invites VALUES (?, ?, ?, NULL, NULL, NULL)", [`digest-${linkId}`, workspaceId, "2026-01-01T00:10:00.000Z"])
  database.run("INSERT INTO sync_snapshots VALUES (?, ?, ?, '2026-01-01', 1, 1, 'digest', ?, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')", [`snapshot-${linkId}`, workspaceId, peerId, `run-${linkId}`])
  database.run("INSERT INTO sync_days VALUES (?, ?, '2026-01-01', 1, 1, 'digest', ?, '2026-01-02T00:00:00.000Z')", [workspaceId, peerId, `snapshot-${linkId}`])
  database.run("INSERT INTO sync_peer_events (snapshot, originNodeId, eventId, fingerprint, completedAt, model, measures, localKeyId, mapping) VALUES (?, ?, 'event', 'fingerprint', '2026-01-01T00:00:00.000Z', 'model', '{}', 'local-key', 'mapped')", [`snapshot-${linkId}`, peerId])
  database.run("INSERT INTO sync_peer_buckets VALUES (?, 'local-key', 'model', '2026-01-01T00:00:00.000Z', '{}')", [`snapshot-${linkId}`])
  database.run("INSERT INTO sync_stage_state VALUES (?, 1, 1)", [`snapshot-${linkId}`])
  database.run("INSERT INTO sync_stage_pages VALUES (?, 0, 1, 'page-digest', 1)", [`snapshot-${linkId}`])
}

test("fresh databases install linked-server schema and existing databases are never upgraded at runtime", () => {
  const fresh = databaseFixture(false)
  try {
    fresh.database.run("PRAGMA foreign_keys = OFF")
    ensureSyncSchema(fresh.database, true)
    expect(fresh.database.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1)
    expect(readSyncSchemaVersion(fresh.database)).toBe(syncSchemaVersion)
    expect(fresh.database.query<{ name: string }, []>("PRAGMA table_info(sync_peer_events)").all().map(row => row.name)).toContain("authenticatedAt")
    expect(fresh.database.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sync_%' ORDER BY name").all().map(row => row.name)).toEqual([
      "sync_day_history", "sync_days", "sync_identity", "sync_invites", "sync_key_aliases", "sync_links", "sync_nonces", "sync_peer_buckets", "sync_peer_events", "sync_runs", "sync_schema", "sync_snapshots", "sync_stage_pages", "sync_stage_state",
    ])
    ensureSyncSchema(fresh.database, false)
    fresh.database.run("BEGIN IMMEDIATE")
    ensureSyncSchema(fresh.database, false)
    fresh.database.run("ROLLBACK")
  } finally { fresh.database.close() }

  const existing = databaseFixture()
  try {
    expect(() => ensureSyncSchema(existing.database, true)).toThrow("offline migration")
    expect(readSyncSchemaVersion(existing.database)).toBeUndefined()
    expect(existing.database.query("SELECT data FROM rawroute_documents").get()).toEqual({ data: '{"kept":true}' })
    expect(existing.database.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sync_%'").all()).toEqual([])
  } finally { existing.database.close() }
})

test("stopped-writer migration previews, backs up, applies and verifies idempotently", () => {
  const { file, database } = databaseFixture()
  database.close()
  const backup = join(directories.at(-1)!, "before.sqlite")
  const before = readFileSync(file)

  const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../../scripts/migrations/linked-servers.ts", import.meta.url)), "--sqlite", file], { encoding: "utf8" })
  expect(cli.status).toBe(0)
  expect(cli.stdout.trim().split(/\r?\n/)).toHaveLength(1)
  expect(JSON.parse(cli.stdout)).toEqual({ version: syncSchemaVersion, required: true, applied: false })

  expect(migrateLinkedServers(file)).toEqual({ version: syncSchemaVersion, required: true, applied: false })
  expect(readFileSync(file)).toEqual(before)
  expect(() => migrateLinkedServers(file, { apply: true, backup })).toThrow("--writers-stopped")
  expect(existsSync(backup)).toBe(false)

  expect(migrateLinkedServers(file, { apply: true, writersStopped: true, backup })).toEqual({ version: syncSchemaVersion, required: false, applied: true, backup })
  expect(statSync(backup).mode & 0o777).toBe(0o600)
  const upgraded = new Database(file, { readonly: true })
  const previous = new Database(backup, { readonly: true })
  try {
    expect(readSyncSchemaVersion(upgraded)).toBe(syncSchemaVersion)
    expect(upgraded.query("SELECT data FROM rawroute_documents").get()).toEqual({ data: '{"kept":true}' })
    expect(previous.query("SELECT data FROM rawroute_documents").get()).toEqual({ data: '{"kept":true}' })
    expect(readSyncSchemaVersion(previous)).toBeUndefined()
    expect(previous.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check).toBe("ok")
  } finally { upgraded.close(); previous.close() }
  expect(migrateLinkedServers(file)).toEqual({ version: syncSchemaVersion, required: false, applied: false })
})

test("failed schema DDL rolls back every new table and leaves the backup usable", () => {
  const { file, database } = databaseFixture()
  database.run("CREATE TABLE sync_peer_buckets (preexisting TEXT)")
  database.close()
  const backup = join(directories.at(-1)!, "before-failed.sqlite")

  expect(() => migrateLinkedServers(file, { apply: true, writersStopped: true, backup })).toThrow()
  expect(existsSync(backup)).toBe(true)
  const afterFailure = new Database(file, { readonly: true })
  const saved = new Database(backup, { readonly: true })
  try {
    expect(readSyncSchemaVersion(afterFailure)).toBeUndefined()
    expect(afterFailure.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_identity'").get()).toBeNull()
    expect(afterFailure.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_peer_buckets'").get()).toEqual({ name: "sync_peer_buckets" })
    expect(afterFailure.query("SELECT data FROM rawroute_documents").get()).toEqual({ data: '{"kept":true}' })
    expect(readSyncSchemaVersion(saved)).toBeUndefined()
    expect(saved.query("SELECT data FROM rawroute_documents").get()).toEqual({ data: '{"kept":true}' })
  } finally { afterFailure.close(); saved.close() }
})

test("workspace cleanup removes only its linked billing state and can roll back with its caller", () => {
  const { database } = databaseFixture(false)
  database.run("PRAGMA foreign_keys = ON")
  ensureSyncSchema(database, true)
  database.run("INSERT INTO sync_identity VALUES (1, 'local-node', 'private-key', 'public-key')")
  addLink(database, "workspace-a", "link-a", "active")
  addLink(database, "workspace-a", "link-a-old", "revoked")
  addLink(database, "workspace-b", "link-b", "revoked")
  expect(() => addLink(database, "workspace-b", "link-extra-active", "active")).toThrow()
  database.run("INSERT INTO sync_days VALUES ('workspace-a', 'local-node', '2026-01-03', 1, 0, 'first-digest', NULL, NULL)")
  database.run("UPDATE sync_days SET revision = 2, digest = 'second-digest' WHERE workspaceId = 'workspace-a' AND originNodeId = 'local-node' AND day = '2026-01-03'")
  expect(database.query("SELECT revision, digest FROM sync_day_history WHERE workspaceId = 'workspace-a' ORDER BY revision").all()).toEqual([
    { revision: 1, digest: "first-digest" }, { revision: 2, digest: "second-digest" },
  ])

  deleteSyncWorkspace(database, "workspace-a")
  expect(database.query("SELECT linkId FROM sync_links WHERE workspaceId = 'workspace-a'").get()).toBeNull()
  expect(database.query("SELECT id FROM sync_snapshots WHERE workspaceId = 'workspace-a'").get()).toBeNull()
  expect(database.query("SELECT revision FROM sync_day_history WHERE workspaceId = 'workspace-a'").get()).toBeNull()
  expect(database.query("SELECT snapshot FROM sync_peer_events WHERE snapshot = 'snapshot-link-a'").get()).toBeNull()
  expect(database.query("SELECT snapshot FROM sync_stage_state WHERE snapshot = 'snapshot-link-a'").get()).toBeNull()
  expect(database.query("SELECT linkId FROM sync_links WHERE workspaceId = 'workspace-b'").get()).toEqual({ linkId: "link-b" })
  expect(database.query("SELECT snapshot FROM sync_stage_state WHERE snapshot = 'snapshot-link-b'").get()).toEqual({ snapshot: "snapshot-link-b" })
  expect(database.query("SELECT nodeId FROM sync_identity").get()).toEqual({ nodeId: "local-node" })

  database.run("BEGIN")
  try {
    deleteSyncWorkspace(database, "workspace-b")
    database.run("ROLLBACK")
  } catch (error) {
    if (database.inTransaction) database.run("ROLLBACK")
    throw error
  }
  expect(database.query("SELECT linkId FROM sync_links WHERE workspaceId = 'workspace-b'").get()).toEqual({ linkId: "link-b" })
  expect(database.query<{ count: number }, []>("SELECT count(*) AS count FROM sync_peer_events WHERE snapshot = 'snapshot-link-b'").get()?.count).toBe(1)
  expect(database.query("SELECT snapshot FROM sync_stage_pages WHERE snapshot = 'snapshot-link-b'").get()).toEqual({ snapshot: "snapshot-link-b" })
  expect(database.query("PRAGMA foreign_key_check").all()).toEqual([])
  deleteSyncWorkspace(database)
  expect(database.query("SELECT linkId FROM sync_links").all()).toEqual([])
  expect(database.query("SELECT revision FROM sync_day_history").all()).toEqual([])
  expect(database.query("SELECT nodeId FROM sync_identity").get()).toEqual({ nodeId: "local-node" })
  database.close()
})

test("startup and CLI reject damaged v1 schemas and inconsistent sync foreign keys", () => {
  const missingIndex = databaseFixture(false)
  ensureSyncSchema(missingIndex.database, true)
  missingIndex.database.close()
  const damage = new Database(missingIndex.file)
  damage.run("DROP INDEX sync_peer_events_event_id")
  damage.close()
  const startup = new Database(missingIndex.file)
  try { expect(() => ensureSyncSchema(startup, false)).toThrow("damaged linked servers schema") } finally { startup.close() }
  expect(() => migrateLinkedServers(missingIndex.file)).toThrow("damaged linked servers schema")

  const badForeignKey = databaseFixture(false)
  ensureSyncSchema(badForeignKey.database, true)
  badForeignKey.database.run("PRAGMA foreign_keys = OFF")
  badForeignKey.database.run("INSERT INTO sync_runs (runId, linkId, generation, cutoff, startedAt, pushStatus, pullStatus) VALUES ('orphan-run', 'missing-link', 1, '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'pending', 'pending')")
  badForeignKey.database.close()
  const fkStartup = new Database(badForeignKey.file)
  try { expect(() => ensureSyncSchema(fkStartup, false)).toThrow("inconsistent foreign-key") } finally { fkStartup.close() }
})
