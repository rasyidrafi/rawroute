import { afterEach, beforeEach, expect, test } from "bun:test"
import { closeLocalDatabase, ensureLocalDatabase, getDatabase } from "@rawroute/platform/server/database"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { initializeAiPersistence } from "../local-db"
import { fingerprint, identity } from "./identity"
import { linkedServerStatus } from "./admin-status"

const previousEnvironment = {
  nodeEnv: process.env.NODE_ENV,
  storageBackend: process.env.STORAGE_BACKEND,
  sqlitePath: process.env.SQLITE_PATH,
}
let directory = ""

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "rawroute-linked-status-"))
  process.env.NODE_ENV = "test"
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.SQLITE_PATH = join(directory, "status.sqlite")
  initializeAiPersistence()
  await ensureLocalDatabase()
})

afterEach(async () => {
  await closeLocalDatabase()
  if (previousEnvironment.nodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = previousEnvironment.nodeEnv
  if (previousEnvironment.storageBackend === undefined) delete process.env.STORAGE_BACKEND
  else process.env.STORAGE_BACKEND = previousEnvironment.storageBackend
  if (previousEnvironment.sqlitePath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = previousEnvironment.sqlitePath
  if (directory) rmSync(directory, { recursive: true, force: true })
})

test("status is workspace scoped and returns only public installation identity without a link", async () => {
  const local = identity(getDatabase())
  const status = await linkedServerStatus("workspace-unlinked")
  expect(status).toEqual({ nodeId: local.nodeId, fingerprint: fingerprint(local.publicKey), link: null })
  expect(JSON.stringify(status)).not.toContain(local.privateKey)
})

test("status reports peer identity, per-direction progress, pending and conflict counts", async () => {
  const db = getDatabase()
  const local = identity(db)
  const at = "2026-12-29T12:00:00.000Z"
  const peerId = "peer-node-status-test"
  const peerFingerprint = fingerprint(local.publicKey)
  const snapshotId = "snapshot-status-test"
  db.query(`INSERT INTO sync_links (linkId, peerId, peerKey, workspaceId, role, origin, syncFrom, secret, status, generation, createdAt)
    VALUES (?, ?, ?, ?, 'B', ?, ?, ?, 'active', 1, ?)`).run(
    "link-status-test", peerId, local.publicKey, "workspace-linked", "https://peer.example", "2026-12-01T00:00:00.000Z", "sealed-local-secret", at,
  )
  db.query(`INSERT INTO sync_snapshots (id, workspaceId, originNodeId, day, revision, count, digest, runId, cutoff, createdAt)
    VALUES (?, ?, ?, ?, 1, 2, ?, ?, ?, ?)`).run(
    snapshotId, "workspace-linked", peerId, "2026-12-29", "digest", "run-status-test", at, at,
  )
  db.query(`INSERT INTO sync_days (workspaceId, originNodeId, day, revision, count, digest, snapshot, cutoff)
    VALUES (?, ?, ?, 1, 2, ?, ?, ?)`).run("workspace-linked", peerId, "2026-12-29", "digest", snapshotId, at)
  for (const [eventId, mapping] of [["pending-event", "pending"], ["conflict-event", "conflict"]]) {
    db.query(`INSERT INTO sync_peer_events (snapshot, originNodeId, eventId, fingerprint, completedAt, model, measures, mapping)
      VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`).run(snapshotId, peerId, eventId, "a".repeat(64), at, "peer/model", mapping)
  }
  db.query(`INSERT INTO sync_runs (runId, linkId, generation, cutoff, startedAt, leaseUntil, finishedAt,
    pushStatus, pullStatus, pushCount, pullCount, error, nextAttempt, attempt)
    VALUES (?, ?, 1, ?, ?, ?, NULL, 'success', 'pending', 4, 0, NULL, NULL, 0)`).run(
    "run-status-test", "link-status-test", at, at, "2999-01-01T00:00:00.000Z",
  )

  const status = await linkedServerStatus("workspace-linked")
  expect(status.link).toEqual({
    role: "B",
    peerId,
    peerFingerprint,
    origin: "https://peer.example",
    syncFrom: "2026-12-01T00:00:00.000Z",
    status: "active",
    lastPush: at,
    lastPull: null,
    nextRun: null,
    pending: 1,
    conflicts: 1,
    error: null,
    running: true,
  })
  expect(JSON.stringify(status)).not.toContain("sealed-local-secret")
  expect(JSON.stringify(status)).not.toContain(local.privateKey)
})

test("revoked links keep the last successful sync times from their previous generation", async () => {
  const db = getDatabase()
  const local = identity(db)
  const at = "2026-12-29T12:00:00.000Z"
  db.query(`INSERT INTO sync_links (linkId, peerId, peerKey, workspaceId, role, origin, syncFrom, secret, status, generation, createdAt)
    VALUES (?, ?, ?, ?, 'B', ?, ?, ?, 'revoked', 2, ?)`).run(
    "revoked-status-link", "peer-node-revoked", local.publicKey, "workspace-revoked", "https://peer.example", "2026-12-01T00:00:00.000Z", "sealed-local-secret", at,
  )
  db.query(`INSERT INTO sync_runs (runId, linkId, generation, cutoff, startedAt, leaseUntil, finishedAt,
    pushStatus, pullStatus, pushCount, pullCount, error, nextAttempt, attempt)
    VALUES (?, ?, 1, ?, ?, NULL, ?, 'success', 'success', 2, 3, NULL, NULL, 0)`).run(
    "revoked-status-run", "revoked-status-link", at, at, at,
  )

  const status = await linkedServerStatus("workspace-revoked")
  expect(status.link).toMatchObject({
    status: "revoked",
    lastPush: at,
    lastPull: at,
    nextRun: null,
    running: false,
  })
})
